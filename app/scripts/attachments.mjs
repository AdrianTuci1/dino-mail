#!/usr/bin/env node
/**
 * Attachment maintenance CLI: orphan GC, backend migration and catalog stats.
 *
 *   pnpm attachments stats   [--db <path>] [--store sqlite|fs|r2] [--attachments-dir <path>] [--grace <hours>] [--json]
 *   pnpm attachments gc      [--db <path>] [--store sqlite|fs|r2] [--attachments-dir <path>] [--grace <hours>] [--dry-run] [--json]
 *   pnpm attachments migrate --to sqlite|fs|r2 [--from sqlite|fs|r2] [--db <path>]
 *                            [--from-dir <path>] [--to-dir <path>] [--dry-run] [--json]
 *
 * The storage layer is TypeScript (`app/src/server/storage/*`), so this script
 * loads it through the `tsx` dev dependency (the same way `pnpm dev` runs the
 * server). Run it from `app/`; the compiled server does not include `scripts/`.
 *
 * ## GC semantics
 *
 * Orphans are catalog payloads (`attachment_blobs`) with no *live*
 * `message_attachments` link — the message row is gone, not just moved to
 * Trash. A payload only becomes eligible once it is older than
 * `ATTACHMENT_GC_GRACE_HOURS` (default 24; override with `--grace H`, `0` makes
 * everything eligible). The grace period protects mail that is still being
 * stored (payload written just before its link row) and recent deletions an
 * operator may want to restore from a backup.
 *
 * A real GC run also removes:
 *   - `message_attachments` rows whose message no longer exists (dead links keep
 *     the payloads they point at alive forever);
 *   - `attachment_chunks` rows that have no catalog blob (a crashed sqlite
 *     writer, or the sqlite half of a switched backend).
 *
 * `--dry-run` reports exactly what would be removed and changes nothing.
 *
 * ## Migration semantics (copy-then-flip)
 *
 * `migrate` copies every catalog payload from one backend to another and
 * re-reads + re-hashes every copy (SHA-256) before counting it as migrated.
 * Missing/corrupt payloads are reported (`missing`/`failed`) and the run exits
 * non-zero; everything else is still copied.
 *
 * Switching backends is deliberately two steps:
 *
 *   1. `pnpm attachments migrate --to fs`  (or `--to sqlite`), while the app can
 *      keep running on the old backend — the catalog is shared, the bytes are
 *      only copied;
 *   2. set `ATTACHMENTS_STORE` (and `ATTACHMENTS_DIR` for fs) to the new backend
 *      and restart. Reads keep working from the raw MIME during the copy.
 *
 * The old backend is NOT pruned by the migration: rolling back is then just a
 * matter of flipping the env var back. Reclaim it by hand after the flip (e.g.
 * `DELETE FROM attachment_chunks` for a sqlite source; the `attachment_blobs`
 * catalog rows must stay — they are the new backend's index).
 *
 * R2 is only reachable inside the Worker (`ATTACHMENTS` binding); the Node CLI
 * migrates sqlite↔fs. Use the HTTP export/import path for a Worker install.
 */

import {existsSync} from 'node:fs';
import path from 'node:path';

const USAGE = `Usage: pnpm attachments <command> [options]

Commands:
  stats      Print blobs/chunks/links/orphans of the attachment catalog.
  gc         Delete orphaned attachment payloads, dangling links and stray chunks.
  migrate    Copy every catalog payload to another backend, SHA-256 verified.

Common options:
  --db <path>                  SQLite file (default: MAIL_DB_PATH or ./data/mail.db)
  --json                       Print the full machine-readable result as JSON
  -h, --help                   This help

stats:
  --store <sqlite|fs|r2>       Attachment backend to report (default: ATTACHMENTS_STORE or sqlite)
  --attachments-dir <path>     fs attachments dir (default: ATTACHMENTS_DIR or ./data/attachments)
  --grace <hours>              Grace period used for the "eligible" split (default: ATTACHMENT_GC_GRACE_HOURS or 24)

gc:
  --dry-run                    Report what would be deleted; change nothing
  --grace <hours>              Minimum age before a payload can be collected (default: ATTACHMENT_GC_GRACE_HOURS or 24)
  --store <sqlite|fs|r2>       Backend holding the bytes (default: ATTACHMENTS_STORE or sqlite)
  --attachments-dir <path>     fs attachments dir (default: ATTACHMENTS_DIR or ./data/attachments)

migrate:
  --to <sqlite|fs|r2>          Target backend (required)
  --from <sqlite|fs|r2>        Source backend (default: ATTACHMENTS_STORE or sqlite)
  --from-dir <path>            ATTACHMENTS_DIR of an fs source
  --to-dir <path>              ATTACHMENTS_DIR of an fs target
  --attachments-dir <path>     Default ATTACHMENTS_DIR for either fs side
  --dry-run                    Read + verify the source, report what would be copied, write nothing

Examples:
  pnpm attachments stats
  pnpm attachments gc --dry-run
  pnpm attachments gc --grace 0
  pnpm attachments migrate --to fs --to-dir /srv/dino-mail/data/attachments
  pnpm attachments migrate --to fs --dry-run

Notes:
  - The app and this CLI share the SQLite catalog: switching backends is
    copy-then-flip (migrate, then set ATTACHMENTS_STORE and restart). The old
    backend is not pruned, so you can roll back by flipping the env var back.
  - A payload is an orphan only when no *live* message links it; mail in Trash
    still links its attachments. The grace period defaults to 24h.
  - R2 cannot be reached from Node (it needs the Worker ATTACHMENTS binding):
    use sqlite/fs in this CLI and the HTTP export for R2.
`;

/** Reads the value that follows a flag; rejects a missing/flag-like value. */
function fail(message) {
  console.error(`attachments: ${message}`);
  process.exit(1);
}

function log(message) {
  console.log(`attachments: ${message}`);
}

/** Human-readable byte size (base-1024 units, one decimal for MB+). */
function formatBytes(bytes) {
  const value = Number(bytes) || 0;
  if (value < 1024) return `${value} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let scaled = value / 1024;
  let unit = 0;
  while (scaled >= 1024 && unit < units.length - 1) {
    scaled /= 1024;
    unit += 1;
  }
  return `${scaled >= 10 ? scaled.toFixed(0) : scaled.toFixed(1)} ${units[unit]}`;
}

/** Rough plural helper for counters. */
function count(n, singular, plural = `${singular}s`) {
  return `${n} ${n === 1 ? singular : plural}`;
}

const STORE_KINDS = ['sqlite', 'fs', 'r2'];
const COMMANDS = ['stats', 'gc', 'migrate'];

function parseArgs(argv) {
  const args = {
    command: null,
    db: process.env.MAIL_DB_PATH ?? './data/mail.db',
    store: process.env.ATTACHMENTS_STORE ?? 'sqlite',
    attachmentsDir: process.env.ATTACHMENTS_DIR,
    grace: undefined,
    dryRun: false,
    json: false,
    from: undefined,
    to: undefined,
    fromDir: undefined,
    toDir: undefined,
  };
  const used = new Set();

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const value = () => {
      const next = argv[index + 1];
      if (next === undefined || next.startsWith('-')) fail(`${arg} needs a value`);
      index += 1;
      return next;
    };
    switch (arg) {
      case '-h':
      case '--help':
        console.log(USAGE);
        process.exit(0);
        break;
      case '--db':
        used.add('db');
        args.db = value();
        break;
      case '--store':
        used.add('store');
        args.store = value();
        break;
      case '--attachments-dir':
        used.add('attachments-dir');
        args.attachmentsDir = value();
        break;
      case '--grace':
        used.add('grace');
        args.grace = Number(value());
        break;
      case '--dry-run':
        used.add('dry-run');
        args.dryRun = true;
        break;
      case '--json':
        used.add('json');
        args.json = true;
        break;
      case '--from':
        used.add('from');
        args.from = value();
        break;
      case '--to':
        used.add('to');
        args.to = value();
        break;
      case '--from-dir':
        used.add('from-dir');
        args.fromDir = value();
        break;
      case '--to-dir':
        used.add('to-dir');
        args.toDir = value();
        break;
      default:
        if (arg.startsWith('-')) fail(`unknown argument "${arg}" (try --help)`);
        if (args.command !== null) fail(`unexpected argument "${arg}"`);
        args.command = arg;
    }
  }

  if (args.command === null) {
    console.error(USAGE);
    fail('missing command (expected stats, gc or migrate)');
  }
  if (!COMMANDS.includes(args.command)) {
    fail(`unknown command "${args.command}" (expected ${COMMANDS.join(', ')})`);
  }
  if (!STORE_KINDS.includes(args.store)) {
    fail(`--store must be ${STORE_KINDS.join('|')} (got "${args.store}")`);
  }
  if (args.grace !== undefined && (!Number.isFinite(args.grace) || args.grace < 0)) {
    fail('--grace must be a non-negative number of hours');
  }

  if (args.command === 'migrate') {
    // Source defaults to the configured backend, like every other command.
    if (args.from === undefined) args.from = process.env.ATTACHMENTS_STORE ?? 'sqlite';
    if (!STORE_KINDS.includes(args.from)) {
      fail(`--from must be ${STORE_KINDS.join('|')} (got "${args.from ?? ''}")`);
    }
    if (!STORE_KINDS.includes(args.to ?? '')) {
      if (args.to === undefined) fail('migrate needs --to <sqlite|fs|r2>');
      fail(`--to must be ${STORE_KINDS.join('|')} (got "${args.to}")`);
    }
    for (const flag of used) {
      if (!['db', 'from', 'to', 'from-dir', 'to-dir', 'attachments-dir', 'dry-run', 'json'].includes(flag)) {
        fail(`--${flag} is not valid for "migrate" (see --help)`);
      }
    }
  } else {
    for (const flag of used) {
      if (!['db', 'store', 'attachments-dir', 'grace', 'dry-run', 'json'].includes(flag)) {
        fail(`--${flag} is not valid for "${args.command}" (see --help)`);
      }
    }
    if (args.command === 'stats' && args.dryRun) {
      fail('stats is read-only already; --dry-run is only valid for gc and migrate');
    }
  }
  return args;
}

/**
 * Loads the TypeScript storage layer through tsx.
 *
 * The DB path/backend env must be set BEFORE the import: `mail/db.ts` binds
 * `MAIL_DB_PATH` at module load. `PRAGMA busy_timeout` lets the CLI work next
 * to a running app (WAL), where writers queue instead of failing with
 * SQLITE_BUSY.
 */
async function loadStorage() {
  let tsx;
  try {
    tsx = await import('tsx/esm/api');
  } catch {
    fail(
      'the storage layer is TypeScript and needs the `tsx` dev dependency; ' +
        'run `pnpm install` in app/ first',
    );
  }
  const tsImport = tsx.tsImport;
  const dbPath = path.resolve(process.env.MAIL_DB_PATH);
  const storage = {
    db: await tsImport(new URL('../src/server/mail/db.ts', import.meta.url).href, import.meta.url),
    gc: await tsImport(new URL('../src/server/storage/gc.ts', import.meta.url).href, import.meta.url),
    migrate: await tsImport(new URL('../src/server/storage/migrate.ts', import.meta.url).href, import.meta.url),
  };
  storage.db.db.exec('PRAGMA busy_timeout = 5000');
  storage.dbPath = dbPath;
  return storage;
}

function printStats(stats) {
  log(`store    ${stats.store}`);
  log(
    `catalog  ${count(stats.counts.blobs, 'blob')}, ${count(stats.counts.chunks, 'chunk row')}, ` +
      `${count(stats.counts.links, 'link')}, ${count(stats.counts.messages, 'message')}`,
  );
  log(
    `orphans  ${count(stats.orphans.total, 'blob')} (${formatBytes(stats.orphans.bytes)}) with no live link; ` +
      `${stats.orphans.eligibleBlobs} eligible after ${stats.graceHours}h grace ` +
      `(${formatBytes(stats.orphans.eligibleBytes)}, ${count(stats.orphans.eligibleChunkRows, 'chunk row')})`,
  );
  log(`dead     ${count(stats.danglingLinks, 'link')} whose message no longer exists`);
  log(
    `stray    ${count(stats.strayChunks.rows, 'chunk row')} across ` +
      `${count(stats.strayChunks.addresses, 'content address', 'content addresses')} (${formatBytes(stats.strayChunks.bytes)})`,
  );
}

function printGc(result) {
  const mode = result.dryRun ? 'dry run' : 'live run';
  log(`store    ${process.env.ATTACHMENTS_STORE ?? 'sqlite'}${result.dryRun ? ' (dry run: no store opened)' : ''}`);
  log(`grace    ${result.graceHours}h (cutoff ${new Date(result.cutoff).toISOString()}), ${mode}`);
  const {counts} = result.report;
  log(
    `catalog  ${count(counts.blobs, 'blob')}, ${count(counts.chunks, 'chunk row')}, ` +
      `${count(counts.links, 'link')}, ${count(counts.messages, 'message')}`,
  );
  const would = result.wouldDelete;
  log(
    `plan     ${count(would.blobs, 'orphan blob')} (${formatBytes(would.bytes)}, ${count(would.chunkRows, 'chunk row')}), ` +
      `${count(would.danglingLinks, 'dead link')}, ${count(would.strayChunkShas, 'stray address', 'stray addresses')} ` +
      `(${count(would.strayChunkRows, 'chunk row')})`,
  );
  if (result.dryRun) {
    log('result   dry run: nothing was deleted');
    return;
  }
  const done = result.deleted;
  log(
    `deleted  ${count(done.blobs, 'blob')} (${formatBytes(done.bytes)}, ${count(done.chunkRows, 'chunk row')}), ` +
      `${count(done.danglingLinks, 'dead link')}, ${count(done.strayChunkShas, 'stray address', 'stray addresses')} ` +
      `(${count(done.strayChunkRows, 'chunk row')})`,
  );
  if (result.errors.length > 0) {
    for (const error of result.errors) log(`error    ${error.target}: ${error.message}`);
  }
}

async function runGc(storage, args, dryRun) {
  const result = await storage.gc.deleteOrphans({
    dryRun,
    ...(args.grace !== undefined ? {graceHours: args.grace} : {}),
  });
  if (args.json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    printGc(result);
  }
  if (result.errors.length > 0) fail(`${result.errors.length} deletion(s) failed; re-run to retry`);
  return 0;
}

async function runStats(storage, args) {
  const stats = storage.gc.attachmentStats(args.grace !== undefined ? {graceHours: args.grace} : {});
  if (args.json) {
    console.log(JSON.stringify(stats, null, 2));
  } else {
    printStats(stats);
  }
  return 0;
}

async function runMigrate(storage, args) {
  let lastReported = 0;
  const result = await storage.migrate.migrateAttachments({
    from: args.from,
    to: args.to,
    dryRun: args.dryRun,
    ...(args.fromDir !== undefined ? {fromDir: path.resolve(args.fromDir)} : {}),
    ...(args.toDir !== undefined ? {toDir: path.resolve(args.toDir)} : {}),
    onProgress: progress => {
      // Keep the output readable on a big catalog: a line every 25 payloads and
      // on the last one (the summary below always has the exact counts).
      if (args.json) return;
      const shouldReport =
        progress.index === 1 || progress.index === progress.total || progress.index - lastReported >= 25;
      if (!shouldReport) return;
      lastReported = progress.index;
      log(
        `${progress.status.padEnd(14)} ${progress.index}/${progress.total} ${progress.sha256.slice(0, 12)}… ` +
          `(${formatBytes(progress.size)})`,
      );
    },
  });
  if (args.json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    log(`migrate  ${result.from} -> ${result.to}${result.dryRun ? ' (dry run)' : ''}`);
    log(`catalog  ${count(result.total, 'payload')} (${formatBytes(result.bytes)})`);
    if (result.dryRun) {
      log(
        `result   dry run: ${count(result.wouldCopy, 'payload')} would be copied (${formatBytes(result.wouldCopyBytes)}), ` +
          `${count(result.alreadyPresent, 'payload')} already present (${count(result.verified, 'payload')} byte-verified), ` +
          `${count(result.missing.length, 'payload')} missing, ${count(result.failed.length, 'payload')} failed; nothing was written`,
      );
    } else {
      log(
        `result   ${count(result.copied, 'payload')} copied (${formatBytes(result.copiedBytes)}), ` +
          `${count(result.alreadyPresent, 'payload')} already present, ` +
          `${count(result.verified, 'payload')} byte-verified, ` +
          `${count(result.missing.length, 'payload')} missing, ${count(result.failed.length, 'payload')} failed`,
      );
    }
    for (const failure of [...result.missing, ...result.failed]) {
      const hint =
        failure.reason === 'target_verify_failed'
          ? ' (delete the target payload and re-run; the source is intact)'
          : '';
      log(
        `problem  ${failure.sha256} (${failure.filename}, ${formatBytes(failure.size)}): ` +
          `${failure.reason}: ${failure.detail}${hint}`,
      );
    }
    if (!result.dryRun && result.failed.length === 0 && result.missing.length === 0) {
      log('next     set ATTACHMENTS_STORE' + (String(result.to).startsWith('fs') ? ' and ATTACHMENTS_DIR' : '') +
        ' to the new backend, then restart (the old backend is kept for rollback)');
    }
  }
  if (result.missing.length > 0 || result.failed.length > 0) {
    fail(
      `${result.missing.length} payload(s) missing in the source and ${result.failed.length} failed; ` +
        'every other payload was copied and verified',
    );
  }
  return 0;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));

  // Resolve the DB path and backend env BEFORE importing the storage layer.
  process.env.MAIL_DB_PATH = path.resolve(args.db);
  if (args.command !== 'migrate') {
    process.env.ATTACHMENTS_STORE = args.store;
    if (args.attachmentsDir !== undefined) {
      process.env.ATTACHMENTS_DIR = path.resolve(args.attachmentsDir);
    }
  } else if (args.attachmentsDir !== undefined) {
    // Default for an fs side that has no explicit --from-dir/--to-dir.
    process.env.ATTACHMENTS_DIR = path.resolve(args.attachmentsDir);
  }

  // Never create an empty database (and a seeded account) by mistyping --db.
  if (!existsSync(process.env.MAIL_DB_PATH)) {
    fail(`database not found: ${process.env.MAIL_DB_PATH} (pass --db <path> or set MAIL_DB_PATH)`);
  }

  const storage = await loadStorage();
  if (!args.json && args.command !== 'stats') log(`database ${storage.dbPath}`);

  switch (args.command) {
    case 'stats':
      return runStats(storage, args);
    case 'gc':
      return runGc(storage, args, args.dryRun);
    case 'migrate':
      return runMigrate(storage, args);
    default:
      fail(`unknown command "${args.command}"`);
  }
}

try {
  await main();
} catch (error) {
  fail(error instanceof Error ? error.message : String(error));
}
