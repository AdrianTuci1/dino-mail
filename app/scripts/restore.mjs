#!/usr/bin/env node
/**
 * Restore / import for DinoMail backups — the counterpart of `scripts/backup.mjs`.
 *
 * Inputs:
 *
 *   .ndjson / .ndjson.gz    the NDJSON backup format (HTTP export, backup.mjs --http)
 *   .tar.gz                 the VPS archive (backup.mjs local/docker: mail.db +
 *                           manifest.json + optional attachments/), or a tarball
 *                           that contains an .ndjson export
 *
 * Targets:
 *
 *   local database (default)  imports straight into MAIL_DB_PATH (--db) using
 *                             node:sqlite, restoring attachment payloads into the
 *                             configured backend layout (sqlite chunks or the fs
 *                             sharded directory). No dependencies, like backup.mjs.
 *   Worker / remote (--http)  POSTs the NDJSON to /api/admin/restore and prints
 *                             the server's report. Use this for R2 installs and
 *                             any instance with a session; the server restores
 *                             attachments through the AttachmentStore interface.
 *
 * Modes (NDJSON only):
 *
 *   merge (default)  INSERT OR IGNORE: never overwrites live mail, replaying the
 *                    same backup is a no-op, and it is the only mode that is safe
 *                    where there are no transactions (Cloudflare Durable Objects).
 *   replace          wipe the backup's tables first, then insert: an exact copy.
 *                  Needs --yes; on Workers it is best-effort (see docs/storage.md).
 *   --dry-run        validate everything (manifest, totals, every attachment
 *                    sha256, target schema) and print the report without writing.
 *
 * A .tar.gz is a full SQLite snapshot, so it always replaces the database file;
 * it needs --yes too, and the app must be stopped while it runs.
 *
 * Examples:
 *
 *   # VPS: restore an NDJSON export into the local store, verifying everything
 *   node scripts/restore.mjs --file /var/backups/dino-mail/morrow-backup-….ndjson.gz --dry-run
 *   node scripts/restore.mjs --file /var/backups/dino-mail/morrow-backup-….ndjson.gz
 *   node scripts/restore.mjs --file …ndjson.gz --mode replace --yes
 *
 *   # Workers / remote: POST the bytes to the admin endpoint
 *   node scripts/restore.mjs --http https://mail.example.com --file morrow-backup-….ndjson.gz \
 *     --cookie "morrow_session=<owner cookie>"
 *
 *   # VPS snapshot archive (stop the app first!)
 *   node scripts/restore.mjs --file /var/backups/dino-mail/morrow-backup-….tar.gz --dry-run
 *   node scripts/restore.mjs --file /var/backups/dino-mail/morrow-backup-….tar.gz --yes
 *
 * Exit code 0 = restored (or dry run verified); 1 = rejected, nothing written
 * (except a best-effort replace on a no-transaction runtime, documented).
 */

import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {
  copyFileSync,
  createReadStream,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readdirSync,
  readSync,
  closeSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {createInterface} from 'node:readline';
import {createGunzip} from 'node:zlib';
import {DatabaseSync} from 'node:sqlite';

// Legacy format identifiers, kept so backups written before the DinoMail
// rename still validate and restore (see docs/storage.md).
const BACKUP_FORMAT = 'morrow-backup';
const BACKUP_FORMAT_VPS = 'morrow-backup-vps';
const BACKUP_VERSION = 1;
const ATTACHMENT_CHUNK_SIZE = 1024 * 1024;

const MAX_LINE_BYTES = positiveInteger(process.env.RESTORE_MAX_LINE_BYTES) ?? 64 * 1024 * 1024;
const MAX_ATTACHMENT_BYTES =
  positiveInteger(process.env.RESTORE_MAX_ATTACHMENT_BYTES) ?? 256 * 1024 * 1024;
/** Same in-flight bound as the server engine. */
const MAX_PENDING_ATTACHMENTS = 16;

const USAGE = `Usage: node scripts/restore.mjs --file <backup> [options]

Input (required):
  --file <path>              .ndjson / .ndjson.gz backup, or a .tar.gz archive

Mode (NDJSON imports; default merge):
  --mode <merge|replace>     merge = INSERT OR IGNORE (safe, idempotent, default)
                             replace = wipe the backup's tables, then insert
  --replace                  alias for --mode replace
  --yes                      required for --mode replace and for .tar.gz restores
  --dry-run                  validate + report, write nothing

Local database import (default):
  --db <path>                target SQLite (default: MAIL_DB_PATH or ./data/mail.db)
  --store <sqlite|fs>        attachment backend layout (default: ATTACHMENTS_STORE or sqlite)
  --attachments-dir <path>   fs attachments dir (default: ATTACHMENTS_DIR or ./data/attachments)
  --skip-attachments         restore database rows only (payload hashes still verified)

Remote / Workers:
  --http <base-url>          POST <base-url>/api/admin/restore (NDJSON body streamed)
  --cookie <cookie>          Cookie header, e.g. "morrow_session=…" (default: RESTORE_COOKIE,
                             then BACKUP_COOKIE)
  --identity                 send the NDJSON without Content-Encoding (gzip is sent as-is
                             with Content-Encoding: gzip by default)

Common:
  -h, --help                 this help

Notes:
  - Stop the app before a local restore (sqlite mode): a live process may hold the
    database. An .ndjson merge/replace can run while it is stopped; restart the
    app afterwards so module-level defaults (default account, calendar owner)
    follow the restored rows.
  - A .tar.gz is a full SQLite snapshot: it replaces --db and restores the fs
    attachments/ directory. There is no merge for snapshots (use the .ndjson
    export for that).
  - The Worker endpoint caps the body at RESTORE_MAX_BYTES (2 GiB by default).

Examples:
  node scripts/restore.mjs --file backup.ndjson.gz --dry-run
  node scripts/restore.mjs --file backup.ndjson.gz --mode replace --yes
  node scripts/restore.mjs --file backup.ndjson.gz --http https://mail.example.com --cookie "morrow_session=…"
  node scripts/restore.mjs --file backup.tar.gz --yes
`;

function fail(message) {
  console.error(`restore: ${message}`);
  process.exit(1);
}

function log(message) {
  console.log(`restore: ${message}`);
}

function positiveInteger(value) {
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined;
}

/** Parses argv into the option map; validates the combinations up front. */
function parseArgs(argv) {
  const args = {
    mode: 'merge',
    dryRun: false,
    yes: false,
    identity: false,
    skipAttachments: false,
    store: process.env.ATTACHMENTS_STORE ?? 'sqlite',
    cookie: process.env.RESTORE_COOKIE ?? process.env.BACKUP_COOKIE,
    db: process.env.MAIL_DB_PATH ?? './data/mail.db',
    attachmentsDir: process.env.ATTACHMENTS_DIR,
  };
  const value = index => {
    const next = argv[index + 1];
    if (next === undefined) fail(`${argv[index]} needs a value`);
    return next;
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    switch (arg) {
      case '-h':
      case '--help':
        console.log(USAGE);
        process.exit(0);
        break;
      case '--file':
        args.file = value(index);
        index += 1;
        break;
      case '--http':
        args.http = value(index);
        index += 1;
        break;
      case '--cookie':
        args.cookie = value(index);
        index += 1;
        break;
      case '--db':
        args.db = value(index);
        index += 1;
        break;
      case '--store':
        args.store = value(index).toLowerCase();
        index += 1;
        break;
      case '--attachments-dir':
        args.attachmentsDir = value(index);
        index += 1;
        break;
      case '--mode':
        args.mode = value(index).toLowerCase();
        index += 1;
        break;
      case '--replace':
        args.mode = 'replace';
        break;
      case '--dry-run':
        args.dryRun = true;
        break;
      case '--yes':
        args.yes = true;
        break;
      case '--identity':
        args.identity = true;
        break;
      case '--skip-attachments':
        args.skipAttachments = true;
        break;
      default:
        fail(`unknown argument "${arg}" (try --help)`);
    }
  }
  if (!args.file) fail('--file is required (an .ndjson/.ndjson.gz backup or a .tar.gz archive)');
  if (!existsSync(args.file)) fail(`file not found: ${args.file}`);
  if (args.mode !== 'merge' && args.mode !== 'replace') {
    fail(`--mode must be merge or replace (got "${args.mode}")`);
  }
  if (args.store !== 'sqlite' && args.store !== 'fs') {
    fail(`--store must be sqlite or fs (got "${args.store}"); r2 payloads are restored with --http`);
  }
  return args;
}

/** Runs a command and fails the script on a non-zero status. */
function run(command, commandArgs, {capture = false} = {}) {
  const result = spawnSync(command, commandArgs, {
    encoding: 'utf8',
    stdio: capture ? ['ignore', 'pipe', 'pipe'] : ['ignore', 'ignore', 'pipe'],
  });
  if (result.error) fail(`could not run ${command}: ${result.error.message}`);
  if (result.status !== 0) {
    const detail = (result.stderr ?? '').trim();
    fail(`${command} ${commandArgs.join(' ')} failed (${result.status})${detail ? `: ${detail}` : ''}`);
  }
  return capture ? result.stdout : undefined;
}

function quoteIdentifier(name) {
  return `"${String(name).replace(/"/g, '""')}"`;
}

/** First two bytes 1f 8b: a gzip file (tar.gz or ndjson.gz). Reads 2 bytes only. */
function isGzipFile(filePath) {
  const fd = openSync(filePath, 'r');
  try {
    const header = Buffer.alloc(2);
    const read = readSync(fd, header, 0, 2, 0);
    return read === 2 && header[0] === 0x1f && header[1] === 0x8b;
  } finally {
    closeSync(fd);
  }
}

/** Reads the first bytes of a stream, then tears the pipeline down. */
function readPrefix(stream, size = 2) {
  return new Promise((resolve, reject) => {
    let data = Buffer.alloc(0);
    const finish = () => {
      stream.destroy();
      resolve(data.subarray(0, size));
    };
    stream.on('data', chunk => {
      data = Buffer.concat([data, chunk]);
      if (data.length >= size) finish();
    });
    stream.on('end', () => resolve(data.subarray(0, size)));
    stream.on('error', reject);
  });
}

/**
 * How many gzip layers wrap the file: 0 = plain NDJSON, 1 = normal .gz.
 *
 * A Workers deployment can hand back an already-gzipped export that the edge
 * compresses a second time (observed with `wrangler dev`: `GET /api/admin/backup`
 * returns two gzip layers). The restore script tolerates that instead of failing
 * on binary garbage, and the docs note it as an export-side gap.
 */
async function gzipLayers(filePath) {
  let layers = 0;
  while (layers < 3) {
    const base = createReadStream(filePath);
    let source = base;
    for (let index = 0; index < layers; index += 1) source = source.pipe(createGunzip());
    try {
      const prefix = await readPrefix(source, 2);
      if (prefix.length < 2 || prefix[0] !== 0x1f || prefix[1] !== 0x8b) break;
      layers += 1;
    } finally {
      source.destroy();
      base.destroy();
    }
  }
  return layers;
}

/** True when `tar -tzf` can list the file, i.e. it is a tar.gz archive. */
function isTarGz(filePath) {
  if (!isGzipFile(filePath)) return false;
  const result = spawnSync('tar', ['-tzf', filePath], {
    encoding: 'utf8',
    stdio: ['ignore', 'ignore', 'ignore'],
  });
  return result.status === 0;
}

/**
 * 'ndjson' or 'tar'. Uses the extension first (cheap); an unknown extension is
 * sniffed, and only then does it pay for a `tar -tzf` probe.
 */
function classifyInput(filePath) {
  const lower = filePath.toLowerCase();
  if (lower.endsWith('.ndjson') || lower.endsWith('.ndjson.gz') || lower.endsWith('.jsonl')) {
    return 'ndjson';
  }
  if (lower.endsWith('.tar.gz') || lower.endsWith('.tgz') || lower.endsWith('.tar')) return 'tar';
  if (!isGzipFile(filePath)) return 'ndjson';
  return isTarGz(filePath) ? 'tar' : 'ndjson';
}

/** Streams the lines of an NDJSON file (plain, gzipped, or double-gzipped). */
async function* readLines(filePath) {
  const layers = await gzipLayers(filePath);
  const source = createReadStream(filePath);
  let input = source;
  for (let index = 0; index < layers; index += 1) input = input.pipe(createGunzip());
  const reader = createInterface({input, crlfDelay: Infinity});
  try {
    for await (const line of reader) yield line;
  } finally {
    reader.close();
    input.destroy();
    source.destroy();
  }
}

/** SQLite table names (schema universe), same filter as the exporter. */
function listTables(database) {
  return database
    .prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
    )
    .all()
    .map(row => row.name);
}

function tableInfo(database, table) {
  return database.prepare(`PRAGMA table_info(${quoteIdentifier(table)})`).all();
}

function countRows(database, table) {
  const row = database.prepare(`SELECT COUNT(*) AS n FROM ${quoteIdentifier(table)}`).get();
  return Number(row?.n ?? 0);
}

/** Uses `$blob`/`$bigint` decoding; the inverse of the exporter's encoding. */
function decodeValue(value, context) {
  if (value === null) return null;
  if (typeof value === 'string' || typeof value === 'number') return value;
  if (typeof value === 'boolean') return value ? 1 : 0;
  if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
    const keys = Object.keys(value);
    if (keys.length === 1 && keys[0] === '$blob' && typeof value.$blob === 'string') {
      return decodeBase64(value.$blob, `${context}: $blob`);
    }
    if (keys.length === 1 && keys[0] === '$bigint' && typeof value.$bigint === 'string') {
      if (!/^-?\d+$/.test(value.$bigint)) throw new Error(`${context}: $bigint is not an integer`);
      return BigInt(value.$bigint);
    }
    throw new Error(`${context}: unsupported object value; only {"$blob"} and {"$bigint"} are valid in a row`);
  }
  throw new Error(`${context}: unsupported JSON value (${Array.isArray(value) ? 'array' : typeof value})`);
}

/** Strict standard base64; a corrupt backup must fail here, not write junk. */
function decodeBase64(text, context) {
  if (text.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(text)) {
    throw new Error(`${context}: invalid base64 (length ${text.length})`);
  }
  const bytes = Buffer.from(text, 'base64');
  if (bytes.length > 0 && bytes.toString('base64') !== text) {
    throw new Error(`${context}: non-canonical base64`);
  }
  return bytes;
}

function normalizeSha256(value, context) {
  if (typeof value !== 'string' || !/^[a-f0-9]{64}$/i.test(value)) {
    throw new Error(`${context}: invalid sha256 content address (${JSON.stringify(value)?.slice(0, 80)})`);
  }
  return value.toLowerCase();
}

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Validates the manifest line; throws with the line number. */
function parseManifest(record, lineNo, targetTables, databaseForManifest) {
  const at = `line ${lineNo}`;
  if (record.format !== BACKUP_FORMAT) {
    throw new Error(
      `${at}: not a ${BACKUP_FORMAT} export (format is ${JSON.stringify(record.format)}). ` +
        'A .tar.gz is a SQLite snapshot: run without --http and let the script restore the snapshot.',
    );
  }
  const version = Number(record.version);
  if (!Number.isInteger(version) || version !== BACKUP_VERSION) {
    throw new Error(
      `${at}: unsupported backup format version ${JSON.stringify(record.version)} ` +
        `(this script imports version ${BACKUP_VERSION})`,
    );
  }
  if (!Array.isArray(record.tables)) throw new Error(`${at}: manifest has no "tables" list`);
  const tables = [];
  const seen = new Set();
  for (const entry of record.tables) {
    if (!isPlainObject(entry)) throw new Error(`${at}: manifest table entry is not an object`);
    const name = entry.name;
    if (typeof name !== 'string' || name.length === 0) {
      throw new Error(`${at}: manifest table entry has no name`);
    }
    if (seen.has(name)) throw new Error(`${at}: table "${name}" is listed twice in the manifest`);
    seen.add(name);
    const rows = Number(entry.rows);
    if (!Number.isSafeInteger(rows) || rows < 0) {
      throw new Error(`${at}: table "${name}" has an invalid row count`);
    }
    if (targetTables.has(name) && tableInfo(databaseForManifest, name).length === 0) {
      throw new Error(`${at}: target table "${name}" has no columns (schema mismatch)`);
    }
    const content = entry.contentExportedAs;
    if (content !== null && content !== undefined && typeof content !== 'string') {
      throw new Error(`${at}: table "${name}" has an invalid contentExportedAs value`);
    }
    tables.push({name, rows, contentExportedAs: typeof content === 'string' ? content : null});
  }
  return {
    format: BACKUP_FORMAT,
    version,
    createdAt: typeof record.createdAt === 'string' ? record.createdAt : null,
    runtime: typeof record.runtime === 'string' ? record.runtime : null,
    store: isPlainObject(record.store) ? record.store : null,
    tables,
  };
}

function parseEnd(record, lineNo) {
  const at = `line ${lineNo}: "end" line`;
  const count = key => {
    const value = Number(record[key]);
    if (!Number.isSafeInteger(value) || value < 0) throw new Error(`${at}: invalid ${key} total`);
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
 * Creates the attachment catalog tables when the target does not have them yet.
 *
 * A fresh install creates these lazily on the first stored attachment
 * (`src/server/storage/catalog.ts`), i.e. after a restore in the HTTP path; the
 * CLI talks to SQLite directly, so it applies the same documented DDL first.
 * The statements are idempotent and match catalog.ts.
 */
function ensureAttachmentCatalog(database) {
  database.exec(`
    CREATE TABLE IF NOT EXISTS attachment_blobs (
      sha256 TEXT PRIMARY KEY,
      size INTEGER NOT NULL,
      mime_type TEXT NOT NULL,
      filename TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS attachment_chunks (
      sha256 TEXT NOT NULL,
      seq INTEGER NOT NULL,
      bytes BLOB NOT NULL,
      PRIMARY KEY (sha256, seq)
    );
    CREATE TABLE IF NOT EXISTS message_attachments (
      message_id TEXT NOT NULL,
      sha256 TEXT NOT NULL,
      part_index INTEGER NOT NULL,
      filename TEXT NOT NULL,
      mime_type TEXT NOT NULL,
      size INTEGER NOT NULL,
      content_id TEXT,
      disposition TEXT,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (message_id, part_index)
    );
    CREATE INDEX IF NOT EXISTS message_attachments_sha
      ON message_attachments(sha256);
  `);
}

/** Re-slices a payload into the 1 MiB chunk rows the sqlite store uses. */
function sqliteChunks(content) {
  const chunks = [];
  for (let offset = 0; offset < content.length; offset += ATTACHMENT_CHUNK_SIZE) {
    chunks.push(content.subarray(offset, Math.min(offset + ATTACHMENT_CHUNK_SIZE, content.length)));
  }
  return chunks;
}

/** INSERT OR IGNORE of one `attachment_blobs` catalog row (first writer wins). */
function insertBlobRow(database, sha256, size, mimeType, filename) {
  database
    .prepare(
      `INSERT OR IGNORE INTO attachment_blobs (sha256, size, mime_type, filename, created_at)
       VALUES (?, ?, ?, ?, ?)`,
    )
    .run(sha256, size, mimeType, filename, Date.now());
}

/** Writes one payload as sqlite chunk rows + catalog row (ATTACHMENTS_STORE=sqlite). */
function storeSqlitePayload(database, sha256, content, meta) {
  database.prepare('DELETE FROM attachment_chunks WHERE sha256 = ?').run(sha256);
  const insert = database.prepare('INSERT INTO attachment_chunks (sha256, seq, bytes) VALUES (?, ?, ?)');
  sqliteChunks(content).forEach((chunk, seq) => insert.run(sha256, seq, chunk));
  insertBlobRow(database, sha256, content.length, meta.mimeType, meta.filename);
}

/** Writes one payload to the sharded fs directory + catalog row (ATTACHMENTS_STORE=fs). */
function storeFsPayload(database, directory, sha256, content, meta) {
  const filePath = path.join(directory, sha256.slice(0, 2), sha256.slice(2, 4), sha256);
  mkdirSync(path.dirname(filePath), {recursive: true});
  if (!existsSync(filePath) || statSync(filePath).size !== content.length) {
    writeFileSync(filePath, content);
  }
  insertBlobRow(database, sha256, content.length, meta.mimeType, meta.filename);
}

/** Labels of referential-integrity checks for the target database. */
function referenceChecks(database, tables) {
  const checks = [];
  const has = table => tables.has(table);
  const columnsOf = table => new Set(tableInfo(database, table).map(column => column.name));
  if (!has('accounts')) return checks;
  for (const table of tables) {
    if (table === 'accounts') continue;
    if (!columnsOf(table).has('account_id')) continue;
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

function referenceViolations(database, checks) {
  const violations = new Map();
  for (const check of checks) {
    const row = database.prepare(check.sql).get();
    violations.set(check.label, Number(row?.n ?? 0));
  }
  return violations;
}

/** Builds an `INSERT OR IGNORE` statement for a table, validating the schema. */
function statementFor(database, cache, table, row, line) {
  const at = `line ${line}`;
  let state = cache.get(table);
  if (!state) {
    const columns = new Map(tableInfo(database, table).map(column => [column.name, column]));
    const required = new Set();
    for (const [name, info] of columns) {
      if (Number(info.notnull) === 1 && info.dflt_value === null && Number(info.pk) === 0) {
        required.add(name);
      }
    }
    state = {columns: null, statement: null, required, known: new Set(columns.keys())};
    cache.set(table, state);
  }
  const keys = Object.keys(row);
  for (const key of keys) {
    if (!state.known.has(key)) {
      throw new Error(
        `${at}: table "${table}" has no column "${key}" in this installation ` +
          '(the backup comes from a different or newer schema)',
      );
    }
  }
  for (const required of state.required) {
    if (!keys.includes(required)) {
      throw new Error(
        `${at}: row for table "${table}" is missing required column "${required}" ` +
          '(the backup comes from a different or older schema)',
      );
    }
  }
  if (state.columns === null) {
    state.columns = keys;
    const sql = `INSERT OR IGNORE INTO ${quoteIdentifier(table)} (${keys
      .map(quoteIdentifier)
      .join(', ')}) VALUES (${keys.map(() => '?').join(', ')})`;
    state.statement = database.prepare(sql);
  } else if (state.columns.length !== keys.length || state.columns.some(key => !(key in row))) {
    throw new Error(`${at}: row for table "${table}" has different columns than its first row`);
  }
  return state;
}

/** Prints the report shape shared by local and HTTP restores. */
function printReport(report) {
  const mode = `${report.mode}${report.dryRun ? ', dry run (nothing written)' : ''}`;
  log(`mode=${mode} runtime=${report.runtime ?? 'node'}`);
  if (report.manifest) {
    const m = report.manifest;
    const store = m.store?.kind ?? m.store ?? '?';
    const extra = m.format === BACKUP_FORMAT_VPS ? ` mode ${m.mode ?? '?'}` : ` runtime ${m.runtime ?? '?'}`;
    log(`manifest: ${m.format} v${m.version}, created ${m.createdAt ?? '?'}, store ${store}${extra}`);
  }
  const tables = Object.entries(report.tables ?? {}).sort(([a], [b]) => a.localeCompare(b));
  if (tables.length > 0) {
    log(`tables: ${tables.map(([name, rows]) => `${name}=${rows}`).join(', ')}`);
  }
  const skipped = Object.entries(report.skipped ?? {}).filter(([, rows]) => rows > 0);
  if (skipped.length > 0) {
    log(`skipped (already present): ${skipped.map(([name, rows]) => `${name}=${rows}`).join(', ')}`);
  }
  const deleted = Object.entries(report.deleted ?? {}).filter(([name, rows]) => rows > 0 || report.mode === 'replace');
  if (deleted.length > 0) {
    log(`deleted: ${deleted.map(([name, rows]) => `${name}=${rows}`).join(', ')}`);
  }
  const attachments = report.attachments ?? {stored: 0, verified: 0, missing: 0};
  log(
    `rows=${report.rows ?? 0} attachments: stored=${attachments.stored} verified=${attachments.verified} ` +
      `missing=${attachments.missing}`,
  );
  if (report.attachmentStore) log(`attachment store: ${report.attachmentStore}`);
  log(`bytes=${report.bytes ?? 0} checksum=${report.checksum ?? ''} duration=${report.durationMs ?? 0}ms`);
  for (const warning of report.warnings ?? []) log(`warning: ${warning}`);
  for (const error of report.errors ?? []) console.error(`restore: error: ${error}`);
}

/**
 * Imports an NDJSON backup into a local SQLite database.
 *
 * Mirrors the server engine (same validation, totals, sha256 checks, INSERT OR
 * IGNORE merge and wipe-then-insert replace) but writes attachment payloads in
 * the configured backend layout directly, so the script stays dependency-free
 * like backup.mjs. R2 payloads must go through --http (only the server has the
 * binding).
 */
async function importNdjson(args, filePath) {
  const dbPath = path.resolve(args.db);
  if (!existsSync(dbPath)) {
    fail(
      `target database not found: ${dbPath}. Start the app once against it to create the schema ` +
        '(base, auth and attachment tables), then re-run.',
    );
  }
  const database = new DatabaseSync(dbPath);
  const report = {
    ok: true,
    mode: args.mode,
    dryRun: args.dryRun,
    runtime: 'node',
    manifest: null,
    tables: {},
    skipped: {},
    deleted: {},
    rows: 0,
    attachments: {stored: 0, verified: 0, missing: 0},
    attachmentStore: args.store === 'fs' ? `fs:${path.resolve(args.attachmentsDir ?? './data/attachments')}` : 'sqlite (attachment_chunks)',
    bytes: 0,
    checksum: '',
    warnings: [],
    errors: [],
    durationMs: Date.now(),
  };
  const startedAt = Date.now();
  const hash = createHash('sha256');
  const declaredAttachments = new Set();
  const unknownTypes = new Set();
  const rowCounts = new Map();
  const tableStates = new Map();
  const pending = new Map();
  const attachmentsDir = path.resolve(args.attachmentsDir ?? './data/attachments');

  let lineNo = 0;
  let manifest = null;
  let end = null;
  let rowLines = 0;
  let attachmentLines = 0;
  let chunkLines = 0;
  let errorLines = 0;
  let transactionOpen = false;
  let targetTables = new Set();
  let checks = [];
  const beforeViolations = new Map();

  const rollback = () => {
    if (!transactionOpen) return;
    transactionOpen = false;
    try {
      database.exec('ROLLBACK');
    } catch {
      // Already gone.
    }
  };
  const commit = () => {
    if (!transactionOpen) return;
    transactionOpen = false;
    database.exec('COMMIT');
  };
  const ensureTransaction = () => {
    if (args.dryRun || transactionOpen) return;
    database.exec('BEGIN IMMEDIATE');
    transactionOpen = true;
  };
  const countRow = table => {
    rowCounts.set(table, (rowCounts.get(table) ?? 0) + 1);
    rowLines += 1;
  };

  const startAttachment = (record, line) => {
    const at = `line ${line}`;
    const sha256 = normalizeSha256(record.sha256, at);
    if (declaredAttachments.has(sha256) || pending.has(sha256)) {
      throw new Error(`${at}: attachment ${sha256} is declared twice`);
    }
    if (pending.size >= MAX_PENDING_ATTACHMENTS) {
      throw new Error(`${at}: more than ${MAX_PENDING_ATTACHMENTS} attachments are being reassembled at once`);
    }
    const declared = record.size === null || record.size === undefined ? null : Number(record.size);
    if (declared !== null && (!Number.isSafeInteger(declared) || declared < 0)) {
      throw new Error(`${at}: attachment ${sha256} has an invalid size`);
    }
    if (declared !== null && declared > MAX_ATTACHMENT_BYTES) {
      throw new Error(
        `${at}: attachment ${sha256} is ${declared} bytes, above the ${MAX_ATTACHMENT_BYTES} byte ` +
          'limit (RESTORE_MAX_ATTACHMENT_BYTES)',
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
      buffer: declared !== null && !args.dryRun ? Buffer.alloc(declared) : null,
      parts: declared === null ? [] : null,
      received: 0,
      nextSeq: 0,
      lineNo: line,
    });
  };

  const chunkOf = (record, line) => {
    const at = `line ${line}`;
    const sha256 = normalizeSha256(record.sha256, at);
    let current = pending.get(sha256);
    if (!current) {
      if (pending.size >= MAX_PENDING_ATTACHMENTS) {
        throw new Error(`${at}: too many attachments are being reassembled at once`);
      }
      report.warnings.push(`${at}: attachment_chunk for ${sha256} without a preceding attachment line`);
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
    if (!Number.isSafeInteger(seq) || seq < 0) throw new Error(`${at}: attachment ${sha256} has an invalid chunk seq`);
    if (seq !== current.nextSeq) {
      throw new Error(`${at}: attachment ${sha256} chunk seq ${seq} is out of order (expected ${current.nextSeq})`);
    }
    if (typeof record.data !== 'string') {
      throw new Error(`${at}: attachment ${sha256} chunk has no "data" string`);
    }
    const bytes = decodeBase64(record.data, `${at}: attachment ${sha256} chunk ${seq}`);
    if (current.size !== null && current.received + bytes.length > current.size) {
      throw new Error(`${at}: attachment ${sha256} has more bytes than its declared ${current.size} byte size`);
    }
    current.hash.update(bytes);
    if (current.buffer) bytes.copy(current.buffer, current.received);
    else if (current.parts && !args.dryRun) current.parts.push(bytes);
    current.received += bytes.length;
    current.nextSeq += 1;
    chunkLines += 1;
  };

  const finalizeAttachment = current => {
    const at = `line ${current.lineNo}: attachment ${current.sha256}`;
    if (current.size !== null && current.received !== current.size) {
      throw new Error(
        `${at}: reassembled ${current.received} bytes but the backup declared ${current.size} ` +
          '(truncated attachment section)',
      );
    }
    const digest = current.hash.digest('hex');
    if (digest !== current.sha256) {
      throw new Error(`${at}: sha256 mismatch: the chunk bytes hash to ${digest}; the backup is corrupt`);
    }
    report.attachments.verified += 1;
    if (args.dryRun || args.skipAttachments) return;
    const content = current.buffer ?? Buffer.concat(current.parts ?? [], current.received);
    const meta = {
      mimeType: current.mimeType ?? 'application/octet-stream',
      filename: current.filename ?? 'attachment-0',
    };
    const requiredTables =
      args.store === 'fs' ? ['attachment_blobs'] : ['attachment_blobs', 'attachment_chunks'];
    const missing = requiredTables.filter(table => !targetTables.has(table));
    if (missing.length > 0) {
      throw new Error(
        `cannot store attachment ${current.sha256}: this database has no ${missing.join(', ')} table(s). ` +
          'Start the app once against it to create the attachment schema, then re-run.',
      );
    }
    if (args.store === 'fs') {
      storeFsPayload(database, attachmentsDir, current.sha256, content, meta);
    } else {
      storeSqlitePayload(database, current.sha256, content, meta);
    }
    report.attachments.stored += 1;
  };

  const finalizePending = () => {
    if (pending.size === 0) return;
    const current = [...pending.values()];
    pending.clear();
    for (const attachment of current) finalizeAttachment(attachment);
  };

  const wipeTarget = () => {
    if (args.mode !== 'replace' || !manifest) return;
    const tables = manifest.tables
      .map(table => table.name)
      .filter(name => targetTables.has(name))
      .reverse();
    if (args.dryRun) {
      for (const table of tables) report.deleted[table] = countRows(database, table);
      return;
    }
    ensureTransaction();
    for (const table of tables) {
      const result = database.prepare(`DELETE FROM ${quoteIdentifier(table)}`).run();
      report.deleted[table] = Number(result?.changes ?? 0);
    }
  };

  const verifyTotals = () => {
    if (!manifest || !end) return;
    const failMismatch = message => {
      throw new Error(message);
    };
    if (end.tables !== manifest.tables.length) {
      failMismatch(`"end" line says ${end.tables} tables, the manifest lists ${manifest.tables.length}`);
    }
    if (end.rows !== rowLines) {
      failMismatch(`"end" line says ${end.rows} rows, the backup contains ${rowLines} (truncated or corrupt file)`);
    }
    if (end.attachments !== attachmentLines) {
      failMismatch(`"end" line says ${end.attachments} attachments, the backup contains ${attachmentLines}`);
    }
    if (end.attachmentChunks !== chunkLines) {
      failMismatch(
        `"end" line says ${end.attachmentChunks} attachment chunks, the backup contains ${chunkLines}`,
      );
    }
    if (end.missingAttachments !== errorLines) {
      failMismatch(
        `"end" line says ${end.missingAttachments} missing attachments, the backup has ${errorLines} ` +
          'attachment_error line(s)',
      );
    }
    for (const table of manifest.tables) {
      if (table.contentExportedAs !== null) continue;
      const parsed = rowCounts.get(table.name) ?? 0;
      if (parsed !== table.rows) {
        failMismatch(
          `table "${table.name}": manifest says ${table.rows} rows, the backup contains ${parsed} ` +
            '(truncated or corrupt file)',
        );
      }
    }
  };

  const verifyReferences = () => {
    if (checks.length === 0) return;
    const after = referenceViolations(database, checks);
    const errors = [];
    for (const check of checks) {
      const now = after.get(check.label) ?? 0;
      const before = beforeViolations.get(check.label) ?? 0;
      const introduced = args.mode === 'replace' ? now : now - before;
      if (introduced > 0) {
        if (check.severity === 'error') errors.push(`${check.label}: ${introduced} row(s)`);
        else report.warnings.push(`${check.label}: ${introduced} row(s) point at records not in the backup`);
      }
    }
    if (errors.length > 0) {
      throw new Error(
        `restore would leave rows pointing at missing records: ${errors.join('; ')}. ` +
          'This usually means merge skipped identity rows that already exist in the target with a ' +
          'different id or email (for example the seeded account of a fresh install). Use ' +
          '--mode replace --yes for a full restore into a fresh installation.',
      );
    }
  };

  try {
    database.exec('PRAGMA busy_timeout = 5000');
    if (!args.dryRun) ensureAttachmentCatalog(database);
    targetTables = new Set(listTables(database));
    for (const required of ['accounts', 'messages', 'mailboxes']) {
      if (!targetTables.has(required)) {
        throw new Error(
          `target database ${dbPath} has no application schema (missing table "${required}"). ` +
            'Start the app once against this database to create it, then re-run the restore.',
        );
      }
    }
    checks = referenceChecks(database, targetTables);
    for (const [label, count] of referenceViolations(database, checks)) beforeViolations.set(label, count);

    for await (const rawLine of readLines(filePath)) {
      lineNo += 1;
      const line = rawLine.trim();
      if (line.length === 0) continue;
      if (Buffer.byteLength(line) > MAX_LINE_BYTES) {
        throw new Error(`line ${lineNo} is longer than ${MAX_LINE_BYTES} bytes; the file is corrupt or not NDJSON`);
      }
      report.bytes += Buffer.byteLength(line) + 1;
      hash.update(line);
      hash.update('\n');
      let record;
      try {
        record = JSON.parse(line);
      } catch (error) {
        throw new Error(`line ${lineNo}: invalid JSON (${error.message})`);
      }
      if (!isPlainObject(record)) throw new Error(`line ${lineNo}: every backup line must be a JSON object`);
      if (manifest === null) {
        if (record.type !== 'manifest') {
          throw new Error(`line ${lineNo}: a backup must start with a "manifest" line`);
        }
        manifest = parseManifest(record, lineNo, targetTables, database);
        report.manifest = manifest;
        for (const table of manifest.tables) {
          if (!targetTables.has(table.name)) {
            report.warnings.push(
              `table "${table.name}" has no schema in this installation; its rows will be skipped. ` +
                'Start the app once against this database and re-run to restore them.',
            );
          }
        }
        wipeTarget();
        continue;
      }
      if (end !== null) {
        throw new Error(`${lineNo}: unexpected content after the "end" line (file has trailing data)`);
      }
      if (record.type === 'manifest') throw new Error(`line ${lineNo}: duplicate manifest line`);
      if (record.type === 'row') {
        const table = record.table;
        if (typeof table !== 'string' || table.length === 0) throw new Error(`line ${lineNo}: row has no table name`);
        const spec = manifest.tables.find(entry => entry.name === table);
        if (!spec) throw new Error(`line ${lineNo}: row for table "${table}" the manifest does not declare`);
        if (spec.contentExportedAs !== null) {
          throw new Error(`line ${lineNo}: table "${table}" is exported as chunk lines, not row lines`);
        }
        countRow(table);
        if (!targetTables.has(table)) continue;
        if (!isPlainObject(record.row)) throw new Error(`line ${lineNo}: row for table "${table}" has no row object`);
        const state = statementFor(database, tableStates, table, record.row, lineNo);
        const values = state.columns.map(column =>
          decodeValue(record.row[column], `line ${lineNo}: row for "${table}"`),
        );
        if (args.dryRun) continue;
        ensureTransaction();
        const result = state.statement.run(...values);
        if (Number(result?.changes ?? 0) <= 0) {
          report.skipped[table] = (report.skipped[table] ?? 0) + 1;
        }
        continue;
      }
      if (record.type === 'attachment') {
        finalizePending();
        startAttachment(record, lineNo);
        continue;
      }
      if (record.type === 'attachment_chunk') {
        chunkOf(record, lineNo);
        continue;
      }
      if (record.type === 'attachment_error') {
        const at = `line ${lineNo}`;
        const sha256 = normalizeSha256(record.sha256, at);
        if (!declaredAttachments.has(sha256) && !pending.has(sha256)) {
          throw new Error(`${at}: attachment_error for ${sha256} without a preceding attachment line`);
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
        report.warnings.push(`${at}: payload ${sha256} is missing from the backup (${detail})`);
        continue;
      }
      if (record.type === 'end') {
        end = parseEnd(record, lineNo);
        finalizePending();
        verifyTotals();
        continue;
      }
      const type = String(record.type);
      if (!unknownTypes.has(type)) {
        unknownTypes.add(type);
        report.warnings.push(`line ${lineNo}: ignoring unknown record type "${type}" (forward compatibility)`);
      }
    }
    if (manifest === null) throw new Error('the backup is empty: it has no manifest line');
    if (end === null) {
      throw new Error(
        'the backup has no "end" line: it is truncated (an interrupted download or export). Nothing was restored.',
      );
    }
    if (pending.size > 0) finalizePending();
    verifyTotals();
    verifyReferences();
    commit();
  } catch (error) {
    rollback();
    database.close();
    report.ok = false;
    report.durationMs = Date.now() - startedAt;
    report.errors.push(error instanceof Error ? error.message : String(error));
    printReport(report);
    fail('restore failed; nothing was written' + (args.mode === 'replace' ? ' (rollback)' : ''));
  }

  database.close();
  report.tables = {};
  for (const table of manifest.tables) {
    if (table.contentExportedAs !== null) continue;
    report.tables[table.name] = rowCounts.get(table.name) ?? 0;
  }
  report.rows = rowLines;
  report.checksum = hash.digest('hex');
  report.durationMs = Date.now() - startedAt;
  if (args.skipAttachments && report.attachments.verified > 0) {
    report.warnings.push('attachment payloads were verified but not stored (--skip-attachments)');
  }
  if (args.mode === 'replace' && !args.dryRun) {
    report.warnings.push(
      'restore replaced the database content: restart the app so module-level defaults follow the restored rows',
    );
  }
  return report;
}

/** POSTs the NDJSON file to /api/admin/restore and prints the server report. */
async function restoreOverHttp(args, filePath) {
  const base = args.http.replace(/\/+$/, '');
  const query = `?mode=${encodeURIComponent(args.mode)}&dryRun=${args.dryRun ? 1 : 0}`;
  const url = `${base}/api/admin/restore${query}`;
  const layers = isGzipFile(filePath) ? await gzipLayers(filePath) : 0;
  const gzipped = layers > 0 && !args.identity;
  const size = statSync(filePath).size;
  const headers = {
    'content-type': 'application/x-ndjson',
    accept: 'application/json',
    'user-agent': 'dino-mail-restore-script/1',
  };
  if (layers <= 1) headers['content-length'] = String(size);
  if (gzipped) headers['content-encoding'] = 'gzip';
  if (args.cookie) headers.cookie = args.cookie;
  const layerNote = layers > 1 ? `, ${layers} gzip layers unwrapped to 1` : gzipped ? ', gzip' : '';
  log(`POST ${url} (${size} bytes${layerNote})`);
  return new Promise((resolve, reject) => {
    const client = url.startsWith('https:') ? https : http;
    const request = client.request(url, {method: 'POST', headers}, response => {
      let body = '';
      response.setEncoding('utf8');
      response.on('data', chunk => {
        if (body.length < 4 * 1024 * 1024) body += chunk;
      });
      response.on('end', () => {
        let report = null;
        try {
          report = JSON.parse(body);
        } catch {
          reject(new Error(`HTTP ${response.statusCode}: response was not JSON: ${body.slice(0, 500)}`));
          return;
        }
        printReport(report);
        if (response.statusCode !== 200 || report.ok !== true) {
          const hint =
            response.statusCode === 401
              ? ' (sign in as the owner and pass --cookie "morrow_session=…")'
              : response.statusCode === 403
                ? ' (the session role needs backup.manage; owner only)'
                : '';
          reject(new Error(`restore rejected with HTTP ${response.statusCode}${hint}`));
          return;
        }
        resolve(report);
      });
    });
    request.on('error', reject);
    request.setTimeout(300_000, () => request.destroy(new Error('request timed out')));
    // Stream the file, stripping all but the last gzip layer so the endpoint
    // always receives exactly one Content-Encoding: gzip layer.
    let upload = createReadStream(filePath);
    for (let index = 0; index < layers - 1; index += 1) upload = upload.pipe(createGunzip());
    upload.pipe(request);
    upload.on('error', reject);
  });
}

/** Renders counts as `messages=4, mailboxes=3` for logs. */
function countsText(counts) {
  return Object.entries(counts)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([name, value]) => `${name}=${value}`)
    .join(', ');
}

/** Stages a .tar.gz and returns the staging directory (removed by the caller). */
function extractArchive(filePath) {
  const stage = mkdtempSync(path.join(tmpdir(), 'dino-mail-restore-'));
  run('tar', ['-xzf', filePath, '-C', stage]);
  return stage;
}

function findFile(directory, predicate) {
  for (const entry of readdirSync(directory, {withFileTypes: true})) {
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      const found = findFile(full, predicate);
      if (found) return found;
    } else if (entry.isFile() && predicate(full)) {
      return full;
    }
  }
  return null;
}

/** integrity_check + table counts of one SQLite file. */
function sqliteSnapshotInfo(databasePath) {
  const database = new DatabaseSync(databasePath);
  try {
    let integrity = 'unavailable';
    try {
      const row = database.prepare('PRAGMA integrity_check').get();
      integrity = row ? String(Object.values(row)[0]) : 'unknown';
    } catch {
      integrity = 'unavailable';
    }
    const tables = listTables(database);
    const counts = {};
    for (const table of tables) counts[table] = countRows(database, table);
    return {tables, counts, integrity};
  } finally {
    database.close();
  }
}

/**
 * Restores a VPS `.tar.gz` snapshot from an already-extracted staging directory:
 * verifies the staged copy against manifest.json, then swaps mail.db in (and the
 * fs attachments/ directory). A snapshot always replaces the database; there is
 * no merge for files (use the .ndjson export for that).
 */
function restoreSnapshot(args, stage, archivePath) {
  if (!args.dryRun && !args.yes) fail('refusing to replace the database without --yes');
  const stagedDb = path.join(stage, 'mail.db');
  if (!existsSync(stagedDb)) {
    fail(`archive ${archivePath} has no mail.db and no .ndjson file; is it a backup.mjs archive?`);
  }
  let manifest = null;
  const manifestPath = path.join(stage, 'manifest.json');
  if (existsSync(manifestPath)) {
    try {
      manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
    } catch (error) {
      fail(`archive manifest.json is not valid JSON: ${error.message}`);
    }
    if (manifest.format !== BACKUP_FORMAT_VPS) {
      fail(`archive manifest format is ${JSON.stringify(manifest.format)}, expected ${BACKUP_FORMAT_VPS}`);
    }
    if (Number(manifest.version) !== BACKUP_VERSION) {
      fail(`archive manifest version ${JSON.stringify(manifest.version)} is not supported (${BACKUP_VERSION})`);
    }
  } else {
    log('warning: archive has no manifest.json; verifying the SQLite file only');
  }

  log(`verifying extracted snapshot ${stagedDb}`);
  const info = sqliteSnapshotInfo(stagedDb);
  if (info.integrity !== 'ok') fail(`snapshot failed PRAGMA integrity_check: ${info.integrity}`);
  if (manifest?.database?.counts) {
    for (const [table, expected] of Object.entries(manifest.database.counts)) {
      const actual = info.counts[table];
      if (actual === undefined) fail(`snapshot is missing table "${table}" listed in manifest.json`);
      if (actual !== Number(expected)) {
        fail(`snapshot table "${table}" has ${actual} rows, manifest.json says ${expected}`);
      }
    }
  }
  log(`snapshot ok: ${info.tables.length} tables (${countsText(info.counts)})`);

  const targetDb = path.resolve(args.db);
  const attachmentsSource = path.join(stage, 'attachments');
  const fsAttachments =
    manifest?.store === 'fs' && existsSync(attachmentsSource)
      ? path.resolve(args.attachmentsDir ?? process.env.ATTACHMENTS_DIR ?? './data/attachments')
      : null;

  if (args.dryRun) {
    log(`dry run: would replace ${targetDb} with the snapshot (${statSync(stagedDb).size} bytes)`);
    if (fsAttachments) log(`dry run: would extract attachments/ to ${fsAttachments}`);
    log('dry run OK: archive is valid; nothing was written');
    return {ok: true, dryRun: true, snapshot: true, tables: info.counts};
  }

  log('warning: stop the app before restoring a snapshot; it must not hold the database');
  mkdirSync(path.dirname(targetDb), {recursive: true});
  const temporary = `${targetDb}.restore-${process.pid}.tmp`;
  copyFileSync(stagedDb, temporary);
  rmSync(`${targetDb}-wal`, {force: true});
  rmSync(`${targetDb}-shm`, {force: true});
  renameSync(temporary, targetDb);
  log(`wrote ${targetDb} (${statSync(targetDb).size} bytes)`);

  let attachmentFiles = 0;
  let attachmentBytes = 0;
  if (fsAttachments) {
    const copyDirectory = (from, to) => {
      mkdirSync(to, {recursive: true});
      for (const entry of readdirSync(from, {withFileTypes: true})) {
        const sourcePath = path.join(from, entry.name);
        const targetPath = path.join(to, entry.name);
        if (entry.isDirectory()) copyDirectory(sourcePath, targetPath);
        else if (entry.isFile()) {
          copyFileSync(sourcePath, targetPath);
          attachmentFiles += 1;
          attachmentBytes += statSync(targetPath).size;
        }
      }
    };
    copyDirectory(attachmentsSource, fsAttachments);
    log(`restored ${attachmentFiles} attachment file(s), ${attachmentBytes} bytes into ${fsAttachments}`);
  } else if (manifest?.store === 'fs') {
    log(`warning: manifest says ATTACHMENTS_STORE=fs but ${archivePath} has no attachments/ directory`);
  }

  const restored = sqliteSnapshotInfo(targetDb);
  if (restored.integrity !== 'ok') fail(`restored database failed PRAGMA integrity_check: ${restored.integrity}`);
  const report = {
    ok: true,
    mode: 'replace',
    dryRun: false,
    runtime: 'node',
    manifest,
    tables: restored.counts,
    skipped: {},
    deleted: {},
    rows: Object.values(restored.counts).reduce((total, value) => total + value, 0),
    attachments: {stored: 0, verified: attachmentFiles, missing: 0},
    bytes: statSync(targetDb).size,
    checksum: '',
    warnings: ['restart the app after a snapshot restore so it reopens the new database file'],
    errors: [],
    durationMs: 0,
  };
  printReport(report);
  log(`snapshot restore complete: ${countsText(restored.counts)}`);
  return report;
}

/**
 * One archive may hold either a VPS snapshot (mail.db + manifest.json +
 * attachments/) or an NDJSON export. Extract once, then dispatch.
 */
async function restoreArchive(args, filePath) {
  const stage = extractArchive(filePath);
  try {
    const stagedNdjson = findFile(stage, name => /\.ndjson(\.gz)?$/.test(name));
    if (stagedNdjson) {
      log(`archive contains an NDJSON backup: using ${path.basename(stagedNdjson)}`);
      if (args.mode === 'replace' && !args.dryRun && !args.yes) {
        fail('refusing --mode replace without --yes (it deletes the backup tables first)');
      }
      if (args.http) {
        await restoreOverHttp(args, stagedNdjson);
        return;
      }
      const report = await importNdjson(args, stagedNdjson);
      printReport(report);
      log(report.dryRun ? 'dry run OK: nothing was written' : 'restore OK');
      return;
    }
    if (args.http) {
      fail('a VPS .tar.gz snapshot holds mail.db, not NDJSON; restore it locally (drop --http)');
    }
    if (args.mode !== 'replace') log('a .tar.gz is a full snapshot: switching to replace');
    args.mode = 'replace';
    restoreSnapshot(args, stage, filePath);
  } finally {
    rmSync(stage, {recursive: true, force: true});
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const filePath = path.resolve(args.file);
  const kind = classifyInput(filePath);

  if (kind === 'tar') {
    await restoreArchive(args, filePath);
    return;
  }

  if (args.mode === 'replace' && !args.dryRun && !args.yes) {
    fail('refusing --mode replace without --yes (it deletes the backup tables first)');
  }

  if (args.http) {
    await restoreOverHttp(args, filePath);
    return;
  }

  const report = await importNdjson(args, filePath);
  printReport(report);
  log(report.dryRun ? 'dry run OK: nothing was written' : 'restore OK');
}

try {
  await main();
} catch (error) {
  fail(error instanceof Error ? error.message : String(error));
}
