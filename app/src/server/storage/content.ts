/**
 * Content-addressed attachment payloads: hashing, metadata normalization and
 * the byte conversions both runtimes need.
 *
 * Kept free of any database or filesystem import so it stays a leaf module of
 * the storage layer (imported by every adapter and by the backup writer).
 *
 * Cross-runtime note: the store code runs unchanged on Node (`node:sqlite`) and
 * inside the Workers Durable Object (the `node:sqlite` alias in
 * `wrangler.jsonc` maps onto `ctx.storage.sql`). BLOB values therefore come
 * back as `Uint8Array` on Node and as `ArrayBuffer` in a Durable Object;
 * `toBytes()` is the one place that difference is handled.
 */

import {createHash} from 'node:crypto';
import {sanitizeFilename} from './filename.js';

/**
 * Bytes per `attachment_chunks` row.
 *
 * Durable Object SQLite rejects rows above a few MiB and has an overall storage
 * value limit, so a large attachment must never be one row. 1 MiB keeps every
 * binding comfortably below the limits while making a 100 MB attachment ~100
 * rows instead of thousands. The exporter uses the same chunk size, so
 * `attachment_chunk` lines in a backup mirror the on-disk shape in sqlite mode.
 */
export const ATTACHMENT_CHUNK_SIZE = 1024 * 1024;

/** Backends the factory in `attachments.ts` can build. */
export type AttachmentStoreKind = 'sqlite' | 'fs' | 'r2';

/** `type/subtype` tokens only; anything else becomes application/octet-stream. */
const MIME_TYPE = /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/i;

/** Normalised MIME type (lowercase, never empty). */
export function normalizeMimeType(value: unknown): string {
  if (typeof value !== 'string') return 'application/octet-stream';
  const trimmed = value.trim();
  return MIME_TYPE.test(trimmed) ? trimmed.toLowerCase() : 'application/octet-stream';
}

/** Lowercase hex SHA-256 of the bytes; the content address of an attachment. */
export function sha256Hex(content: Uint8Array): string {
  return createHash('sha256').update(content).digest('hex');
}

/** One attachment as handed to `AttachmentStore.put()` by ingest or send. */
export interface AttachmentInput {
  /** Decoded bytes of the part, never encoded/base64. */
  content: Uint8Array;
  /** Filename as sent; sanitised by the store. */
  filename?: string | null;
  /** MIME type as sent; normalised by the store. */
  mimeType?: string | null;
  /** 0-based part index, used for the `attachment-<n>` filename fallback. */
  index?: number;
}

/** What a store returns after writing (or de-duplicating) one attachment. */
export interface StoredAttachmentMeta {
  /** Lowercase hex SHA-256; the content address used for downloads. */
  sha256: string;
  /** Byte length of the decoded content. */
  size: number;
  /** Normalised `type/subtype`. */
  mimeType: string;
  /** Sanitised display filename, never empty. */
  filename: string;
}

/** Derives the content address and normalised metadata of one attachment. */
export function describeAttachment(input: AttachmentInput): StoredAttachmentMeta {
  const mimeType = normalizeMimeType(input.mimeType);
  return {
    sha256: sha256Hex(input.content),
    size: input.content.byteLength,
    mimeType,
    filename: sanitizeFilename(input.filename, mimeType, input.index ?? 0),
  };
}

/** How many chunk rows a payload of `size` bytes occupies. */
export function chunkCountFor(size: number): number {
  return size === 0 ? 0 : Math.ceil(size / ATTACHMENT_CHUNK_SIZE);
}

/**
 * Coerces a BLOB value read from either runtime into a `Uint8Array`.
 *
 * Node's `node:sqlite` returns `Uint8Array`; the Durable Object SQL API returns
 * `ArrayBuffer`. Both are handled, plus typed-array views, so adapters never
 * have to branch on the runtime.
 */
export function toBytes(value: unknown): Uint8Array | null {
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  }
  return null;
}

/**
 * Detached `ArrayBuffer` copy of the exact byte window.
 *
 * The Durable Object SQL API and R2 both prefer `ArrayBuffer` bindings, and a
 * view into a larger buffer must never be widened.
 */
export function toArrayBuffer(content: Uint8Array): ArrayBuffer {
  return content.buffer.slice(
    content.byteOffset,
    content.byteOffset + content.byteLength,
  ) as ArrayBuffer;
}

/** Standard base64 of arbitrary bytes (both runtimes expose Buffer). */
export function toBase64(content: Uint8Array): string {
  return Buffer.from(content).toString('base64');
}
