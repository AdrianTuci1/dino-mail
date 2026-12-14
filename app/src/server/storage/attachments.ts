/**
 * Attachment storage: a switchable, content-addressed store for decoded MIME
 * parts.
 *
 * The raw MIME stays canonical in `messages.raw` (ingest, IMAP, the reader and
 * every existing API contract depend on it). The store is a speed/scale layer
 * on top:
 *
 *   - attachments are deduplicated by SHA-256 across all messages and accounts;
 *   - the reader lists/downloads from the store without re-parsing MIME;
 *   - messages whose parts are not in the store (legacy mail, a backend that was
 *     switched without a migration, or a store failure) still work, because the
 *     reader falls back to parsing `messages.raw`;
 *   - storing is best-effort: an ingest never fails because the attachment
 *     backend is down. A message is always stored.
 *
 * Backends (`ATTACHMENTS_STORE`):
 *
 *   sqlite  (default)  `attachment_chunks` rows in the shared SQLite/Durable
 *                      Object database. Works on the VPS and on Workers.
 *   fs                 files under `ATTACHMENTS_DIR`, sharded by SHA-256, for
 *                      VPS operators who prefer files to DB blobs.
 *   r2                 Cloudflare R2 objects, keyed by SHA-256 (`ATTACHMENTS`
 *                      binding), for the Workers target.
 *
 * Postgres is intentionally NOT a backend in this phase: the shared store is
 * synchronous (`node:sqlite` on Node, the Durable Object SQL shim on Workers)
 * and a relational adapter needs an async database layer. The seam and the
 * roadmap are documented in docs/storage.md (app and repo root).
 *
 * The interface is async even where the current implementations are not
 * (sqlite/fs are synchronous under the hood): that is what lets the same call
 * sites work for R2 today and for a Postgres adapter later.
 */

import {FsAttachmentStore} from './fs-store.js';
import {R2AttachmentStore, type R2BucketLike} from './r2-store.js';
import {SqliteAttachmentStore} from './sqlite-store.js';
import type {AttachmentInput, AttachmentStoreKind, StoredAttachmentMeta} from './content.js';

export type {AttachmentInput, AttachmentStoreKind, StoredAttachmentMeta};
export {ATTACHMENT_CHUNK_SIZE} from './content.js';

/** Default directory for `ATTACHMENTS_STORE=fs` (relative to the process cwd). */
export const DEFAULT_ATTACHMENTS_DIR = './data/attachments';

/** One backend that can move attachment bytes in and out of content addresses. */
export interface AttachmentStore {
  /** Which backend this is; stored in backup manifests and logs. */
  readonly kind: AttachmentStoreKind;
  /**
   * Stores decoded bytes and returns their content address plus normalised
   * metadata. Idempotent: storing the same bytes twice writes once.
   */
  put(input: AttachmentInput): Promise<StoredAttachmentMeta>;
  /** The bytes of content address `sha256`, or null when absent. */
  get(sha256: string): Promise<Uint8Array | null>;
  /** Cheap existence check used before starting a streamed download. */
  has(sha256: string): Promise<boolean>;
  /**
   * Streams the bytes of one content address in `ATTACHMENT_CHUNK_SIZE` (or
   * smaller) chunks. Optional: sqlite and fs stream from their backing store,
   * and a backend without a streaming read simply makes `get()` the only path.
   */
  chunks?(sha256: string): AsyncGenerator<Uint8Array>;
  /** Removes the payload bytes and its catalog row. */
  delete(sha256: string): Promise<void>;
  /** Human-readable location, for logs and docs (`fs:/data/attachments`). */
  describe(): string;
}

/** The env values the factory reads (bindings shadow process.env). */
export interface AttachmentStoreEnv {
  /** `sqlite` (default) | `fs` | `r2`; `postgres` is rejected with a roadmap hint. */
  ATTACHMENTS_STORE?: string;
  /** Directory for `fs` mode (default `./data/attachments`). */
  ATTACHMENTS_DIR?: string;
  /** Cloudflare R2 binding for `r2` mode (`[[r2_buckets]]` in wrangler.jsonc). */
  ATTACHMENTS?: R2BucketLike;
}

/** The valid `ATTACHMENTS_STORE` values in this phase. */
export const ATTACHMENT_STORE_CHOICES = ['sqlite', 'fs', 'r2'] as const;

/** Per-process store cache; keyed by backend + location. */
const storeCache = new Map<string, AttachmentStore>();

function envRecord(env: unknown): Record<string, unknown> | undefined {
  return typeof env === 'object' && env !== null ? (env as Record<string, unknown>) : undefined;
}

/** Reads a setting from the bound env first, then the Node process environment. */
function readSetting(env: unknown, key: string): string | undefined {
  const bound = envRecord(env)?.[key];
  if (typeof bound === 'string' && bound.length > 0) return bound;
  const proc = (globalThis as {process?: {env?: Record<string, string | undefined>}}).process;
  const value = proc?.env?.[key];
  return value !== undefined && value.length > 0 ? value : undefined;
}

function isBucketLike(value: unknown): value is R2BucketLike {
  if (typeof value !== 'object' || value === null) return false;
  const record = value as Record<string, unknown>;
  return typeof record.put === 'function' && typeof record.get === 'function';
}

/**
 * The configured `ATTACHMENTS_STORE` value, normalised (lowercase).
 *
 * Unlike {@link getAttachmentStore} this never throws, so health endpoints and
 * backup manifests can report the configured backend even when it is broken.
 */
export function configuredAttachmentStore(env?: unknown): string {
  return (readSetting(env, 'ATTACHMENTS_STORE') ?? 'sqlite').trim().toLowerCase();
}

/**
 * Builds (or returns the cached) attachment store for this process.
 *
 * `env` is the Hono `c.env` (bindings on Workers) or undefined on Node, where
 * `process.env` is read instead. Bindings win over process env, matching
 * `env.ts`.
 *
 * Throws when the backend is unknown, when `r2` has no `ATTACHMENTS` binding, or
 * for `postgres` (not part of this phase). Callers that must not fail (ingest,
 * the reader) catch this and fall back to raw MIME.
 */
export function getAttachmentStore(env?: unknown): AttachmentStore {
  const kind = configuredAttachmentStore(env);
  switch (kind) {
    case 'sqlite': {
      const cached = storeCache.get('sqlite');
      if (cached) return cached;
      const store = new SqliteAttachmentStore();
      storeCache.set('sqlite', store);
      return store;
    }
    case 'fs': {
      const directory = readSetting(env, 'ATTACHMENTS_DIR') ?? DEFAULT_ATTACHMENTS_DIR;
      const key = `fs:${directory}`;
      const cached = storeCache.get(key);
      if (cached) return cached;
      const store = new FsAttachmentStore(directory);
      storeCache.set(key, store);
      return store;
    }
    case 'r2': {
      const cached = storeCache.get('r2');
      if (cached) return cached;
      const bucket = envRecord(env)?.['ATTACHMENTS'];
      if (!isBucketLike(bucket)) {
        throw new Error(
          'ATTACHMENTS_STORE=r2 needs an R2 binding named ATTACHMENTS. ' +
            'Create the bucket and add it to wrangler.jsonc (see docs/storage.md), ' +
            'or set ATTACHMENTS_STORE=sqlite.',
        );
      }
      const store = new R2AttachmentStore(bucket);
      storeCache.set('r2', store);
      return store;
    }
    case 'postgres':
    case 'postgresql':
      throw new Error(
        'ATTACHMENTS_STORE=postgres is not implemented in this phase. ' +
          'Attachments use sqlite, fs or r2 today; the relational-adapter seam and ' +
          'roadmap are documented in docs/storage.md.',
      );
    default:
      throw new Error(
        `Unknown ATTACHMENTS_STORE "${kind}". Valid values: ${ATTACHMENT_STORE_CHOICES.join(', ')}.`,
      );
  }
}

/**
 * Drops the cached stores. Intended for tests that switch `ATTACHMENTS_STORE`
 * inside one process; production code never needs it.
 */
export function resetAttachmentStoreCache(): void {
  storeCache.clear();
}
