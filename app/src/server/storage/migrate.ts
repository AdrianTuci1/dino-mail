/**
 * Backend-to-backend migration for the attachment store (`ATTACHMENTS_STORE`).
 *
 * The bytes of every decoded attachment live in the backend the operator chose
 * (sqlite rows, fs files, R2 objects) while the catalog
 * (`attachment_blobs` / `message_attachments`) always lives in the shared
 * SQLite/Durable-Object database (see catalog.ts). That is why switching a
 * backend is a two-step operation:
 *
 *   1. copy every catalog payload into the new backend (`migrateAttachments`,
 *      this module) and verify it byte-for-byte against its SHA-256;
 *   2. flip `ATTACHMENTS_STORE` (and `ATTACHMENTS_DIR` for fs) and restart.
 *
 * Copy happens **before** the flip on purpose: the old backend keeps serving
 * reads until the new one is proven complete, and because the catalog is
 * shared, the app can keep using the old backend while the copy runs. Reading
 * through the new backend is verified, not assumed: each payload is read back
 * after the write and re-hashed, and a mismatch is reported as `failed` rather
 * than silently counted as migrated.
 *
 * What this module does NOT do:
 *
 *   - it does not delete the source payloads. A payload may be legitimately
 *     present in several backends (that is what makes "flip, then roll back"
 *     safe). Reclaim the old backend after the flip by hand: for sqlite,
 *     `DELETE FROM attachment_chunks` once the fs/r2 copy is confirmed (the
 *     catalog rows must stay — they are the index of the new backend); for fs,
 *     remove `ATTACHMENTS_DIR`; for r2, delete the bucket objects. `pnpm
 *     attachments gc` is what removes payloads whose messages are gone, not
 *     what prunes a migrated-but-kept source;
 *   - it does not touch `messages.raw`, so every message stays readable through
 *     the raw-MIME fallback even if a payload is missing (`missing` /
 *     `failed` are reported per content address);
 *   - it does not migrate R2 from the Node CLI: R2 is only reachable through the
 *     Worker's `ATTACHMENTS` binding. The CLI therefore supports sqlite↔fs (and
 *     sqlite↔sqlite / fs↔fs between two directories); a Worker-side migration is
 *     the HTTP export/import path.
 *
 * The source store is read through the same `AttachmentStore` interface as the
 * app (`getAttachmentStore()`), so this works unchanged for a future backend.
 * The copy is sequential on purpose: it keeps progress output deterministic and
 * a large migration from opening an unbounded number of reads on a live VPS.
 */

import {
  ATTACHMENT_STORE_CHOICES,
  DEFAULT_ATTACHMENTS_DIR,
  getAttachmentStore,
  type AttachmentStore,
  type AttachmentStoreKind,
} from './attachments.js';
import {listBlobMetadata, type BlobMetadata} from './catalog.js';
import {sha256Hex} from './content.js';

/** One payload that could not be migrated, with a machine-readable reason. */
export interface MigrationFailure {
  sha256: string;
  /** Catalog size in bytes. */
  size: number;
  filename: string;
  /**
   * `missing_in_source` | `source_hash_mismatch` | `target_write_failed` |
   * `target_probe_failed` | `target_verify_failed` | `source_read_failed`
   */
  reason: string;
  /** Human-readable detail (never contains attachment bytes, only metadata). */
  detail: string;
}

/** Per-payload progress, for the CLI's live output. */
export interface MigrationProgress {
  /** 1-based position in the catalog listing. */
  index: number;
  total: number;
  sha256: string;
  size: number;
  status: 'copied' | 'already_present' | 'missing' | 'failed' | 'would_copy';
}

/** Result of {@link migrateAttachments}. */
export interface MigrationResult {
  /** Source backend location (`sqlite (attachment_chunks)`, `fs:/dir`, …). */
  from: string;
  /** Target backend location. */
  to: string;
  dryRun: boolean;
  /** Catalog payloads considered. */
  total: number;
  /** Sum of their catalog sizes. */
  bytes: number;
  /** Payloads written into the target backend by this run (0 for a dry run). */
  copied: number;
  /** Bytes actually written by this run (0 for a dry run). */
  copiedBytes: number;
  /** Payloads already present in the target and byte-verified there. */
  alreadyPresent: number;
  /**
   * Payloads whose bytes were re-read from the target and matched SHA-256.
   * In a real run this is `copied + alreadyPresent` unless something failed; in
   * a dry run it counts only the pre-existing target payloads that verified.
   */
  verified: number;
  /** Payloads with no bytes in the source backend (report and continue). */
  missing: MigrationFailure[];
  /** Payloads whose bytes were corrupt or could not be written/verified. */
  failed: MigrationFailure[];
  /** For a dry run: payloads that a real run would copy. */
  wouldCopy: number;
  /** For a dry run: bytes a real run would copy (`wouldCopy` sizes summed). */
  wouldCopyBytes: number;
  /** Epoch ms; the window is useful in ops logs next to a backup timestamp. */
  startedAt: number;
  finishedAt: number;
}

/** Options for {@link migrateAttachments}. */
export interface MigrateAttachmentsOptions {
  /** Backend holding the current bytes. */
  from: AttachmentStoreKind;
  /** Backend to copy into. */
  to: AttachmentStoreKind;
  /** Report only: reads and verifies the source, writes nothing. */
  dryRun?: boolean;
  /**
   * Bindings for the store factory (`ATTACHMENTS` on Workers). Node callers
   * omit it and the factory reads `process.env` (`ATTACHMENTS_DIR` included).
   */
  env?: unknown;
  /** `ATTACHMENTS_DIR` to use for an fs **source** (overrides env/default). */
  fromDir?: string;
  /** `ATTACHMENTS_DIR` to use for an fs **target** (overrides env/default). */
  toDir?: string;
  /** Called once per catalog payload; the CLI uses it for progress lines. */
  onProgress?: (progress: MigrationProgress) => void;
}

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

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function assertStoreKind(kind: unknown, field: 'from' | 'to'): AttachmentStoreKind {
  if (typeof kind !== 'string' || !(ATTACHMENT_STORE_CHOICES as readonly string[]).includes(kind)) {
    throw new Error(
      `"${field}" must be one of ${ATTACHMENT_STORE_CHOICES.join('|')} (got ${JSON.stringify(kind)})`,
    );
  }
  return kind as AttachmentStoreKind;
}

/** Directory an fs side resolves to: explicit option, env, then the default. */
function resolveDirectory(kind: AttachmentStoreKind, directory: string | undefined, env: unknown): string | undefined {
  if (kind !== 'fs') return undefined;
  return directory ?? readSetting(env, 'ATTACHMENTS_DIR') ?? DEFAULT_ATTACHMENTS_DIR;
}

/** Builds one side through the shared factory, with a clear runtime hint. */
function buildStore(kind: AttachmentStoreKind, directory: string | undefined, env: unknown): AttachmentStore {
  const overrides: Record<string, unknown> = {ATTACHMENTS_STORE: kind};
  if (kind === 'fs') overrides['ATTACHMENTS_DIR'] = directory ?? DEFAULT_ATTACHMENTS_DIR;
  try {
    return getAttachmentStore({...envRecord(env), ...overrides});
  } catch (error) {
    const hint =
      kind === 'r2' && envRecord(env)?.['ATTACHMENTS'] === undefined
        ? ' — R2 is only reachable inside the Worker (ATTACHMENTS binding); from the VPS CLI migrate between sqlite and fs'
        : '';
    throw new Error(`cannot open the ${kind} attachment store: ${errorMessage(error)}${hint}`);
  }
}

function locationOf(store: AttachmentStore): string {
  return store.describe();
}

/**
 * Copies every catalog payload from one attachment backend to another and
 * verifies each copy by SHA-256.
 *
 * Behaviour:
 *   - iterates the shared catalog (`attachment_blobs`), so nothing depends on
 *     listing a backend directory or bucket;
 *   - per payload: read from the source, verify the source bytes hash to the
 *     catalog address, write to the target through `put()` (idempotent/deduped),
 *     then read the target back and verify the SHA-256 again;
 *   - a payload absent from the source is `missing`; one that does not hash to
 *     its address or cannot be written/verified is `failed`; both are reported
 *     and the run continues, so one bad payload does not hide the rest;
 *   - `dryRun` reads and verifies the source and probes the target, but writes
 *     nothing (`wouldCopy` says how many payloads a real run would copy).
 *
 * Throws only for a configuration problem (unknown backend, R2 without a
 * binding, source == target). Per-payload problems land in the result.
 */
export async function migrateAttachments(options: MigrateAttachmentsOptions): Promise<MigrationResult> {
  const from = assertStoreKind(options.from, 'from');
  const to = assertStoreKind(options.to, 'to');
  const dryRun = options.dryRun === true;
  const fromDir = resolveDirectory(from, options.fromDir, options.env);
  const toDir = resolveDirectory(to, options.toDir, options.env);

  // Same store would read and write the same bytes: refuse instead of counting
  // every payload as "already present" and giving a false green result.
  if (from === to && (from !== 'fs' || fromDir === toDir)) {
    throw new Error(
      `source and target are the same attachment store (${from}${from === 'fs' ? `:${fromDir}` : ''}); ` +
        'pass a different --to or a different --from-dir/--to-dir',
    );
  }

  const source = buildStore(from, fromDir, options.env);
  const target = buildStore(to, toDir, options.env);
  const startedAt = Date.now();
  const result: MigrationResult = {
    from: locationOf(source),
    to: locationOf(target),
    dryRun,
    total: 0,
    bytes: 0,
    copied: 0,
    copiedBytes: 0,
    alreadyPresent: 0,
    verified: 0,
    missing: [],
    failed: [],
    wouldCopy: 0,
    wouldCopyBytes: 0,
    startedAt,
    finishedAt: startedAt,
  };

  const blobs: BlobMetadata[] = listBlobMetadata();
  let index = 0;
  for (const blob of blobs) {
    index += 1;
    result.total += 1;
    result.bytes += blob.size;
    const progress = (status: MigrationProgress['status']): void => {
      options.onProgress?.({index, total: blobs.length, sha256: blob.sha256, size: blob.size, status});
    };

    // 1. Read + hash-check the source. A corrupt source is not copied: the
    //    target would only contain the same wrong bytes under the right name.
    let bytes: Uint8Array | null;
    try {
      bytes = await source.get(blob.sha256);
    } catch (error) {
      result.failed.push({
        sha256: blob.sha256,
        size: blob.size,
        filename: blob.filename,
        reason: 'source_read_failed',
        detail: `${result.from}: ${errorMessage(error)}`,
      });
      progress('failed');
      continue;
    }
    if (!bytes) {
      result.missing.push({
        sha256: blob.sha256,
        size: blob.size,
        filename: blob.filename,
        reason: 'missing_in_source',
        detail: `no payload for ${blob.sha256} in ${result.from}`,
      });
      progress('missing');
      continue;
    }
    const sourceHash = sha256Hex(bytes);
    if (sourceHash !== blob.sha256 || bytes.byteLength !== blob.size) {
      result.failed.push({
        sha256: blob.sha256,
        size: blob.size,
        filename: blob.filename,
        reason: 'source_hash_mismatch',
        detail: `${result.from} returned ${bytes.byteLength} B hashing to ${sourceHash}; catalog says ${blob.size} B hashing to ${blob.sha256}`,
      });
      progress('failed');
      continue;
    }

    // 2. Probe the target so the report can distinguish a real copy from a
    //    payload that is already there (re-running a migration must be cheap
    //    and idempotent). A probe failure is not fatal: put() decides.
    let alreadyPresent = false;
    try {
      alreadyPresent = await target.has(blob.sha256);
    } catch {
      alreadyPresent = false;
    }

    if (dryRun) {
      if (!alreadyPresent) {
        result.wouldCopy += 1;
        result.wouldCopyBytes += blob.size;
        progress('would_copy');
        continue;
      }
      result.alreadyPresent += 1;
      // Verify the pre-existing target payload too: a dry run that says
      // "nothing to copy" must not hide corrupt target bytes.
      try {
        const existing = await target.get(blob.sha256);
        if (!existing) {
          throw new Error('payload reported present but could not be read');
        }
        const existingHash = sha256Hex(existing);
        if (existingHash !== blob.sha256 || existing.byteLength !== blob.size) {
          throw new Error(
            `target bytes are ${existing.byteLength} B hashing to ${existingHash}; catalog says ${blob.size} B hashing to ${blob.sha256}`,
          );
        }
        result.verified += 1;
      } catch (error) {
        result.failed.push({
          sha256: blob.sha256,
          size: blob.size,
          filename: blob.filename,
          reason: 'target_verify_failed',
          detail: `${result.to}: ${errorMessage(error)}`,
        });
      }
      progress('already_present');
      continue;
    }

    // 3. Write through the shared interface (put dedupes by content address),
    //    then read the payload back and re-hash it: the migration contract is
    //    "every catalog blob is byte-identical in the new backend".
    try {
      await target.put({content: bytes, filename: blob.filename, mimeType: blob.mimeType, index: 0});
    } catch (error) {
      result.failed.push({
        sha256: blob.sha256,
        size: blob.size,
        filename: blob.filename,
        reason: 'target_write_failed',
        detail: `${result.to}: ${errorMessage(error)}`,
      });
      progress('failed');
      continue;
    }
    try {
      const readBack = await target.get(blob.sha256);
      if (!readBack) throw new Error('payload absent after write');
      const readBackHash = sha256Hex(readBack);
      if (readBackHash !== blob.sha256 || readBack.byteLength !== blob.size) {
        throw new Error(
          `read back ${readBack.byteLength} B hashing to ${readBackHash}; expected ${blob.size} B hashing to ${blob.sha256}`,
        );
      }
      result.verified += 1;
      if (alreadyPresent) {
        result.alreadyPresent += 1;
      } else {
        result.copied += 1;
        result.copiedBytes += blob.size;
      }
      progress(alreadyPresent ? 'already_present' : 'copied');
    } catch (error) {
      result.failed.push({
        sha256: blob.sha256,
        size: blob.size,
        filename: blob.filename,
        reason: 'target_verify_failed',
        detail: `${result.to}: ${errorMessage(error)}`,
      });
      progress('failed');
    }
  }

  result.finishedAt = Date.now();
  return result;
}
