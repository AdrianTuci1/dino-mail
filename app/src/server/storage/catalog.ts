/**
 * Relational half of the attachment store: the content-addressed catalog and
 * the message → blob links.
 *
 * This is the seam a Postgres phase replaces (see docs/storage.md):
 *
 *   attachment_blobs     one row per distinct payload (sha256, size, type,name)
 *   attachment_chunks    payload bytes for ATTACHMENTS_STORE=sqlite only
 *   message_attachments  which parts of which stored message use a payload
 *
 * The catalog is SQLite-backed on both runtimes: on Node through `node:sqlite`
 * and in the Workers Durable Object through the `node:sqlite` alias in
 * `wrangler.jsonc`, so the same code runs unchanged. It is deliberately kept
 * apart from the byte backends (`sqlite-store.ts`, `fs-store.ts`,
 * `r2-store.ts`): a backend only moves bytes, the catalog knows what exists and
 * what it belongs to. The Postgres roadmap keeps this shape but swaps the
 * synchronous statements for an async adapter.
 */

import {db} from '../mail/db.js';
import {toBytes} from './content.js';

/** One content-addressed payload in the catalog. */
export interface BlobMetadata {
  sha256: string;
  size: number;
  mimeType: string;
  filename: string;
  createdAt: number;
}

/** One attachment part of one stored message (0-based index per message). */
export interface MessageAttachmentRow {
  messageId: string;
  sha256: string;
  partIndex: number;
  filename: string;
  mimeType: string;
  size: number;
  contentId: string | null;
  disposition: string | null;
  createdAt: number;
}

interface BlobRow {
  sha256: string;
  size: number;
  mime_type: string;
  filename: string;
  created_at: number;
}

interface LinkRow {
  message_id: string;
  sha256: string;
  part_index: number;
  filename: string;
  mime_type: string;
  size: number;
  content_id: string | null;
  disposition: string | null;
  created_at: number;
}

let schemaReady = false;

/**
 * Creates the attachment tables on first use.
 *
 * Lazy instead of at import time so a deployment that has never received an
 * attachment has no extra DDL in its startup path, and so importing the storage
 * modules (e.g. from the backup route) never opens a write transaction before
 * the store is actually needed.
 */
export function ensureAttachmentSchema(): void {
  if (schemaReady) return;
  db.exec(`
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
  schemaReady = true;
}

function toBlobMetadata(row: BlobRow): BlobMetadata {
  return {
    sha256: row.sha256,
    size: Number(row.size),
    mimeType: row.mime_type,
    filename: row.filename,
    createdAt: Number(row.created_at),
  };
}

function toLinkRow(row: LinkRow): MessageAttachmentRow {
  return {
    messageId: row.message_id,
    sha256: row.sha256,
    partIndex: Number(row.part_index),
    filename: row.filename,
    mimeType: row.mime_type,
    size: Number(row.size),
    contentId: row.content_id,
    disposition: row.disposition,
    createdAt: Number(row.created_at),
  };
}

/** Catalog row for one content address, or null when the payload is unknown. */
export function getBlobMetadata(sha256: string): BlobMetadata | null {
  ensureAttachmentSchema();
  const row = db
    .prepare('SELECT sha256, size, mime_type, filename, created_at FROM attachment_blobs WHERE sha256 = ?')
    .get(sha256) as unknown as BlobRow | undefined;
  return row ? toBlobMetadata(row) : null;
}

/**
 * Registers a payload. Idempotent: the first writer wins, so dedupe keeps the
 * filename/MIME of the first message that introduced the bytes. Per-message
 * names live in `message_attachments`.
 */
export function putBlobMetadata(meta: BlobMetadata): void {
  ensureAttachmentSchema();
  db.prepare(
    `INSERT INTO attachment_blobs (sha256, size, mime_type, filename, created_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(sha256) DO NOTHING`,
  ).run(meta.sha256, meta.size, meta.mimeType, meta.filename, meta.createdAt);
}

/** Every payload in the catalog (used by the backup exporter). */
export function listBlobMetadata(): BlobMetadata[] {
  ensureAttachmentSchema();
  const rows = db
    .prepare('SELECT sha256, size, mime_type, filename, created_at FROM attachment_blobs ORDER BY sha256')
    .all() as unknown as BlobRow[];
  return rows.map(toBlobMetadata);
}

/** Removes one catalog row (the backend bytes are deleted by the adapter). */
export function deleteBlobMetadata(sha256: string): void {
  ensureAttachmentSchema();
  db.prepare('DELETE FROM attachment_blobs WHERE sha256 = ?').run(sha256);
}

/** One linked attachment part of one stored message. */
export function getMessageAttachment(messageId: string, partIndex: number): MessageAttachmentRow | null {
  ensureAttachmentSchema();
  const row = db
    .prepare(
      `SELECT message_id, sha256, part_index, filename, mime_type, size, content_id, disposition, created_at
         FROM message_attachments
        WHERE message_id = ? AND part_index = ?`,
    )
    .get(messageId, partIndex) as unknown as LinkRow | undefined;
  return row ? toLinkRow(row) : null;
}

/** Every linked attachment of one stored message, ordered by part index. */
export function listMessageAttachments(messageId: string): MessageAttachmentRow[] {
  ensureAttachmentSchema();
  const rows = db
    .prepare(
      `SELECT message_id, sha256, part_index, filename, mime_type, size, content_id, disposition, created_at
         FROM message_attachments
        WHERE message_id = ?
        ORDER BY part_index ASC`,
    )
    .all(messageId) as unknown as LinkRow[];
  return rows.map(toLinkRow);
}

/** Links one part to a message; idempotent for a (message, part index) pair. */
export function putMessageAttachment(row: MessageAttachmentRow): void {
  ensureAttachmentSchema();
  db.prepare(
    `INSERT INTO message_attachments (
       message_id, sha256, part_index, filename, mime_type, size, content_id, disposition, created_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(message_id, part_index) DO UPDATE SET
       sha256 = excluded.sha256,
       filename = excluded.filename,
       mime_type = excluded.mime_type,
       size = excluded.size,
       content_id = excluded.content_id,
       disposition = excluded.disposition`,
  ).run(
    row.messageId,
    row.sha256,
    row.partIndex,
    row.filename,
    row.mimeType,
    row.size,
    row.contentId,
    row.disposition,
    row.createdAt,
  );
}

/** How many chunk rows back one content address (sqlite backend bookkeeping). */
export function countChunkRows(sha256: string): number {
  ensureAttachmentSchema();
  const row = db
    .prepare('SELECT COUNT(*) AS n FROM attachment_chunks WHERE sha256 = ?')
    .get(sha256) as unknown as {n: number} | undefined;
  return Number(row?.n ?? 0);
}

/** Replaces all chunk rows of one content address (writers go chunk → catalog). */
export function replaceChunkRows(sha256: string, chunks: readonly Uint8Array[]): void {
  ensureAttachmentSchema();
  db.prepare('DELETE FROM attachment_chunks WHERE sha256 = ?').run(sha256);
  const insert = db.prepare(
    'INSERT INTO attachment_chunks (sha256, seq, bytes) VALUES (?, ?, ?)',
  );
  chunks.forEach((bytes, seq) => insert.run(sha256, seq, bytes));
}

/** One chunk row's bytes, or null when the address has no such sequence. */
export function readChunkRow(sha256: string, seq: number): Uint8Array | null {
  ensureAttachmentSchema();
  const row = db
    .prepare('SELECT bytes FROM attachment_chunks WHERE sha256 = ? AND seq = ?')
    .get(sha256, seq) as unknown as {bytes: unknown} | undefined;
  return row ? toBytes(row.bytes) : null;
}

/** Drops the payload rows of one content address (sqlite backend content). */
export function deleteChunkRows(sha256: string): void {
  ensureAttachmentSchema();
  db.prepare('DELETE FROM attachment_chunks WHERE sha256 = ?').run(sha256);
}
