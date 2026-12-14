/**
 * `ATTACHMENTS_STORE=sqlite` (the default): attachment bytes live in the shared
 * SQLite database as `attachment_chunks` rows.
 *
 * This is the backend that works on both targets, because "the database" is
 * `node:sqlite` on the VPS and the Durable Object's private SQLite on Workers
 * (through the `node:sqlite` alias in `wrangler.jsonc`).
 *
 * Why 1 MiB chunks and not one BLOB per attachment:
 *   - an SQLite row has a maximum size, and Durable Object SQL imposes its own
 *     value limit, so a 20 MB attachment cannot be one row on Workers;
 *   - a bounded row keeps bindings small and makes a partial write cheap to
 *     detect: the catalog row is written last, and a payload whose chunk count
 *     does not match its size is treated as absent (the reader falls back to
 *     the raw MIME instead of serving truncated bytes).
 *
 * Write order is chunks first, catalog second; de-duplication is by content
 * address, so the same bytes across messages/accounts occupy one set of rows.
 */

import type {AttachmentStore} from './attachments.js';
import {
  countChunkRows,
  deleteBlobMetadata,
  deleteChunkRows,
  getBlobMetadata,
  putBlobMetadata,
  readChunkRow,
  replaceChunkRows,
} from './catalog.js';
import {
  ATTACHMENT_CHUNK_SIZE,
  chunkCountFor,
  describeAttachment,
  type AttachmentInput,
  type AttachmentStoreKind,
  type StoredAttachmentMeta,
} from './content.js';

/** Splits a payload into the chunk views that go into `attachment_chunks`. */
function sliceChunks(content: Uint8Array): Uint8Array[] {
  const chunks: Uint8Array[] = [];
  for (let offset = 0; offset < content.length; offset += ATTACHMENT_CHUNK_SIZE) {
    chunks.push(content.subarray(offset, Math.min(offset + ATTACHMENT_CHUNK_SIZE, content.length)));
  }
  return chunks;
}

function toStored(meta: {
  sha256: string;
  size: number;
  mimeType: string;
  filename: string;
}): StoredAttachmentMeta {
  return {
    sha256: meta.sha256,
    size: meta.size,
    mimeType: meta.mimeType,
    filename: meta.filename,
  };
}

/** SQLite/Durable-Object-backed attachment store. */
export class SqliteAttachmentStore implements AttachmentStore {
  readonly kind: AttachmentStoreKind = 'sqlite';

  describe(): string {
    return 'sqlite (attachment_chunks)';
  }

  async put(input: AttachmentInput): Promise<StoredAttachmentMeta> {
    const meta = describeAttachment(input);
    const existing = getBlobMetadata(meta.sha256);
    // De-dupe: the catalog row and a complete set of chunks already exist.
    if (existing && countChunkRows(meta.sha256) === chunkCountFor(existing.size)) {
      return toStored(existing);
    }
    replaceChunkRows(meta.sha256, sliceChunks(input.content));
    putBlobMetadata({...meta, createdAt: Date.now()});
    return meta;
  }

  async get(sha256: string): Promise<Uint8Array | null> {
    const meta = getBlobMetadata(sha256);
    if (!meta) return null;
    const expected = chunkCountFor(meta.size);
    if (countChunkRows(sha256) !== expected) return null;
    const output = new Uint8Array(meta.size);
    let offset = 0;
    for (let seq = 0; seq < expected; seq += 1) {
      const chunk = readChunkRow(sha256, seq);
      if (!chunk) return null;
      output.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return offset === meta.size ? output : null;
  }

  async has(sha256: string): Promise<boolean> {
    const meta = getBlobMetadata(sha256);
    return meta !== null && countChunkRows(sha256) === chunkCountFor(meta.size);
  }

  async *chunks(sha256: string): AsyncGenerator<Uint8Array> {
    const meta = getBlobMetadata(sha256);
    if (!meta) throw new Error(`attachment payload ${sha256} is not in the catalog`);
    const expected = chunkCountFor(meta.size);
    for (let seq = 0; seq < expected; seq += 1) {
      const chunk = readChunkRow(sha256, seq);
      if (!chunk) {
        throw new Error(`attachment payload ${sha256} is missing chunk ${seq}/${expected}`);
      }
      yield chunk;
    }
  }

  async delete(sha256: string): Promise<void> {
    deleteChunkRows(sha256);
    deleteBlobMetadata(sha256);
  }
}
