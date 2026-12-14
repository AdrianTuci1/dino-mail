/**
 * Attachment lifecycle: orphan detection, garbage collection and catalog stats.
 *
 * The catalog (`catalog.ts`) knows which payloads exist (`attachment_blobs`),
 * where their bytes are (`attachment_chunks` for the sqlite backend) and which
 * stored message part uses them (`message_attachments`). Nothing removes a
 * payload when its last message goes away — deleting a message (or expunging it
 * over IMAP) drops rows from `messages` but this module deliberately has no
 * delete hooks in the mail store. Over time that leaves:
 *
 *   - **orphan blobs**: catalog rows with no *live* `message_attachments` link
 *     (the message row is gone, or the part was replaced);
 *   - **dangling links**: `message_attachments` rows whose `message_id` is not
 *     in `messages` any more. They are dead rows, and they must go before the
 *     blob they point at can count as an orphan;
 *   - **stray chunks**: `attachment_chunks` rows with no catalog blob at all.
 *     A writer writes chunks first and the catalog row second, so a crash (or
 *     a switch away from sqlite without cleaning up) can leave these behind.
 *
 * Two entry points, split so a dry run cannot write:
 *
 *   collectOrphans(options)             read-only report, safe to call anywhere
 *   deleteOrphans({dryRun, ...options}) collect + (unless dryRun) delete
 *
 * Both operate on whatever backend `ATTACHMENTS_STORE` configures: deletion
 * goes through `AttachmentStore.delete()`, so the sqlite chunk rows, the fs
 * file or the R2 object disappear with the catalog row. `deleteOrphans` also
 * clears `attachment_chunks` rows of deleted payloads when the *configured*
 * backend is not sqlite: chunks are sqlite bookkeeping and can be left over
 * from an earlier `ATTACHMENTS_STORE=sqlite` phase (migration copies bytes but
 * does not remove the source; see migrate.ts).
 *
 * ## Grace period
 *
 * A payload is only eligible when it is older than `ATTACHMENT_GC_GRACE_HOURS`
 * (default 24, `--grace` on the CLI). This closes two races:
 *
 *   - a message is being stored right now: its link rows are written after the
 *     payload, so a concurrent GC between the two writes could see an
 *     unlinked-but-brand-new blob;
 *   - an operator restores a backup of `messages` after a GC — recently
 *     deleted mail can be recovered from the raw MIME, but its payloads must
 *     not have been collected in the same window.
 *
 * The grace period is measured from `attachment_blobs.created_at` (first
 * writer wins, so a deduplicated payload keeps the age of its oldest use).
 *
 * ## What is NOT collected
 *
 * `messages.raw` stays canonical, so an orphan payload is never needed for a
 * live message: the reader lists/downloads from the catalog and falls back to
 * re-parsing the raw MIME. GC only reclaims the decoded copy, never mail.
 *
 * Safe on sqlite, fs and r2. On Workers, `getAttachmentStore(env)` needs the
 * `ATTACHMENTS` binding, hence the optional `env` parameter; the catalog is the
 * same SQLite/Durable-Object database in every case. `dryRun` never constructs
 * a store, so it also works where the bytes are unreachable (e.g. r2 from a
 * Node CLI).
 */

import {db} from '../mail/db.js';
import {configuredAttachmentStore, getAttachmentStore, type AttachmentStore} from './attachments.js';
import {
  deleteBlobMetadata,
  deleteChunkRows,
  ensureAttachmentSchema,
} from './catalog.js';

/** Default `ATTACHMENT_GC_GRACE_HOURS`: old enough to be definitely unlinked. */
export const DEFAULT_ORPHAN_GRACE_HOURS = 24;

const HOUR_MS = 60 * 60 * 1000;

/** Counts of the whole attachment catalog (independent of GC eligibility). */
export interface AttachmentCatalogCounts {
  /** `attachment_blobs` rows: distinct content addresses in the catalog. */
  blobs: number;
  /** `attachment_chunks` rows: sqlite-backend payload chunks (0 for fs/r2). */
  chunks: number;
  /** `message_attachments` rows: one per stored attachment part. */
  links: number;
  /** `messages` rows, used to tell a dangling link from a live one. */
  messages: number;
}

/** One catalog payload with no live message link that is old enough to delete. */
export interface OrphanBlob {
  sha256: string;
  /** Decoded byte length recorded in the catalog. */
  size: number;
  /** Catalog display filename (first writer's name; links carry their own). */
  filename: string;
  mimeType: string;
  /** `attachment_blobs.created_at` (epoch ms). */
  createdAt: number;
  /** Chunk rows still backing the payload (sqlite-backend leftovers). */
  chunkRows: number;
}

/** A `message_attachments` row whose message no longer exists. */
export interface DanglingLink {
  messageId: string;
  sha256: string;
  partIndex: number;
}

/** Chunk rows that do not belong to any catalog blob at all. */
export interface StrayChunkAddress {
  sha256: string;
  chunkRows: number;
  bytes: number;
}

/** Read-only result of {@link collectOrphans}. Also embedded in the GC result. */
export interface AttachmentOrphanReport {
  /** When the report was computed (epoch ms). */
  generatedAt: number;
  /** Grace period applied to `attachment_blobs.created_at`. */
  graceHours: number;
  /** Blobs older than this instant are eligible (`Date.now() - grace`). */
  cutoff: number;
  counts: AttachmentCatalogCounts;
  orphans: {
    /** Distinct catalog payloads with no live link, whatever their age. */
    total: number;
    /** Sum of `size` over {@link total}. */
    bytes: number;
    /** Eligible payloads (unlinked **and** older than the grace period). */
    eligible: OrphanBlob[];
    eligibleBlobs: number;
    eligibleBytes: number;
    /** Chunk rows backing {@link eligible} (0 for fs/r2). */
    eligibleChunkRows: number;
  };
  /** Dead link rows (the message row is gone); cleaned before blobs are. */
  danglingLinks: DanglingLink[];
  /**
   * Chunk rows not backed by any catalog blob. Writers go chunk-then-catalog,
   * so these are crash leftovers (or the sqlite half of a switched backend).
   */
  strayChunks: StrayChunkAddress[];
}

/** Options shared by the read and the delete paths. */
export interface GcOptions {
  /**
   * Grace period in hours. Defaults to `ATTACHMENT_GC_GRACE_HOURS`, then
   * {@link DEFAULT_ORPHAN_GRACE_HOURS}. `0` makes every unlinked payload
   * eligible (tests / deliberate immediate cleanup).
   */
  graceHours?: number;
  /** Reference instant for the cutoff (epoch ms); defaults to `Date.now()`. */
  now?: number;
  /** Bindings for the store factory (`ATTACHMENTS` on Workers); Node reads env. */
  env?: unknown;
}

/** Options for {@link deleteOrphans}. */
export interface DeleteOrphansOptions extends GcOptions {
  /** Report only: never writes, and never constructs a store. */
  dryRun?: boolean;
  /**
   * Store used to delete payload bytes. Defaults to the configured backend;
   * injectable so a test can use a fake bucket without env plumbing.
   */
  store?: AttachmentStore;
}

/** Counts of rows removed (or, in a dry run, the counts that would go). */
export interface AttachmentGcCounts {
  blobs: number;
  bytes: number;
  chunkRows: number;
  strayChunkShas: number;
  strayChunkRows: number;
  danglingLinks: number;
}

/** A deletion that failed; the payload/catalog row is left for a retry. */
export interface AttachmentGcError {
  /** `sha256`, `message_attachments` or the store kind that failed. */
  target: string;
  message: string;
}

/** Result of {@link deleteOrphans}. */
export interface AttachmentGcResult {
  dryRun: boolean;
  graceHours: number;
  cutoff: number;
  /** What the database looked like before any deletion. */
  report: AttachmentOrphanReport;
  /** What a real run would delete (eligible blobs + dangling links + strays). */
  wouldDelete: AttachmentGcCounts;
  /** What was actually deleted; all zeroes for a dry run. */
  deleted: AttachmentGcCounts;
  /** Per-target failures; empty on a clean run. */
  errors: AttachmentGcError[];
}

function zeroCounts(): AttachmentGcCounts {
  return {blobs: 0, bytes: 0, chunkRows: 0, strayChunkShas: 0, strayChunkRows: 0, danglingLinks: 0};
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

/**
 * Effective grace period in hours.
 *
 * An explicit `graceHours` wins (the CLI flag), then `ATTACHMENT_GC_GRACE_HOURS`,
 * then {@link DEFAULT_ORPHAN_GRACE_HOURS}. Invalid or negative values fall back
 * to the default rather than silently collecting everything.
 */
export function resolveGraceHours(graceHours?: number, env?: unknown): number {
  if (typeof graceHours === 'number' && Number.isFinite(graceHours) && graceHours >= 0) {
    return graceHours;
  }
  const raw = readSetting(env, 'ATTACHMENT_GC_GRACE_HOURS');
  const parsed = raw === undefined ? Number.NaN : Number(raw);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : DEFAULT_ORPHAN_GRACE_HOURS;
}

function toNumber(value: unknown): number {
  return Number(value ?? 0);
}

/** Whole-catalog counts (one query: the sub-selects are cheap index lookups). */
function catalogCounts(): AttachmentCatalogCounts {
  const row = db
    .prepare(
      `SELECT
         (SELECT COUNT(*) FROM attachment_blobs) AS blobs,
         (SELECT COUNT(*) FROM attachment_chunks) AS chunks,
         (SELECT COUNT(*) FROM message_attachments) AS links,
         (SELECT COUNT(*) FROM messages) AS messages`,
    )
    .get() as unknown as Record<string, unknown> | undefined;
  return {
    blobs: toNumber(row?.['blobs']),
    chunks: toNumber(row?.['chunks']),
    links: toNumber(row?.['links']),
    messages: toNumber(row?.['messages']),
  };
}

/** Every unlinked payload (any age), for the stats line and the grace filter. */
function orphanAggregate(cutoff: number): {
  total: number;
  bytes: number;
  eligible: OrphanBlob[];
  eligibleBlobs: number;
  eligibleBytes: number;
  eligibleChunkRows: number;
} {
  const aggregate = db
    .prepare(
      `SELECT COUNT(*) AS n, COALESCE(SUM(b.size), 0) AS bytes
         FROM attachment_blobs b
        WHERE NOT EXISTS (
          SELECT 1 FROM message_attachments m
            JOIN messages msg ON msg.id = m.message_id
           WHERE m.sha256 = b.sha256
        )`,
    )
    .get() as unknown as Record<string, unknown> | undefined;

  const rows = db
    .prepare(
      `SELECT b.sha256, b.size, b.mime_type, b.filename, b.created_at,
              (SELECT COUNT(*) FROM attachment_chunks c WHERE c.sha256 = b.sha256) AS chunk_rows
         FROM attachment_blobs b
        WHERE b.created_at < ?
          AND NOT EXISTS (
            SELECT 1 FROM message_attachments m
              JOIN messages msg ON msg.id = m.message_id
             WHERE m.sha256 = b.sha256
          )
        ORDER BY b.created_at ASC, b.sha256 ASC`,
    )
    .all(cutoff) as unknown as Array<{
    sha256: string;
    size: number;
    mime_type: string;
    filename: string;
    created_at: number;
    chunk_rows: unknown;
  }>;

  const eligible: OrphanBlob[] = rows.map(row => ({
    sha256: row.sha256,
    size: toNumber(row.size),
    filename: row.filename,
    mimeType: row.mime_type,
    createdAt: toNumber(row.created_at),
    chunkRows: toNumber(row.chunk_rows),
  }));

  return {
    total: toNumber(aggregate?.['n']),
    bytes: toNumber(aggregate?.['bytes']),
    eligible,
    eligibleBlobs: eligible.length,
    eligibleBytes: eligible.reduce((sum, blob) => sum + blob.size, 0),
    eligibleChunkRows: eligible.reduce((sum, blob) => sum + blob.chunkRows, 0),
  };
}

/** Link rows pointing at a message that no longer exists. */
function danglingLinks(): DanglingLink[] {
  const rows = db
    .prepare(
      `SELECT m.message_id, m.sha256, m.part_index
         FROM message_attachments m
        WHERE NOT EXISTS (SELECT 1 FROM messages msg WHERE msg.id = m.message_id)
        ORDER BY m.message_id, m.part_index`,
    )
    .all() as unknown as Array<{message_id: string; sha256: string; part_index: unknown}>;
  return rows.map(row => ({
    messageId: row.message_id,
    sha256: row.sha256,
    partIndex: toNumber(row.part_index),
  }));
}

/** Chunk rows whose content address has no catalog blob. */
function strayChunks(): StrayChunkAddress[] {
  const rows = db
    .prepare(
      `SELECT c.sha256, COUNT(*) AS chunk_rows, COALESCE(SUM(LENGTH(c.bytes)), 0) AS bytes
         FROM attachment_chunks c
        WHERE NOT EXISTS (SELECT 1 FROM attachment_blobs b WHERE b.sha256 = c.sha256)
        GROUP BY c.sha256
        ORDER BY c.sha256`,
    )
    .all() as unknown as Array<{sha256: string; chunk_rows: unknown; bytes: unknown}>;
  return rows.map(row => ({
    sha256: row.sha256,
    chunkRows: toNumber(row.chunk_rows),
    bytes: toNumber(row.bytes),
  }));
}

/**
 * Read-only orphan report: what a GC run would consider and why.
 *
 * Pure reads (the catalog is synchronous), so calling it from a health check or
 * a dry run has no side effects. Call {@link deleteOrphans} to act on it.
 */
export function collectOrphans(options: GcOptions = {}): AttachmentOrphanReport {
  ensureAttachmentSchema();
  const generatedAt = typeof options.now === 'number' ? options.now : Date.now();
  const graceHours = resolveGraceHours(options.graceHours, options.env);
  const cutoff = generatedAt - Math.round(graceHours * HOUR_MS);
  return {
    generatedAt,
    graceHours,
    cutoff,
    counts: catalogCounts(),
    orphans: orphanAggregate(cutoff),
    danglingLinks: danglingLinks(),
    strayChunks: strayChunks(),
  };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Deletes orphaned payload bytes, catalog rows, dangling links and stray chunks.
 *
 * A `dryRun` returns exactly the same {@link AttachmentOrphanReport} and reports
 * the planned counts in `wouldDelete`, but performs no write and never builds a
 * store (so it works even when the backend is unreachable, e.g. r2 from a Node
 * CLI). A real run:
 *
 *   1. deletes `message_attachments` rows whose message row is gone (dead rows;
 *      they would otherwise keep the blobs they point at alive forever);
 *   2. per eligible orphan blob, calls `store.delete(sha)` — which removes the
 *      bytes *and* the catalog row for the configured backend — then clears any
 *      leftover `attachment_chunks` rows and re-deletes the catalog row. The
 *      extra deletes are idempotent and cover "bytes were in sqlite previously"
 *      leftovers after a backend switch;
 *   3. deletes chunk rows that belong to no catalog blob at all.
 *
 * Every per-target failure is recorded in `errors` and does not abort the run;
 * a caller can retry the same command. The returned `report` is the pre-run
 * state, so `wouldDelete - deleted` is precisely the remaining work.
 */
export async function deleteOrphans(options: DeleteOrphansOptions = {}): Promise<AttachmentGcResult> {
  const dryRun = options.dryRun === true;
  const report = collectOrphans(options);
  const wouldDelete: AttachmentGcCounts = {
    blobs: report.orphans.eligibleBlobs,
    bytes: report.orphans.eligibleBytes,
    chunkRows: report.orphans.eligibleChunkRows,
    strayChunkShas: report.strayChunks.length,
    strayChunkRows: report.strayChunks.reduce((sum, chunk) => sum + chunk.chunkRows, 0),
    danglingLinks: report.danglingLinks.length,
  };
  const deleted = zeroCounts();
  const errors: AttachmentGcError[] = [];

  if (dryRun) {
    return {dryRun, graceHours: report.graceHours, cutoff: report.cutoff, report, wouldDelete, deleted, errors};
  }

  let store: AttachmentStore;
  try {
    store = options.store ?? getAttachmentStore(options.env);
  } catch (error) {
    // Without a store the bytes cannot be removed: fail before touching rows so
    // a later retry still has the catalog to work from.
    throw new Error(`cannot open the attachment store for GC: ${errorMessage(error)}`);
  }

  // 1. Dangling links. Delete in one statement; the predicate is the same one
  // collectOrphans() used, so the categories agree exactly.
  try {
    const result = db
      .prepare(
        `DELETE FROM message_attachments
          WHERE NOT EXISTS (SELECT 1 FROM messages msg WHERE msg.id = message_attachments.message_id)`,
      )
      .run();
    deleted.danglingLinks = Number(result.changes);
  } catch (error) {
    errors.push({target: 'message_attachments', message: errorMessage(error)});
  }

  // 2. Eligible orphan payloads. The store owns the bytes for the configured
  // backend; delete() also removes the catalog row, but delete it again (and
  // the chunks) so a non-sqlite backend does not leave sqlite bookkeeping.
  for (const orphan of report.orphans.eligible) {
    try {
      await store.delete(orphan.sha256);
      deleteChunkRows(orphan.sha256);
      deleteBlobMetadata(orphan.sha256);
      deleted.blobs += 1;
      deleted.bytes += orphan.size;
      deleted.chunkRows += orphan.chunkRows;
    } catch (error) {
      errors.push({target: orphan.sha256, message: errorMessage(error)});
    }
  }

  // 3. Chunk rows with no blob at all: crash leftovers, never readable through
  // the catalog, so there is nothing to keep.
  for (const stray of report.strayChunks) {
    try {
      deleteChunkRows(stray.sha256);
      deleted.strayChunkShas += 1;
      deleted.strayChunkRows += stray.chunkRows;
    } catch (error) {
      errors.push({target: stray.sha256, message: errorMessage(error)});
    }
  }

  return {dryRun, graceHours: report.graceHours, cutoff: report.cutoff, report, wouldDelete, deleted, errors};
}

/** Catalog-level stats for the CLI `stats` command. */
export interface AttachmentStoreStats {
  /** Configured backend (`ATTACHMENTS_STORE` / env); never throws. */
  store: string;
  /** Grace period the orphan/eligible split uses. */
  graceHours: number;
  cutoff: number;
  counts: AttachmentCatalogCounts;
  orphans: AttachmentOrphanReport['orphans'];
  danglingLinks: number;
  strayChunks: {addresses: number; rows: number; bytes: number};
}

/**
 * Counts for `pnpm attachments stats`.
 *
 * Read-only and backend-agnostic: it reads the catalog only, so it works for
 * sqlite, fs and r2 alike, and even where the bytes are not reachable from this
 * process (the run reports what the catalog believes, like a health check).
 */
export function attachmentStats(options: GcOptions = {}): AttachmentStoreStats {
  const report = collectOrphans(options);
  const stray = report.strayChunks.reduce(
    (sum, chunk) => ({addresses: sum.addresses + 1, rows: sum.rows + chunk.chunkRows, bytes: sum.bytes + chunk.bytes}),
    {addresses: 0, rows: 0, bytes: 0},
  );
  return {
    store: configuredAttachmentStore(options.env),
    graceHours: report.graceHours,
    cutoff: report.cutoff,
    counts: report.counts,
    orphans: report.orphans,
    danglingLinks: report.danglingLinks.length,
    strayChunks: stray,
  };
}
