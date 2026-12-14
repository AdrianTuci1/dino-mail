/**
 * `ATTACHMENTS_STORE=fs`: attachment bytes are files on disk, sharded by the
 * content address (`<dir>/<sha[0:2]>/<sha[2:4]>/<sha256>`).
 *
 * For VPS operators who prefer a directory of files they can sync/copy/scan over
 * megabytes of BLOB rows. The catalog still lives in SQLite (so dedupe, export
 * and the reader's fast path behave exactly like the sqlite backend); only the
 * bytes move to the filesystem.
 *
 * Node/VPS only: a Worker has no writable filesystem, so `put` throws a clear
 * error there (which ingest treats as best-effort and the reader hides by
 * falling back to raw MIME). Files are written with the exclusive flag, so a
 * concurrent writer for the same content address cannot corrupt a complete file;
 * a size mismatch against the catalog is repaired on the next write.
 */

import {createReadStream, existsSync, mkdirSync, readFileSync, statSync, unlinkSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import type {AttachmentStore} from './attachments.js';
import {
  deleteBlobMetadata,
  getBlobMetadata,
  putBlobMetadata,
} from './catalog.js';
import {describeAttachment, toBytes, type AttachmentInput, type AttachmentStoreKind, type StoredAttachmentMeta} from './content.js';

/** `EEXIST` from `writeFileSync(..., {flag: 'wx'})` means another writer won. */
function isAlreadyExists(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return (error as {code?: unknown}).code === 'EEXIST';
}

/** `<dir>/ab/cd/<sha256>`: two levels of sharding keeps directories small. */
export function attachmentFilePath(directory: string, sha256: string): string {
  return join(directory, sha256.slice(0, 2), sha256.slice(2, 4), sha256);
}

/** File-backed attachment store for the Node/VPS target. */
export class FsAttachmentStore implements AttachmentStore {
  readonly kind: AttachmentStoreKind = 'fs';

  readonly #directory: string;

  /** Directories already created in this process (avoid a mkdir per write). */
  readonly #createdDirs = new Set<string>();

  constructor(directory: string) {
    this.#directory = directory;
  }

  describe(): string {
    return `fs:${this.#directory}`;
  }

  #ensureShardDirectory(filePath: string): void {
    const directory = join(filePath, '..');
    if (this.#createdDirs.has(directory)) return;
    mkdirSync(directory, {recursive: true});
    this.#createdDirs.add(directory);
  }

  async put(input: AttachmentInput): Promise<StoredAttachmentMeta> {
    const meta = describeAttachment(input);
    const filePath = attachmentFilePath(this.#directory, meta.sha256);
    try {
      this.#ensureShardDirectory(filePath);
      const existing = getBlobMetadata(meta.sha256);
      const onDisk = existsSync(filePath);
      if (existing && onDisk && statSync(filePath).size === existing.size) {
        return {
          sha256: existing.sha256,
          size: existing.size,
          mimeType: existing.mimeType,
          filename: existing.filename,
        };
      }
      if (onDisk) {
        // Repair a truncated file left by an interrupted write.
        if (statSync(filePath).size !== input.content.byteLength) unlinkSync(filePath);
      }
      try {
        writeFileSync(filePath, input.content, {flag: 'wx'});
      } catch (error) {
        if (!isAlreadyExists(error)) throw error;
        // Another writer (or the previous version) already created the file.
      }
      const written = statSync(filePath).size;
      if (written !== input.content.byteLength) {
        throw new Error(`wrote ${written} of ${input.content.byteLength} bytes to ${filePath}`);
      }
      putBlobMetadata({...meta, createdAt: Date.now()});
      return meta;
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new Error(
        `ATTACHMENTS_STORE=fs requires the Node/VPS runtime and a writable ` +
          `ATTACHMENTS_DIR (${this.#directory}): ${detail}`,
      );
    }
  }

  async get(sha256: string): Promise<Uint8Array | null> {
    const filePath = attachmentFilePath(this.#directory, sha256);
    try {
      if (!existsSync(filePath)) return null;
      return readFileSync(filePath);
    } catch {
      // A Worker has no filesystem: behave like "payload absent" so the reader
      // can fall back to the cached raw MIME instead of returning a 500.
      return null;
    }
  }

  async has(sha256: string): Promise<boolean> {
    const meta = getBlobMetadata(sha256);
    if (!meta) return false;
    const filePath = attachmentFilePath(this.#directory, sha256);
    try {
      return existsSync(filePath) && statSync(filePath).size === meta.size;
    } catch {
      return false;
    }
  }

  async *chunks(sha256: string): AsyncGenerator<Uint8Array> {
    const filePath = attachmentFilePath(this.#directory, sha256);
    const stream = createReadStream(filePath);
    for await (const chunk of stream) {
      const bytes = toBytes(chunk);
      if (bytes) yield bytes;
    }
  }

  async delete(sha256: string): Promise<void> {
    const filePath = attachmentFilePath(this.#directory, sha256);
    try {
      if (existsSync(filePath)) unlinkSync(filePath);
    } finally {
      deleteBlobMetadata(sha256);
    }
  }
}
