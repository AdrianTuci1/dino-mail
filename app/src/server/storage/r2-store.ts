/**
 * `ATTACHMENTS_STORE=r2`: attachment bytes are Cloudflare R2 objects keyed by
 * their SHA-256 content address.
 *
 * Workers-only in practice (the R2 binding exists inside the Worker/Durable
 * Object; there is no network path from this code). The binding is declared in
 * `wrangler.jsonc` as `[[r2_buckets]] binding = "ATTACHMENTS"` and reaches the
 * Durable Object through its constructor `env`, so `getAttachmentStore(c.env)`
 * sees it on every request.
 *
 * The catalog (`attachment_blobs` / `message_attachments`) still lives in the
 * Durable Object's SQLite: R2 holds bytes, SQLite holds what exists and which
 * message part uses it. That keeps dedupe, the reader fast path and the backup
 * exporter identical across backends.
 *
 * Only the structural subset of the R2 API this backend needs is typed here, so
 * the shared server build type-checks without pulling in Workers globals and a
 * unit test can pass an in-memory fake bucket.
 */

import type {AttachmentStore} from './attachments.js';
import {
  deleteBlobMetadata,
  getBlobMetadata,
  putBlobMetadata,
} from './catalog.js';
import {
  describeAttachment,
  toArrayBuffer,
  toBytes,
  type AttachmentInput,
  type AttachmentStoreKind,
  type StoredAttachmentMeta,
} from './content.js';

/** The read side of one R2 object. */
export interface R2ObjectBodyLike {
  /** Whole object bytes. */
  arrayBuffer(): Promise<ArrayBuffer>;
  /** Optional streaming body; the real R2 body implements `getReader()`. */
  body?: ReadableStream<Uint8Array>;
  /** Object size, when the binding reports it. */
  size?: number;
}

/** The subset of an R2 bucket binding this backend uses. */
export interface R2BucketLike {
  put(
    key: string,
    value: ArrayBuffer | Uint8Array,
    options?: {
      customMetadata?: Record<string, string>;
      httpMetadata?: {contentType?: string};
    },
  ): Promise<unknown>;
  get(key: string): Promise<R2ObjectBodyLike | null>;
  delete(key: string): Promise<void>;
  /** Optional cheap existence/metadata probe (real R2 buckets have it). */
  head?(key: string): Promise<unknown | null>;
}

/** R2-backed attachment store (Workers target). */
export class R2AttachmentStore implements AttachmentStore {
  readonly kind: AttachmentStoreKind = 'r2';

  readonly #bucket: R2BucketLike;

  constructor(bucket: R2BucketLike) {
    this.#bucket = bucket;
  }

  describe(): string {
    return 'r2 (ATTACHMENTS binding)';
  }

  async put(input: AttachmentInput): Promise<StoredAttachmentMeta> {
    const meta = describeAttachment(input);
    const existing = getBlobMetadata(meta.sha256);
    if (existing) {
      // Trust the catalog + a cheap HEAD when the binding supports it; R2
      // objects are immutable per content address, so a hit means the bytes are
      // already there.
      const head = this.#bucket.head ? await this.#bucket.head(meta.sha256) : undefined;
      if (!this.#bucket.head || head !== null) {
        return {
          sha256: existing.sha256,
          size: existing.size,
          mimeType: existing.mimeType,
          filename: existing.filename,
        };
      }
    }
    await this.#bucket.put(meta.sha256, toArrayBuffer(input.content), {
      customMetadata: {
        // encodeURIComponent keeps non-ASCII filenames inside R2's metadata
        // character set; the reader uses the SQLite link row, not this.
        filename: encodeURIComponent(meta.filename),
        mimeType: meta.mimeType,
        size: String(meta.size),
      },
      httpMetadata: {contentType: meta.mimeType},
    });
    putBlobMetadata({...meta, createdAt: Date.now()});
    return meta;
  }

  async get(sha256: string): Promise<Uint8Array | null> {
    const object = await this.#bucket.get(sha256);
    if (!object) return null;
    return new Uint8Array(await object.arrayBuffer());
  }

  async has(sha256: string): Promise<boolean> {
    if (this.#bucket.head) return (await this.#bucket.head(sha256)) !== null;
    return (await this.#bucket.get(sha256)) !== null;
  }

  async *chunks(sha256: string): AsyncGenerator<Uint8Array> {
    const object = await this.#bucket.get(sha256);
    if (!object) throw new Error(`attachment payload ${sha256} is not in R2`);
    const {body} = object;
    if (!body) {
      yield new Uint8Array(await object.arrayBuffer());
      return;
    }
    const reader = body.getReader();
    try {
      for (;;) {
        const {value, done} = await reader.read();
        if (done) return;
        const bytes = toBytes(value);
        if (bytes) yield bytes;
      }
    } finally {
      reader.releaseLock();
    }
  }

  async delete(sha256: string): Promise<void> {
    await this.#bucket.delete(sha256);
    deleteBlobMetadata(sha256);
  }
}
