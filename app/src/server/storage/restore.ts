/**
 * Restore / import for the NDJSON backup format written by `storage/backup.ts`
 * (`GET /api/admin/backup` and `scripts/backup.mjs --http`).
 *
 * This is the inverse of `backup.ts` and shares its format constants, so the
 * writer and the reader can never disagree about the file they exchange:
 *
 *   {"type":"manifest",…}                    first line: format/version/tables
 *   {"type":"row","table":…,"row":{…}}       one line per table row
 *   {"type":"attachment",sha256,size,…}      one line per stored payload
 *   {"type":"attachment_chunk",sha256,seq,data}
 *   {"type":"attachment_error",sha256,error} payload unreadable in the backup
 *   {"type":"end",…}                         last line: totals, cross-checked
 *
 * Modes:
 *
 *   merge (default)   `INSERT OR IGNORE` every row: an import never overwrites
 *                     live mail, and replaying the same backup is a no-op. This
 *                     is the only mode that is safe on Workers, where Durable
 *                     Object transactions are no-ops (`worker/sqlite.ts`: BEGIN/
 *                     COMMIT are ignored), because every statement is idempotent
 *                     and a retry converges.
 *   replace           Deletes the target rows of every table declared in the
 *                     backup, then inserts. Restores an exact copy. On SQLite it
 *                     runs in one BEGIN/COMMIT; on Workers it is best-effort
 *                     (documented in docs/storage.md) because the wipe cannot be
 *                     rolled back.
 *   dryRun            Parse, validate, verify every attachment hash and report
 *                     counts, but write nothing at all (no transaction, no DDL,
 *                     no attachment store calls). For `replace` the report shows
 *                     the planned deletions.
 *
 * Attachments are restored through the `AttachmentStore` interface, exactly like
 * ingest/send do, so `sqlite`, `fs` and `r2` all work and dedupe still applies.
 * The declared bytes are verified against the `attachment` line's sha256 *and*
 * size before `put()`; a corrupt chunk stream aborts the restore instead of
 * writing junk. Payloads the backup itself could not export
 * (`attachment_error`) are reported as `attachments.missing` and the mail stays
 * readable through the raw-MIME fallback.
 *
 * Integrity: the manifest is validated (format/version/tables), `end` totals are
 * cross-checked against what was parsed, every table's row count is compared with
 * the manifest, and the target is checked for rows that would point at missing
 * accounts/mailboxes/messages (a full backup restored with `merge` into a
 * different installation can skip identity rows). Errors name the line number.
 *
 * Everything is streamed line by line: at most one JSON line plus a bounded
 * number of in-flight attachment payloads are held in memory, so a multi-GB
 * backup can be replayed without buffering.
 */

import {createHash, type Hash} from 'node:crypto';
import {db, defaultAccount} from '../mail/db.js';
import {runtimeName, type AppEnv} from '../env.js';
import {BACKUP_FORMAT, BACKUP_VERSION, backupTableNames} from './backup.js';
import {ensureAttachmentSchema} from './catalog.js';
import {getAttachmentStore, type AttachmentStore} from './attachments.js';

/** The two restore modes. `merge` is the default (and the only safe DO mode). */
export const RESTORE_MODES = ['merge', 'replace'] as const;
export type RestoreMode = (typeof RESTORE_MODES)[number];

/** Maximum NDJSON body accepted by the HTTP endpoint (2 GiB) unless configured. */
export const DEFAULT_RESTORE_MAX_BYTES = 2 * 1024 * 1024 * 1024;

/** Maximum length of one JSON line (`messages.raw` makes rows inherently large). */
export const DEFAULT_RESTORE_MAX_LINE_BYTES = 64 * 1024 * 1024;

/**
 * Largest single attachment reassembled. `AttachmentStore.put()` takes a whole
 * `Uint8Array`, so one payload must fit in memory; this bound stops a corrupt or
 * hostile `size` field from allocating without limit.
 */
export const DEFAULT_RESTORE_MAX_ATTACHMENT_BYTES = 256 * 1024 * 1024;

/** In-flight `attachment` blocks (the exporter emits one at a time). */
const MAX_PENDING_ATTACHMENTS = 16;

/** Rejection classes, mapped to HTTP status codes by `restore-routes.ts`. */
export type RestoreErrorCode =
  | 'invalid_backup'
  | 'unsupported_version'
  | 'manifest_mismatch'
  | 'too_large'
  | 'attachments_unavailable'
  | 'target_schema'
  | 'references_missing';

/** A rejected restore. The message names the offending line where possible. */
export class RestoreError extends Error {
  readonly code: RestoreErrorCode;

  constructor(message: string, code: RestoreErrorCode = 'invalid_backup') {
    super(message);
    this.name = 'RestoreError';
    this.code = code;
  }
}

/** One table as declared by the export manifest. */
export interface BackupManifestTable {
  name: string;
  /** Rows in the backup; 0 for content tables whose data is the chunk stream. */
  rows: number;
  /** `attachment_chunk` when the table's content is not exported as row lines. */
  contentExportedAs: string | null;
}

/** The validated first line of a backup. */
export interface BackupManifest {
  format: string;
  version: number;
  createdAt: string | null;
  runtime: string | null;
  store: {kind: string | null; location: string | null; error: string | null} | null;
  tables: BackupManifestTable[];
}

/** Rows per table, keyed by table name. */
export type RestoreTableCounts = Record<string, number>;

/** What the attachment section of a restore did. */
export interface RestoreAttachmentStats {
  /** Payloads written or de-duplicated through the `AttachmentStore`. */
  stored: number;
  /** Payloads whose reassembled bytes matched their declared sha256 and size. */
  verified: number;
  /** Payloads the backup itself could not export (`attachment_error` lines). */
  missing: number;
}

/** Result of a restore or dry run. */
export interface RestoreReport {
  ok: boolean;
  mode: RestoreMode;
  dryRun: boolean;
  runtime: 'node' | 'workers';
  /** Summary of the backup's manifest (null when rejected before reading it). */
  manifest: BackupManifest | null;
  /** Rows per table as present in the backup (validated against the manifest). */
  tables: RestoreTableCounts;
  /** Rows ignored by `INSERT OR IGNORE` because the target already had them. */
  skipped: RestoreTableCounts;
  /** Rows deleted per table (replace); for a dry run, the planned deletions. */
  deleted: RestoreTableCounts;
  /** Total row lines restored (or validated by a dry run). */
  rows: number;
  attachments: RestoreAttachmentStats;
  /** Attachment backend that received the payloads, when any were restored. */
  attachmentStore: string | null;
  /** Decoded NDJSON bytes consumed. */
  bytes: number;
  /** SHA-256 of the LF-normalised NDJSON lines (evidence for the operator). */
  checksum: string;
  /** Non-fatal findings (missing payloads, skipped lazy tables, DO caveats). */
  warnings: string[];
  /** Fatal errors: empty on success (the engine throws on failure). */
  errors: string[];
  durationMs: number;
}

/** How to run a restore. */
export interface RestoreOptions {
  /** `merge` (default) or `replace`. */
  mode?: RestoreMode;
  /** Validate and report only; never writes. */
  dryRun?: boolean;
  /** Workers/DO bindings (R2 bucket, settings); undefined on Node. */
  env?: unknown;
  /** Cap on decoded NDJSON bytes (HTTP request limit). */
  maxBytes?: number;
  /** Cap on one JSON line. */
  maxLineBytes?: number;
  /** Cap on one reassembled attachment. */
  maxAttachmentBytes?: number;
  /** Restore database rows only; verify payload hashes but do not store bytes. */
  skipAttachments?: boolean;
}

/** One JSON value as parsed from a line. */
type Row = Record<string, unknown>;

/** The subset of a prepared statement used here (Node and the DO shim agree). */
interface BoundStatement {
  run(...params: unknown[]): {changes: number};
}

interface TableInfoColumn {
  name: string;
  notnull: number;
  dflt_value: unknown;
  pk: number;
}

interface TableState {
  /** Insert order = column order of the table's first row. */
  columns: string[] | null;
  statement: BoundStatement | null;
  /** Columns the target requires in every insert (NOT NULL, no default, not PK). */
  required: Set<string>;
  known: Set<string>;
}

interface PendingAttachment {
  sha256: string;
  /** Declared size, or null when a chunk arrived without an `attachment` line. */
  size: number | null;
  mimeType: string | null;
  filename: string | null;
  hash: Hash;
  /** Exact-size buffer when the size is declared (null in a dry run). */
  buffer: Uint8Array | null;
  /** Chunks retained for the unknown-size case (null when a size is declared). */
  parts: Uint8Array[] | null;
  received: number;
  nextSeq: number;
  /** Line of the `attachment` (or first chunk) record, for error messages. */
  lineNo: number;
}

interface EndTotals {
  tables: number;
  rows: number;
  attachments: number;
  attachmentChunks: number;
  missingAttachments: number;
}

/** Bindings-first, then `process.env` (same rule as the attachment store). */
function readSetting(env: unknown, key: string): string | undefined {
  const record = typeof env === 'object' && env !== null ? (env as Record<string, unknown>) : undefined;
  const bound = record?.[key];
  if (typeof bound === 'string' && bound.length > 0) return bound;
  const proc = (globalThis as {process?: {env?: Record<string, string | undefined>}}).process;
  const value = proc?.env?.[key];
  return value !== undefined && value.length > 0 ? value : undefined;
}

function positiveInteger(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined;
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message.length > 0 ? error.message : error.name || 'unknown error';
  return String(error);
}

/** Safe SQL identifier quoting for a manifest/PRAGMA table or column name. */
function quoteIdentifier(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

/** The 2 GiB default, overridable with `RESTORE_MAX_BYTES`. */
export function restoreMaxBytes(env?: unknown): number {
  return positiveInteger(readSetting(env, 'RESTORE_MAX_BYTES')) ?? DEFAULT_RESTORE_MAX_BYTES;
}

/** The per-line cap, overridable with `RESTORE_MAX_LINE_BYTES`. */
export function restoreMaxLineBytes(env?: unknown): number {
  return positiveInteger(readSetting(env, 'RESTORE_MAX_LINE_BYTES')) ?? DEFAULT_RESTORE_MAX_LINE_BYTES;
}

/** The per-attachment cap, overridable with `RESTORE_MAX_ATTACHMENT_BYTES`. */
export function restoreMaxAttachmentBytes(env?: unknown): number {
  return (
    positiveInteger(readSetting(env, 'RESTORE_MAX_ATTACHMENT_BYTES')) ?? DEFAULT_RESTORE_MAX_ATTACHMENT_BYTES
  );
}

/** True for the documented `merge`/`replace` values (case-insensitive). */
export function isRestoreMode(value: unknown): value is RestoreMode {
  return typeof value === 'string' && (RESTORE_MODES as readonly string[]).includes(value.toLowerCase());
}

/** Every user table in the target database (what a backup may reference). */
export function restoreTargetTables(): string[] {
  return backupTableNames();
}

/** Target column metadata, used to validate a row before binding it. */
function tableColumns(table: string): Map<string, TableInfoColumn> {
  const rows = db.prepare(`PRAGMA table_info(${quoteIdentifier(table)})`).all() as unknown as TableInfoColumn[];
  const columns = new Map<string, TableInfoColumn>();
  for (const row of rows) columns.set(String(row.name), row);
  return columns;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Decodes one `row` value: the inverse of `encodeBackupValue` in `backup.ts`.
 * `{"$blob":…}` becomes bytes, `{"$bigint":…}` becomes a BigInt, JSON-native
 * values stay as-is; anything else is a clear error instead of junk in the DB.
 */
export function decodeBackupValue(value: unknown, context: string): unknown {
  if (value === null) return null;
  if (typeof value === 'string' || typeof value === 'number') return value;
  if (typeof value === 'boolean') return value ? 1 : 0;
  if (isPlainObject(value)) {
    const keys = Object.keys(value);
    if (keys.length === 1 && keys[0] === '$blob' && typeof value.$blob === 'string') {
      return decodeBase64(value.$blob, `${context}: $blob`);
    }
    if (keys.length === 1 && keys[0] === '$bigint' && typeof value.$bigint === 'string') {
      if (!/^-?\d+$/.test(value.$bigint)) {
        throw new RestoreError(`${context}: $bigint is not an integer (${value.$bigint.slice(0, 40)})`);
      }
      return BigInt(value.$bigint);
    }
    throw new RestoreError(
      `${context}: unsupported object value; only {"$blob":…} and {"$bigint":…} are valid in a row`,
    );
  }
  throw new RestoreError(`${context}: unsupported JSON value (${Array.isArray(value) ? 'array' : typeof value})`);
}

/** Strict standard base64: a corrupt backup must fail here, not write junk. */
function decodeBase64(text: string, context: string): Uint8Array {
  if (text.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(text)) {
    throw new RestoreError(`${context}: invalid base64 (length ${text.length})`);
  }
  const bytes = Buffer.from(text, 'base64');
  if (bytes.length > 0 && bytes.toString('base64') !== text) {
    throw new RestoreError(`${context}: non-canonical base64`);
  }
  return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

/** Lowercase hex sha256 validation for record fields. */
function normalizeSha256(value: unknown, at: string): string {
  const shown = JSON.stringify(value) ?? String(value);
  if (typeof value !== 'string' || !/^[a-f0-9]{64}$/i.test(value)) {
    throw new RestoreError(`${at}: invalid sha256 content address (${shown.slice(0, 80)})`);
  }
  return value.toLowerCase();
}

function parseManifest(record: Row, lineNo: number, targetTables: Set<string>): BackupManifest {
  const at = `line ${lineNo}`;
  if (record.format !== BACKUP_FORMAT) {
    throw new RestoreError(
      `${at}: not a ${BACKUP_FORMAT} export (format is ${JSON.stringify(record.format)}). ` +
        'A .tar.gz from the VPS backup script is a SQLite snapshot; restore it with scripts/restore.mjs --file …tar.gz.',
    );
  }
  const version = Number(record.version);
  if (!Number.isInteger(version)) {
    throw new RestoreError(`${at}: manifest version is not an integer (${JSON.stringify(record.version)})`);
  }
  if (version !== BACKUP_VERSION) {
    const detail =
      version > BACKUP_VERSION
        ? `it was written by a newer version (this app imports version ${BACKUP_VERSION}); upgrade the app first`
        : `this app imports version ${BACKUP_VERSION}`;
    throw new RestoreError(`${at}: unsupported backup format version ${version}: ${detail}`, 'unsupported_version');
  }
  if (!Array.isArray(record.tables)) {
    throw new RestoreError(`${at}: manifest has no "tables" list`);
  }
  const tables: BackupManifestTable[] = [];
  const seen = new Set<string>();
  for (const entry of record.tables) {
    if (!isPlainObject(entry)) throw new RestoreError(`${at}: manifest table entry is not an object`);
    const name = entry.name;
    if (typeof name !== 'string' || name.length === 0) {
      throw new RestoreError(`${at}: manifest table entry has no name`);
    }
    if (seen.has(name)) throw new RestoreError(`${at}: table "${name}" is listed twice in the manifest`);
    seen.add(name);
    const rows = Number(entry.rows);
    if (!Number.isSafeInteger(rows) || rows < 0) {
      throw new RestoreError(`${at}: table "${name}" has an invalid row count (${JSON.stringify(entry.rows)})`);
    }
    if (targetTables.has(name) && tableColumns(name).size === 0) {
      throw new RestoreError(`${at}: target table "${name}" has no columns (schema mismatch)`, 'target_schema');
    }
    const content = entry.contentExportedAs;
    if (content !== null && content !== undefined && typeof content !== 'string') {
      throw new RestoreError(`${at}: table "${name}" has an invalid contentExportedAs value`);
    }
    tables.push({name, rows, contentExportedAs: typeof content === 'string' ? content : null});
  }
  const store = isPlainObject(record.store) ? record.store : null;
  return {
    format: BACKUP_FORMAT,
    version,
    createdAt: typeof record.createdAt === 'string' ? record.createdAt : null,
    runtime: typeof record.runtime === 'string' ? record.runtime : null,
    store: store
      ? {
          kind: typeof store.kind === 'string' ? store.kind : null,
          location: typeof store.location === 'string' ? store.location : null,
          error: typeof store.error === 'string' ? store.error : null,
        }
      : null,
    tables,
  };
}

function parseEnd(record: Row, lineNo: number): EndTotals {
  const at = `line ${lineNo}: "end" line`;
  const count = (key: string): number => {
    const value = Number(record[key]);
    if (!Number.isSafeInteger(value) || value < 0) {
      throw new RestoreError(`${at}: invalid ${key} total (${JSON.stringify(record[key])})`, 'manifest_mismatch');
    }
    return value;
  };
  return {
    tables: count('tables'),
    rows: count('rows'),
    attachments: count('attachments'),
    attachmentChunks: count('attachmentChunks'),
    missingAttachments: count('missingAttachments'),
  };
}

/**
 * Splits a byte stream into LF-terminated NDJSON lines.
 *
 * Handles a final line without a trailing newline (the `end` line is required
 * separately) and rejects an over-long line, which is how a binary file that is
 * not NDJSON at all gets caught early.
 */
export async function* ndjsonLines(
  source: AsyncIterable<Uint8Array>,
  maxLineBytes = DEFAULT_RESTORE_MAX_LINE_BYTES,
): AsyncGenerator<string> {
  const decoder = new TextDecoder();
  let buffer = '';
  let bufferBytes = 0;
  for await (const chunk of source) {
    const text = decoder.decode(chunk, {stream: true});
    buffer += text;
    bufferBytes += Buffer.byteLength(text);
    let index = buffer.indexOf('\n');
    while (index >= 0) {
      const line = buffer.slice(0, index);
      buffer = buffer.slice(index + 1);
      bufferBytes -= Buffer.byteLength(line) + 1;
      yield line.endsWith('\r') ? line.slice(0, -1) : line;
      index = buffer.indexOf('\n');
    }
    if (bufferBytes > maxLineBytes) {
      throw new RestoreError(
        `backup line longer than ${maxLineBytes} bytes (RESTORE_MAX_LINE_BYTES): ` +
          'the file is corrupt or is not an NDJSON export',
        'too_large',
      );
    }
  }
  buffer += decoder.decode();
  if (buffer.length > 0) {
    yield buffer.endsWith('\r') ? buffer.slice(0, -1) : buffer;
  }
}

/** Restores from an already-split line source (the engine entry point). */
export function restoreNdjsonLines(
  lines: AsyncIterable<string>,
  options: RestoreOptions = {},
): Promise<RestoreReport> {
  return runRestore(lines, options);
}

/**
 * Restores from a byte stream (an HTTP body or a file), enforcing `maxBytes` on
 * the decoded NDJSON bytes so a gzip bomb cannot exhaust the process.
 */
export async function restoreNdjsonStream(
  source: AsyncIterable<Uint8Array>,
  options: RestoreOptions = {},
): Promise<RestoreReport> {
  const maxBytes = options.maxBytes ?? restoreMaxBytes(options.env);
  const maxLineBytes = options.maxLineBytes ?? restoreMaxLineBytes(options.env);
  let consumed = 0;
  async function* limited(): AsyncGenerator<Uint8Array> {
    for await (const chunk of source) {
      consumed += chunk.byteLength;
      if (consumed > maxBytes) {
        throw new RestoreError(
          `backup is larger than the ${maxBytes} byte restore limit (RESTORE_MAX_BYTES)`,
          'too_large',
        );
      }
      yield chunk;
    }
  }
  return runRestore(ndjsonLines(limited(), maxLineBytes), options);
}

/** Restores from an in-memory NDJSON document (tests and small files). */
export async function restoreNdjsonText(text: string, options: RestoreOptions = {}): Promise<RestoreReport> {
  const bytes = new TextEncoder().encode(text);
  const source = (async function* one(): AsyncGenerator<Uint8Array> {
    yield bytes;
  })();
  return restoreNdjsonStream(source, options);
}

/** One referential-integrity probe: label plus SQL returning a single count. */
interface ReferenceCheck {
  label: string;
  /** Broken account/mailbox/message references hide mail; dangling links only degrade. */
  severity: 'error' | 'warning';
  sql: string;
}

function referenceChecks(tables: Set<string>): ReferenceCheck[] {
  const checks: ReferenceCheck[] = [];
  const has = (table: string): boolean => tables.has(table);
  const columnsOf = (table: string): Set<string> => new Set(tableColumns(table).keys());
  if (!has('accounts')) return checks;
  const accountIdTables = [...tables].filter(table => table !== 'accounts' && columnsOf(table).has('account_id'));
  for (const table of accountIdTables) {
    checks.push({
      label: `${table}.account_id`,
      severity: 'error',
      sql: `SELECT COUNT(*) AS n FROM ${quoteIdentifier(table)}
             WHERE account_id IS NOT NULL AND account_id NOT IN (SELECT id FROM accounts)`,
    });
  }
  if (has('messages') && has('mailboxes') && columnsOf('messages').has('mailbox_id')) {
    checks.push({
      label: 'messages.mailbox_id',
      severity: 'error',
      sql: `SELECT COUNT(*) AS n FROM messages
             WHERE mailbox_id IS NOT NULL AND mailbox_id NOT IN (SELECT id FROM mailboxes)`,
    });
  }
  for (const table of ['message_attachments', 'message_tags']) {
    if (has(table) && has('messages') && columnsOf(table).has('message_id')) {
      checks.push({
        label: `${table}.message_id`,
        severity: 'error',
        sql: `SELECT COUNT(*) AS n FROM ${quoteIdentifier(table)}
               WHERE message_id IS NOT NULL AND message_id NOT IN (SELECT id FROM messages)`,
      });
    }
  }
  if (has('message_attachments') && has('attachment_blobs')) {
    checks.push({
      label: 'message_attachments.sha256',
      severity: 'warning',
      sql: `SELECT COUNT(*) AS n FROM message_attachments
             WHERE sha256 IS NOT NULL AND sha256 NOT IN (SELECT sha256 FROM attachment_blobs)`,
    });
  }
  return checks;
}

function referenceViolations(checks: readonly ReferenceCheck[]): Map<string, number> {
  const violations = new Map<string, number>();
  for (const check of checks) {
    const row = db.prepare(check.sql).get() as unknown as {n: number} | undefined;
    violations.set(check.label, Number(row?.n ?? 0));
  }
  return violations;
}

/** Joins reassembled chunk views for `AttachmentStore.put()`. */
function concatChunks(parts: readonly Uint8Array[], size: number): Uint8Array {
  const output = new Uint8Array(size);
  let offset = 0;
  for (const part of parts) {
    output.set(part, offset);
    offset += part.byteLength;
  }
  return output;
}

/** The engine behind every wrapper. */
async function runRestore(lines: AsyncIterable<string>, options: RestoreOptions): Promise<RestoreReport> {
  const startedAt = Date.now();
  const env = options.env;
  const mode: RestoreMode = options.mode ?? 'merge';
  const dryRun = options.dryRun === true;
  const runtime = runtimeName(env as AppEnv | undefined);
  const skipAttachments = options.skipAttachments === true;
  const maxAttachmentBytes = options.maxAttachmentBytes ?? restoreMaxAttachmentBytes(env);
  // A real restore may create the lazily-created attachment tables; a dry run
  // must not write, so it validates against the schema as it is.
  if (!dryRun) ensureAttachmentSchema();
  const targetTables = new Set(restoreTargetTables());

  const report: RestoreReport = {
    ok: true,
    mode,
    dryRun,
    runtime,
    manifest: null,
    tables: {},
    skipped: {},
    deleted: {},
    rows: 0,
    attachments: {stored: 0, verified: 0, missing: 0},
    attachmentStore: null,
    bytes: 0,
    checksum: '',
    warnings: [],
    errors: [],
    durationMs: 0,
  };

  const hash = createHash('sha256');
  const declaredAttachments = new Set<string>();
  const unknownTypes = new Set<string>();
  const rowCounts = new Map<string, number>();
  const tableStates = new Map<string, TableState>();
  const pending = new Map<string, PendingAttachment>();

  let lineNo = 0;
  let manifest: BackupManifest | null = null;
  let end: EndTotals | null = null;
  let rowLines = 0;
  let attachmentLines = 0;
  let chunkLines = 0;
  let errorLines = 0;
  let transactionOpen = false;
  let store: AttachmentStore | null = null;
  let storeError: string | null = null;
  const beforeViolations = new Map<string, number>();
  let checks: ReferenceCheck[] = [];

  if (mode === 'replace' && runtime === 'workers') {
    report.warnings.push(
      'mode=replace is best-effort on Workers: Durable Object transactions are no-ops, so an ' +
        'interrupted replace can leave a partially restored installation. Re-run the same restore to converge.',
    );
  }

  const rollback = (): void => {
    if (!transactionOpen) return;
    transactionOpen = false;
    try {
      db.exec('ROLLBACK');
    } catch {
      // Already rolled back / never committed by the runtime: nothing to undo.
    }
  };

  const commit = (): void => {
    if (!transactionOpen) return;
    transactionOpen = false;
    db.exec('COMMIT');
  };

  /** Opens the single write transaction; a no-op for dry runs and Workers. */
  const ensureTransaction = (): void => {
    if (dryRun || runtime !== 'node' || transactionOpen) return;
    db.exec('BEGIN IMMEDIATE');
    transactionOpen = true;
  };

  const resolveStore = (): AttachmentStore | null => {
    if (store || storeError) return store;
    try {
      store = getAttachmentStore(env);
      report.attachmentStore = store.describe();
    } catch (error) {
      storeError = errorMessage(error);
    }
    return store;
  };

  /** Prepared statement for one table, validated against the target schema. */
  const statementFor = (table: string, row: Row, line: number): TableState => {
    const at = `line ${line}`;
    let state = tableStates.get(table);
    if (!state) {
      const columns = tableColumns(table);
      const required = new Set<string>();
      for (const [name, info] of columns) {
        if (Number(info.notnull) === 1 && info.dflt_value === null && Number(info.pk) === 0) {
          required.add(name);
        }
      }
      state = {columns: null, statement: null, required, known: new Set(columns.keys())};
      tableStates.set(table, state);
    }
    const keys = Object.keys(row);
    for (const key of keys) {
      if (!state.known.has(key)) {
        throw new RestoreError(
          `${at}: table "${table}" has no column "${key}" in this installation ` +
            '(the backup comes from a different or newer schema)',
          'target_schema',
        );
      }
    }
    for (const required of state.required) {
      if (!keys.includes(required)) {
        throw new RestoreError(
          `${at}: row for table "${table}" is missing required column "${required}" ` +
            '(the backup comes from a different or older schema)',
          'target_schema',
        );
      }
    }
    if (state.columns === null) {
      state.columns = keys;
      const sql = `INSERT OR IGNORE INTO ${quoteIdentifier(table)} (${keys
        .map(quoteIdentifier)
        .join(', ')}) VALUES (${keys.map(() => '?').join(', ')})`;
      state.statement = db.prepare(sql) as unknown as BoundStatement;
    } else if (state.columns.length !== keys.length || state.columns.some(key => !(key in row))) {
      throw new RestoreError(
        `${at}: row for table "${table}" has different columns than the table's first row (corrupt backup)`,
      );
    }
    return state;
  };

  const countRow = (table: string): void => {
    rowCounts.set(table, (rowCounts.get(table) ?? 0) + 1);
    rowLines += 1;
  };

  const insertRow = (table: string, row: Row, line: number): void => {
    const state = statementFor(table, row, line);
    const columns = state.columns ?? [];
    const values = columns.map(column => decodeBackupValue(row[column], `line ${line}: row for "${table}"`));
    if (dryRun) return;
    ensureTransaction();
    const result = state.statement?.run(...values);
    if (Number(result?.changes ?? 0) > 0) return;
    report.skipped[table] = (report.skipped[table] ?? 0) + 1;
  };

  const startAttachment = (record: Row, line: number): void => {
    const at = `line ${line}`;
    const sha256 = normalizeSha256(record.sha256, at);
    if (declaredAttachments.has(sha256) || pending.has(sha256)) {
      throw new RestoreError(`${at}: attachment ${sha256} is declared twice`);
    }
    if (pending.size >= MAX_PENDING_ATTACHMENTS) {
      throw new RestoreError(
        `${at}: more than ${MAX_PENDING_ATTACHMENTS} attachments are being reassembled at once; ` +
          'the backup is not in the documented export order',
      );
    }
    const declared = record.size === null || record.size === undefined ? null : Number(record.size);
    if (declared !== null && (!Number.isSafeInteger(declared) || declared < 0)) {
      throw new RestoreError(`${at}: attachment ${sha256} has an invalid size`);
    }
    if (declared !== null && declared > maxAttachmentBytes) {
      throw new RestoreError(
        `${at}: attachment ${sha256} is ${declared} bytes, above the ${maxAttachmentBytes} byte restore ` +
          'limit (RESTORE_MAX_ATTACHMENT_BYTES)',
        'too_large',
      );
    }
    declaredAttachments.add(sha256);
    attachmentLines += 1;
    pending.set(sha256, {
      sha256,
      size: declared,
      mimeType: typeof record.mimeType === 'string' ? record.mimeType : null,
      filename: typeof record.filename === 'string' ? record.filename : null,
      hash: createHash('sha256'),
      buffer: declared !== null && !dryRun ? new Uint8Array(declared) : null,
      parts: declared === null ? [] : null,
      received: 0,
      nextSeq: 0,
      lineNo: line,
    });
  };

  const chunkOf = (record: Row, line: number): void => {
    const at = `line ${line}`;
    const sha256 = normalizeSha256(record.sha256, at);
    let current = pending.get(sha256);
    if (!current) {
      // Not emitted by this app's exporter (it always writes `attachment`
      // first), but a benign forward-compatible order: verify the bytes and let
      // put() fall back to the restored catalog row for metadata.
      if (pending.size >= MAX_PENDING_ATTACHMENTS) {
        throw new RestoreError(`${at}: too many attachments are being reassembled at once`);
      }
      report.warnings.push(
        `${at}: attachment_chunk for ${sha256} without a preceding attachment line`,
      );
      current = {
        sha256,
        size: null,
        mimeType: null,
        filename: null,
        hash: createHash('sha256'),
        buffer: null,
        parts: [],
        received: 0,
        nextSeq: 0,
        lineNo: line,
      };
      pending.set(sha256, current);
      attachmentLines += 1;
    }
    const seq = Number(record.seq);
    if (!Number.isSafeInteger(seq) || seq < 0) {
      throw new RestoreError(`${at}: attachment ${sha256} has an invalid chunk seq`);
    }
    if (seq !== current.nextSeq) {
      throw new RestoreError(
        `${at}: attachment ${sha256} chunk seq ${seq} is out of order (expected ${current.nextSeq})`,
      );
    }
    if (typeof record.data !== 'string') {
      throw new RestoreError(`${at}: attachment ${sha256} chunk has no "data" string`);
    }
    const bytes = decodeBase64(record.data, `${at}: attachment ${sha256} chunk ${seq}`);
    if (current.size !== null && current.received + bytes.byteLength > current.size) {
      throw new RestoreError(
        `${at}: attachment ${sha256} has more bytes than its declared ${current.size} byte size`,
      );
    }
    current.hash.update(bytes);
    if (current.buffer) current.buffer.set(bytes, current.received);
    else if (current.parts && !dryRun) current.parts.push(bytes);
    current.received += bytes.byteLength;
    current.nextSeq += 1;
    chunkLines += 1;
  };

  const finalizeAttachment = async (current: PendingAttachment): Promise<void> => {
    const at = `line ${current.lineNo}: attachment ${current.sha256}`;
    if (current.size !== null && current.received !== current.size) {
      throw new RestoreError(
        `${at}: reassembled ${current.received} bytes but the backup declared ${current.size} ` +
          '(truncated attachment section)',
      );
    }
    const digest = current.hash.digest('hex');
    if (digest !== current.sha256) {
      throw new RestoreError(
        `${at}: sha256 mismatch: the chunk bytes hash to ${digest}; the backup is corrupt`,
      );
    }
    report.attachments.verified += 1;
    if (dryRun || skipAttachments) return;
    const attachmentStore = resolveStore();
    if (!attachmentStore) {
      throw new RestoreError(
        `attachment ${current.sha256} could not be stored: ${storeError ?? 'no attachment store'}. ` +
          'Fix ATTACHMENTS_STORE (or its R2/fs configuration) and re-run; database rows alone can be ' +
          'restored with skipAttachments.',
        'attachments_unavailable',
      );
    }
    const content = current.buffer ?? concatChunks(current.parts ?? [], current.received);
    const meta = await attachmentStore.put({
      content,
      ...(current.filename !== null ? {filename: current.filename} : {}),
      ...(current.mimeType !== null ? {mimeType: current.mimeType} : {}),
    });
    if (meta.sha256 !== current.sha256) {
      throw new RestoreError(
        `${at}: the attachment store stored ${meta.sha256} instead of the declared content address`,
      );
    }
    report.attachments.stored += 1;
  };

  const finalizePending = async (): Promise<void> => {
    if (pending.size === 0) return;
    const current = [...pending.values()];
    pending.clear();
    for (const attachment of current) await finalizeAttachment(attachment);
  };

  /** `replace`: wipe the target rows of every table the backup declares. */
  const wipeTarget = (): void => {
    if (mode !== 'replace' || !manifest) return;
    // Reverse manifest order: children before parents, so foreign keys (should a
    // future schema declare any) would stay satisfied throughout.
    const tables = manifest.tables
      .map(table => table.name)
      .filter(name => targetTables.has(name))
      .reverse();
    if (dryRun) {
      for (const table of tables) {
        const row = db
          .prepare(`SELECT COUNT(*) AS n FROM ${quoteIdentifier(table)}`)
          .get() as unknown as {n: number} | undefined;
        report.deleted[table] = Number(row?.n ?? 0);
      }
      return;
    }
    ensureTransaction();
    for (const table of tables) {
      const result = (db.prepare(`DELETE FROM ${quoteIdentifier(table)}`) as unknown as BoundStatement).run();
      report.deleted[table] = Number(result?.changes ?? 0);
    }
  };

  const verifyTotals = (): void => {
    if (!manifest || !end) return;
    if (end.tables !== manifest.tables.length) {
      throw new RestoreError(
        `"end" line says ${end.tables} tables, the manifest lists ${manifest.tables.length}`,
        'manifest_mismatch',
      );
    }
    if (end.rows !== rowLines) {
      throw new RestoreError(
        `"end" line says ${end.rows} rows, the backup contains ${rowLines} (truncated or corrupt file)`,
        'manifest_mismatch',
      );
    }
    if (end.attachments !== attachmentLines) {
      throw new RestoreError(
        `"end" line says ${end.attachments} attachments, the backup contains ${attachmentLines}`,
        'manifest_mismatch',
      );
    }
    if (end.attachmentChunks !== chunkLines) {
      throw new RestoreError(
        `"end" line says ${end.attachmentChunks} attachment chunks, the backup contains ${chunkLines}`,
        'manifest_mismatch',
      );
    }
    if (end.missingAttachments !== errorLines) {
      throw new RestoreError(
        `"end" line says ${end.missingAttachments} missing attachments, the backup has ${errorLines} ` +
          'attachment_error line(s)',
        'manifest_mismatch',
      );
    }
    for (const table of manifest.tables) {
      if (table.contentExportedAs !== null) continue;
      const parsed = rowCounts.get(table.name) ?? 0;
      if (parsed !== table.rows) {
        throw new RestoreError(
          `table "${table.name}": manifest says ${table.rows} rows, the backup contains ${parsed} ` +
            '(truncated or corrupt file)',
          'manifest_mismatch',
        );
      }
    }
  };

  const verifyReferences = (): void => {
    if (checks.length === 0) return;
    const after = referenceViolations(checks);
    const errors: string[] = [];
    for (const check of checks) {
      const now = after.get(check.label) ?? 0;
      const before = beforeViolations.get(check.label) ?? 0;
      // A replace starts from an empty target, so any violation is the backup's;
      // a merge is only responsible for violations it introduced.
      if (mode === 'replace' ? now > 0 : now > before) {
        const detail = mode === 'replace' ? `${now} row(s)` : `${now - before} new row(s)`;
        if (check.severity === 'error') errors.push(`${check.label}: ${detail}`);
        else report.warnings.push(`${check.label}: ${detail} point at records not in the backup`);
      }
    }
    if (errors.length > 0) {
      throw new RestoreError(
        `restore would leave rows pointing at missing records: ${errors.join('; ')}. ` +
          'This usually means mode=merge skipped identity rows that already exist in the target with ' +
          'a different id or email (for example the seeded account of a fresh install). Use ' +
          'mode=replace for a full restore into a fresh installation.',
        'references_missing',
      );
    }
  };

  try {
    if (!dryRun) {
      checks = referenceChecks(new Set(restoreTargetTables()));
      for (const [label, count] of referenceViolations(checks)) beforeViolations.set(label, count);
    }
    for await (const rawLine of lines) {
      lineNo += 1;
      const line = rawLine.trim();
      if (line.length === 0) continue;
      report.bytes += Buffer.byteLength(line) + 1;
      hash.update(line);
      hash.update('\n');
      let record: Row;
      try {
        const parsed: unknown = JSON.parse(line);
        if (!isPlainObject(parsed)) {
          throw new RestoreError(`line ${lineNo}: every backup line must be a JSON object`);
        }
        record = parsed;
      } catch (error) {
        if (error instanceof RestoreError) throw error;
        throw new RestoreError(`line ${lineNo}: invalid JSON (${errorMessage(error)}): ${line.slice(0, 200)}`);
      }
      if (manifest === null) {
        if (record.type !== 'manifest') {
          throw new RestoreError(
            `line ${lineNo}: a backup must start with a "manifest" line (found "${String(record.type)}")`,
          );
        }
        manifest = parseManifest(record, lineNo, targetTables);
        report.manifest = manifest;
        for (const table of manifest.tables) {
          if (targetTables.has(table.name)) continue;
          report.warnings.push(
            `table "${table.name}" has no schema in this installation; its rows will be skipped. ` +
              'Start the app once against this database (which creates lazy tables) and re-run to ' +
              'restore them.',
          );
        }
        wipeTarget();
        continue;
      }
      if (end !== null) {
        throw new RestoreError(`${lineNo}: unexpected content after the "end" line (file has trailing data)`);
      }
      switch (record.type) {
        case 'manifest':
          throw new RestoreError(`line ${lineNo}: duplicate manifest line`);
        case 'row': {
          const table = record.table;
          if (typeof table !== 'string' || table.length === 0) {
            throw new RestoreError(`line ${lineNo}: row has no table name`);
          }
          const spec = manifest.tables.find(entry => entry.name === table);
          if (!spec) {
            throw new RestoreError(`line ${lineNo}: row for table "${table}" that the manifest does not declare`);
          }
          if (spec.contentExportedAs !== null) {
            throw new RestoreError(
              `line ${lineNo}: table "${table}" is exported as "${spec.contentExportedAs}" lines, not row lines`,
            );
          }
          countRow(table);
          if (!targetTables.has(table)) break;
          if (!isPlainObject(record.row)) {
            throw new RestoreError(`line ${lineNo}: row for table "${table}" has no row object`);
          }
          insertRow(table, record.row, lineNo);
          break;
        }
        case 'attachment':
          await finalizePending();
          startAttachment(record, lineNo);
          break;
        case 'attachment_chunk':
          chunkOf(record, lineNo);
          break;
        case 'attachment_error': {
          const at = `line ${lineNo}`;
          const sha256 = normalizeSha256(record.sha256, at);
          if (!declaredAttachments.has(sha256) && !pending.has(sha256)) {
            throw new RestoreError(`${at}: attachment_error for ${sha256} without a preceding attachment line`);
          }
          const current = pending.get(sha256);
          if (current) {
            pending.delete(sha256);
            if (current.received > 0) {
              report.warnings.push(
                `${at}: attachment ${sha256} was partially exported before the backup reported an error; ` +
                  `${current.received} partial byte(s) discarded`,
              );
            }
          }
          errorLines += 1;
          report.attachments.missing += 1;
          const detail = typeof record.error === 'string' ? record.error : 'unknown error';
          report.warnings.push(
            `${at}: payload ${sha256} is missing from the backup (${detail}); mail stays readable from the raw MIME`,
          );
          break;
        }
        case 'end':
          end = parseEnd(record, lineNo);
          await finalizePending();
          verifyTotals();
          break;
        default: {
          const type = String(record.type);
          if (!unknownTypes.has(type)) {
            unknownTypes.add(type);
            report.warnings.push(
              `line ${lineNo}: ignoring unknown record type "${type}" (forward compatibility)`,
            );
          }
          break;
        }
      }
    }
    if (manifest === null) {
      throw new RestoreError('the backup is empty: it has no manifest line');
    }
    if (end === null) {
      throw new RestoreError(
        'the backup has no "end" line: it is truncated (an interrupted download or export). Nothing was restored.',
        'invalid_backup',
      );
    }
    if (pending.size > 0) {
      await finalizePending();
    }
    verifyTotals();
    verifyReferences();
    commit();
  } catch (error) {
    rollback();
    report.ok = false;
    report.checksum = hash.digest('hex');
    report.durationMs = Date.now() - startedAt;
    // Validation/format problems are RestoreErrors; I/O problems (a broken gzip
    // stream, a dropped connection) keep their original type so the transport
    // layer can describe them, but both are recorded as the restore's failure.
    report.errors.push(errorMessage(error));
    throw error;
  }

  report.tables = {};
  if (manifest) {
    for (const table of manifest.tables) {
      if (table.contentExportedAs !== null) continue;
      report.tables[table.name] = rowCounts.get(table.name) ?? 0;
    }
  }
  report.rows = rowLines;
  report.checksum = hash.digest('hex');
  report.durationMs = Date.now() - startedAt;
  if (skipAttachments && report.attachments.verified > 0) {
    report.warnings.push(
      'attachment payloads were verified but not stored (skipAttachments): only database rows were restored',
    );
  }
  if (mode === 'replace' && runtime === 'node' && !dryRun) {
    const row = db
      .prepare('SELECT COUNT(*) AS n FROM accounts WHERE id = ?')
      .get(defaultAccount.id) as unknown as {n: number} | undefined;
    if (Number(row?.n ?? 0) === 0) {
      report.warnings.push(
        'mode=replace removed the account this process seeded at startup: restart the app so ' +
          'module-level defaults (default account, calendar owner) follow the restored accounts',
      );
    }
  }
  return report;
}
