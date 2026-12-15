/**
 * Full-install export as NDJSON (optionally gzipped).
 *
 * One line per record, so a backup can be streamed, `jq`-inspected and imported
 * line by line without loading the whole database into memory. The format:
 *
 *   {"type":"manifest",...}                     first line: format, version,
 *                                                created-at, store, tables+counts
 *   {"type":"row","table":"messages","row":{…}} one line per table row
 *   {"type":"attachment","sha256":…,…}          one line per stored payload
 *   {"type":"attachment_chunk","sha256","seq","data":"<base64>"}
 *                                               1 MiB chunks of that payload
 *   {"type":"attachment_error","sha256",…}      payload unreadable from backend
 *   {"type":"end","rows":…,"attachments":…}     last line: totals
 *
 * BLOB column values (e.g. `messages.raw` is TEXT, but other tables may have
 * BLOBs) are encoded as `{"$blob":"<base64>"}`; very large integers as
 * `{"$bigint":"…"}`. `attachment_chunks` rows are NOT emitted as table rows:
 * their content is the `attachment_chunk` line stream above, so the export is
 * backend-neutral (fs/R2 installs produce the same attachment section).
 *
 * Consistency: this is a live export. On Node/VPS use `scripts/backup.mjs`
 * instead, which snapshots the SQLite file with `VACUUM INTO` first. The HTTP
 * endpoint is the Worker/remote equivalent and is best-effort under concurrent
 * writes (documented in docs/storage.md).
 */

import {db} from '../mail/db.js';
import {runtimeName, type AppEnv} from '../env.js';
import {getAttachmentStore, type AttachmentStore} from './attachments.js';
import {listBlobMetadata} from './catalog.js';
import {ATTACHMENT_CHUNK_SIZE, toBase64, toBytes} from './content.js';

/**
 * Identifies the file format to importers. Kept as `morrow-backup` across the
 * Dino-Mail rename so backups written before the rename still restore.
 */
export const BACKUP_FORMAT = 'morrow-backup';

/** Bump when a line shape changes incompatibly. */
export const BACKUP_VERSION = 1;

/** Rows fetched per query while streaming one table (bounds memory). */
const ROW_BATCH = 200;

/** Tables whose content is exported as `attachment_chunk` lines instead of rows. */
const CONTENT_TABLES = new Set(['attachment_chunks']);

interface TableNameRow {
  name: string;
}

interface CountRow {
  n: number;
}

/** Every user table in the store (sqlite internal tables are skipped). */
export function backupTableNames(): string[] {
  const rows = db
    .prepare(
      `SELECT name FROM sqlite_master
        WHERE type = 'table' AND name NOT LIKE 'sqlite_%'
        ORDER BY name`,
    )
    .all() as unknown as TableNameRow[];
  return rows.map(row => row.name);
}

function tableExists(name: string): boolean {
  return backupTableNames().includes(name);
}

/** Safe SQL identifier quoting for a table name read from sqlite_master. */
function quoteIdentifier(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

function countRows(table: string): number {
  const row = db.prepare(`SELECT COUNT(*) AS n FROM ${quoteIdentifier(table)}`).get() as unknown as
    | CountRow
    | undefined;
  return Number(row?.n ?? 0);
}

/** JSON-safe encoding of one SQLite/DO SQL value. */
export function encodeBackupValue(value: unknown): unknown {
  if (value === null || typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    return value;
  }
  if (typeof value === 'bigint') return {$bigint: value.toString()};
  const bytes = toBytes(value);
  if (bytes) return {$blob: toBase64(bytes)};
  return String(value);
}

function encodeBackupRow(row: Record<string, unknown>): Record<string, unknown> {
  const encoded: Record<string, unknown> = {};
  for (const [column, value] of Object.entries(row)) encoded[column] = encodeBackupValue(value);
  return encoded;
}

/** Batched row reader: keeps the exported stream bounded in memory. */
async function* tableRows(table: string): AsyncGenerator<Record<string, unknown>> {
  const sql = `SELECT * FROM ${quoteIdentifier(table)} LIMIT ? OFFSET ?`;
  for (let offset = 0; ; offset += ROW_BATCH) {
    const rows = db.prepare(sql).all(ROW_BATCH, offset) as unknown as Array<Record<string, unknown>>;
    if (rows.length === 0) return;
    yield* rows;
    if (rows.length < ROW_BATCH) return;
    // Let the HTTP stream flush between batches instead of monopolising the
    // event loop for a multi-hundred-MB table.
    await Promise.resolve();
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function line(record: Record<string, unknown>): string {
  return `${JSON.stringify(record)}\n`;
}

/**
 * Re-slices a payload stream into exactly `ATTACHMENT_CHUNK_SIZE` chunks.
 *
 * Sqlite already yields 1 MiB chunk rows, but `fs` streams 64 KiB file reads and
 * an R2 body can chunk differently. Normalising here makes the exported
 * `attachment_chunk` lines backend-independent (every chunk full 1 MiB except
 * the last), which is what the documented format promises.
 */
async function* rechunk(source: AsyncGenerator<Uint8Array>): AsyncGenerator<Uint8Array> {
  let pending: Uint8Array | null = null;
  for await (const chunk of source) {
    let part = chunk;
    if (pending) {
      const merged = new Uint8Array(pending.byteLength + part.byteLength);
      merged.set(pending, 0);
      merged.set(part, pending.byteLength);
      part = merged;
      pending = null;
    }
    let offset = 0;
    while (part.byteLength - offset >= ATTACHMENT_CHUNK_SIZE) {
      yield part.subarray(offset, offset + ATTACHMENT_CHUNK_SIZE);
      offset += ATTACHMENT_CHUNK_SIZE;
    }
    if (offset < part.byteLength) pending = part.slice(offset);
  }
  if (pending) yield pending;
}

/** Stats the end line reports; also asserted by the backup script's verifier. */
export interface BackupStats {
  tables: number;
  rows: number;
  attachments: number;
  attachmentChunks: number;
  missingAttachments: number;
}

/**
 * Streams the whole installation as NDJSON lines.
 *
 * The attachment backend is resolved lazily: if it is misconfigured the database
 * rows are still exported (the manifest records the store error), so a broken
 * R2 binding cannot make a backup impossible.
 */
export async function* backupLines(env?: unknown): AsyncGenerator<string> {
  const createdAt = new Date().toISOString();
  const tables = backupTableNames();
  const stats: BackupStats = {
    tables: tables.length,
    rows: 0,
    attachments: 0,
    attachmentChunks: 0,
    missingAttachments: 0,
  };

  let store: AttachmentStore | null = null;
  let storeError: string | null = null;
  try {
    store = getAttachmentStore(env);
  } catch (error) {
    storeError = errorMessage(error);
  }

  yield line({
    type: 'manifest',
    format: BACKUP_FORMAT,
    version: BACKUP_VERSION,
    createdAt,
    // `runtimeName` uses the ASSETS marker (present in the Worker/DO env) so the
    // manifest reports where the export ran, even inside a Durable Object where
    // process.versions may also exist.
    runtime: runtimeName(env as AppEnv | undefined),
    store: {
      kind: store?.kind ?? null,
      location: store?.describe() ?? null,
      error: storeError,
    },
    tables: tables.map(name => ({
      name,
      rows: countRows(name),
      contentExportedAs: CONTENT_TABLES.has(name) ? 'attachment_chunk' : null,
    })),
  });

  for (const table of tables) {
    if (CONTENT_TABLES.has(table)) continue;
    for await (const row of tableRows(table)) {
      yield line({type: 'row', table, row: encodeBackupRow(row)});
      stats.rows += 1;
    }
  }

  // Content-addressed payloads: registry rows are already exported above; the
  // bytes come from whichever backend is configured.
  if (store && tableExists('attachment_blobs')) {
    for (const meta of listBlobMetadata()) {
      stats.attachments += 1;
      yield line({
        type: 'attachment',
        sha256: meta.sha256,
        size: meta.size,
        mimeType: meta.mimeType,
        filename: meta.filename,
        chunkSize: ATTACHMENT_CHUNK_SIZE,
      });

      let seq = 0;
      let failed = false;
      try {
        const chunks = store.chunks
          ? store.chunks(meta.sha256)
          : (async function* single() {
              const bytes = await store.get(meta.sha256);
              if (bytes) yield bytes;
            })();
        for await (const chunk of rechunk(chunks)) {
          yield line({
            type: 'attachment_chunk',
            sha256: meta.sha256,
            seq,
            data: toBase64(chunk),
          });
          seq += 1;
          stats.attachmentChunks += 1;
        }
      } catch (error) {
        failed = true;
        stats.missingAttachments += 1;
        yield line({type: 'attachment_error', sha256: meta.sha256, error: errorMessage(error)});
      }
      if (!failed && seq === 0 && meta.size > 0) {
        stats.missingAttachments += 1;
        yield line({
          type: 'attachment_error',
          sha256: meta.sha256,
          error: 'payload missing from the configured attachment backend',
        });
      }
    }
  }

  yield line({
    type: 'end',
    tables: stats.tables,
    rows: stats.rows,
    attachments: stats.attachments,
    attachmentChunks: stats.attachmentChunks,
    missingAttachments: stats.missingAttachments,
  });
}
