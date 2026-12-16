/**
 * Settings → Backup: read-only visibility into the host's encrypted daily
 * backups, owner-only archive downloads, and on-demand backup requests.
 *
 * This is the API behind the owner-only **Backup** view in Settings. It is
 * layered on top of the existing full-install export (`GET /api/admin/backup`,
 * `storage/backup-routes.ts`) and restore (`POST /api/admin/restore`,
 * `storage/restore-routes.ts`), which are unchanged.
 *
 * Three host resources are read from the environment (see `env.ts`):
 *
 *   BACKUP_DIR          encrypted archives (`morrow-backup-<UTC>.tar.gz.enc`
 *                       or the VPS `dino-mail-backup-<UTC>.tar.gz.enc`), mounted
 *                       read-only into the app container. Default
 *                       `/var/backups/morrow`; the VPS installer sets
 *                       `/var/backups/dino-mail`.
 *   BACKUP_CONTROL_DIR  on-demand trigger protocol directory, mounted
 *                       read-write. Default `/run/morrow-backup`.
 *   BACKUP_KEY_PATH     display-only escrow path (`/etc/morrow/backup.key` or
 *                       `/etc/dino-mail/backup.key`). The key itself is never
 *                       opened, read or returned by this module.
 *
 * On-demand protocol (implemented host-side by `deploy/…/backup-trigger.sh`,
 * run from cron every minute; the app never runs the backup itself):
 *
 *   1. `POST /api/admin/backup/run` writes `.request.tmp` then atomically
 *      renames it to `request.json`:
 *        {"id":"<uuid>","requestedAt":"<ISO>","requestedBy":"<account email>"}
 *   2. The host trigger removes `request.json` and writes `status.json`
 *      `{"id","state":"running","startedAt":…}`, runs the backup, then writes
 *      `status.json` `{"id","state":"done"|"error","startedAt","finishedAt",
 *      "file":"<archive>"|null,"error":null|"…"}` atomically.
 *   3. The app only reads `status.json`; it never writes or deletes it.
 *
 * The app also never writes into `BACKUP_DIR` (it is mounted read-only) and
 * never creates either host directory: missing mounts are reported, not fixed.
 *
 * Archive names accepted for listing and download are exactly
 * `^(morrow|dino-mail)-backup-\d{8}T\d{6}Z\.tar\.gz\.enc$` and only regular
 * files inside `BACKUP_DIR` (symlinks, directories and stray names are ignored;
 * request paths are never joined onto the directory without that check).
 *
 * Workers: there is no mounted filesystem, so every route branches on
 * `runtimeName(c.env)` before touching `node:fs` (the module still imports it
 * so the shared bundle builds; `worker/fs.ts` shims the calls). `GET status`
 * answers `{available:false, runtime:'workers', …}` with an explanation in
 * `warnings`; download and trigger answer `503 backup_unavailable` /
 * `backup_trigger_unavailable`.
 *
 * Security: every route is owner-only (`requireRole('backup.manage')`; an
 * `admin` gets 403 and an anonymous caller 401), matching the full-install
 * export/restore. Archive downloads are `application/octet-stream` +
 * `Content-Disposition: attachment` + `Cache-Control: private, no-store` +
 * `nosniff` and stream from disk without buffering. The on-demand trigger is
 * rate-limited in memory (one request per account per 30 s, `429` +
 * `Retry-After`); `POST` is cookie-authenticated and JSON-only via the shared
 * CSRF middleware.
 *
 * See docs/settings.md "Backup" and docs/storage.md "Settings → Backup".
 */

import {randomUUID} from 'node:crypto';
import {
  accessSync,
  constants as fsConstants,
  createReadStream,
  lstatSync,
  readFileSync,
  readdirSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import {join} from 'node:path';
import {Hono} from 'hono';
import {readEnv, runtimeName, type AppEnv} from '../env.js';
import {requireRole, type AppVariables} from '../roles.js';
import {byteStream} from './streams.js';

type BackupViewEnv = {Bindings: AppEnv; Variables: AppVariables};

export const backupViewRoutes = new Hono<BackupViewEnv>();

// ---------------------------------------------------------------------------
// Defaults / constants (overridable through AppEnv; see env.ts)
// ---------------------------------------------------------------------------

export const DEFAULT_BACKUP_DIR = '/var/backups/morrow';
export const DEFAULT_BACKUP_KEY_PATH = '/etc/morrow/backup.key';
export const DEFAULT_BACKUP_CONTROL_DIR = '/run/morrow-backup';
export const DEFAULT_BACKUP_SCHEDULE = 'daily at 03:17 server time';
export const DEFAULT_BACKUP_ARCHIVES_KEEP = 14;

/** Newest archives returned in `archives`; `count`/`totalBytes` cover all. */
export const BACKUP_LIST_LIMIT = 20;
/** `Latest backup is older than 26 hours.` threshold (daily cron + slack). */
export const BACKUP_STALE_HOURS = 26;
export const BACKUP_STALE_SECONDS = BACKUP_STALE_HOURS * 60 * 60;
/** In-memory on-demand cooldown per owner account. */
export const BACKUP_RUN_COOLDOWN_MS = 30_000;

/**
 * Exact archive file names the host backup scripts produce:
 * `morrow-backup-YYYYMMDDTHHMMSSZ.tar.gz.enc` (production swarm) and
 * `dino-mail-backup-YYYYMMDDTHHMMSSZ.tar.gz.enc` (VPS installer).
 */
export const BACKUP_ARCHIVE_PATTERN =
  /^(?:morrow|dino-mail)-backup-\d{8}T\d{6}Z\.tar\.gz\.enc$/;

export const WORKERS_BACKUP_WARNING =
  'Automatic encrypted backups live on the Node/VPS host, not on Cloudflare Workers. ' +
  'Use the portable NDJSON export below instead.';

export function isBackupArchiveName(value: string): boolean {
  return BACKUP_ARCHIVE_PATTERN.test(value);
}

export function backupDir(env: AppEnv | undefined): string {
  return readEnv(env, 'BACKUP_DIR') ?? DEFAULT_BACKUP_DIR;
}

export function backupKeyPath(env: AppEnv | undefined): string {
  return readEnv(env, 'BACKUP_KEY_PATH') ?? DEFAULT_BACKUP_KEY_PATH;
}

export function backupControlDir(env: AppEnv | undefined): string {
  return readEnv(env, 'BACKUP_CONTROL_DIR') ?? DEFAULT_BACKUP_CONTROL_DIR;
}

export function backupSchedule(env: AppEnv | undefined): string {
  return readEnv(env, 'BACKUP_SCHEDULE') ?? DEFAULT_BACKUP_SCHEDULE;
}

/** `BACKUP_ARCHIVES_KEEP` is display-only; invalid/negative values fall back to 14. */
export function backupArchivesKeep(env: AppEnv | undefined): number {
  const raw = readEnv(env, 'BACKUP_ARCHIVES_KEEP');
  if (raw === undefined) return DEFAULT_BACKUP_ARCHIVES_KEEP;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0) return DEFAULT_BACKUP_ARCHIVES_KEEP;
  return Math.floor(parsed);
}

// ---------------------------------------------------------------------------
// Response shapes (mirrored by app/src/client/settings-api.ts)
// ---------------------------------------------------------------------------

export interface BackupArchiveRow {
  name: string;
  size: number;
  /** ISO timestamp: the UTC stamp in the archive name (fallback: file mtime). */
  createdAt: string;
  ageSeconds: number;
}

export type BackupRequestStateName = 'idle' | 'pending' | 'running' | 'done' | 'error';

export interface BackupRequestView {
  state: BackupRequestStateName;
  id?: string;
  file?: string | null;
  error?: string | null;
  /** ISO timestamp: requestedAt (pending), startedAt (running) or finishedAt. */
  at?: string | null;
}

export interface BackupStatusView {
  available: boolean;
  runtime: 'node' | 'workers';
  dir: string | null;
  keyPath: string;
  schedule: string;
  keep: number;
  triggerAvailable: boolean;
  latest: BackupArchiveRow | null;
  archives: BackupArchiveRow[];
  count: number;
  totalBytes: number;
  request: BackupRequestView;
  warnings: string[];
}

// ---------------------------------------------------------------------------
// Filesystem probes (Node only; every caller guards on runtimeName first)
// ---------------------------------------------------------------------------

interface DirectoryState {
  exists: boolean;
  directory: boolean;
  readable: boolean;
  writable: boolean;
}

/**
 * Stats + access check for a host-mounted directory. Never creates anything:
 * a missing mount is reported (`available:false` / `triggerAvailable:false`)
 * so the operator sees the misconfiguration instead of an empty directory.
 */
function inspectDirectory(
  directory: string,
  options: {readable?: boolean; writable?: boolean} = {},
): DirectoryState {
  const state: DirectoryState = {
    exists: false,
    directory: false,
    readable: false,
    writable: false,
  };
  try {
    state.directory = statSync(directory).isDirectory();
    state.exists = true;
  } catch {
    return state;
  }
  if (!state.directory) return state;
  if (options.readable) {
    try {
      accessSync(directory, fsConstants.R_OK | fsConstants.X_OK);
      state.readable = true;
    } catch {
      // Reported through `available:false` + a warning.
    }
  }
  if (options.writable) {
    try {
      accessSync(directory, fsConstants.W_OK | fsConstants.X_OK);
      state.writable = true;
    } catch {
      // Reported through `triggerAvailable:false` + a warning.
    }
  }
  return state;
}

function isMissingFileError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const code = (error as {code?: unknown}).code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

function errorMessage(error: unknown): string {
  if (error instanceof Error && error.message.length > 0) return error.message;
  return String(error);
}

// ---------------------------------------------------------------------------
// Archive listing
// ---------------------------------------------------------------------------

/** UTC timestamp encoded in an archive name (`YYYYMMDDTHHMMSSZ`), in epoch ms. */
export function archiveStampMs(name: string): number | null {
  const match = /-backup-(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z\.tar\.gz\.enc$/.exec(name);
  if (!match) return null;
  const [, year, month, day, hour, minute, second] = match;
  const parsed = Date.parse(`${year}-${month}-${day}T${hour}:${minute}:${second}Z`);
  return Number.isFinite(parsed) ? parsed : null;
}

interface ArchiveScan {
  archives: BackupArchiveRow[];
  count: number;
  totalBytes: number;
  latest: BackupArchiveRow | null;
}

/**
 * Lists the backup directory: only regular files whose names match
 * `BACKUP_ARCHIVE_PATTERN`. `createdAt` comes from the UTC stamp in the name
 * (the host scripts rotate by the same stamp; the file mtime is only a
 * fallback when the name cannot be parsed). Newest first, at most
 * `BACKUP_LIST_LIMIT` rows returned, while `count`/`totalBytes` cover all.
 */
function scanArchives(directory: string, now: number): ArchiveScan {
  const names = readdirSync(directory);
  const rows: BackupArchiveRow[] = [];
  let totalBytes = 0;
  for (const name of names) {
    if (!isBackupArchiveName(name)) continue;
    let stats;
    try {
      // lstat: a symlink is not a regular archive file, even if it points at one.
      stats = lstatSync(join(directory, name));
    } catch {
      continue;
    }
    if (!stats.isFile()) continue;
    const stamp = archiveStampMs(name);
    const mtime = Number.isFinite(stats.mtimeMs) ? stats.mtimeMs : now;
    const createdMs = stamp ?? mtime;
    rows.push({
      name,
      size: stats.size,
      createdAt: new Date(createdMs).toISOString(),
      ageSeconds: Math.max(0, Math.floor((now - createdMs) / 1000)),
    });
    totalBytes += stats.size;
  }
  rows.sort((left, right) => {
    const byTime = Date.parse(right.createdAt) - Date.parse(left.createdAt);
    return byTime !== 0 ? byTime : right.name.localeCompare(left.name);
  });
  return {
    archives: rows.slice(0, BACKUP_LIST_LIMIT),
    count: rows.length,
    totalBytes,
    latest: rows[0] ?? null,
  };
}

// ---------------------------------------------------------------------------
// On-demand request/status protocol (read side)
// ---------------------------------------------------------------------------

interface JsonFileRead {
  /** The file exists and was read (even if its JSON did not parse). */
  present: boolean;
  value: unknown;
  /** Read or parse failure; null when absent or valid. */
  error: string | null;
}

function readJsonFile(filePath: string): JsonFileRead {
  let text: string;
  try {
    text = readFileSync(filePath, 'utf8');
  } catch (error) {
    // Unreadable (EACCES) is not "pending": report it as an error, not a request.
    if (isMissingFileError(error)) return {present: false, value: null, error: null};
    return {present: false, value: null, error: errorMessage(error)};
  }
  try {
    const value: unknown = JSON.parse(text);
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
      return {present: true, value: null, error: 'expected a JSON object'};
    }
    return {present: true, value, error: null};
  } catch {
    return {present: true, value: null, error: 'invalid JSON'};
  }
}

interface HostRequest {
  id: string | null;
  requestedAt: string | null;
}

function parseHostRequest(value: unknown): HostRequest {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return {id: null, requestedAt: null};
  }
  const record = value as Record<string, unknown>;
  const id = typeof record.id === 'string' && record.id.trim().length > 0 ? record.id.trim() : null;
  const requestedAt =
    typeof record.requestedAt === 'string' && record.requestedAt.trim().length > 0
      ? record.requestedAt.trim()
      : null;
  return {id, requestedAt};
}

interface HostStatus {
  state: 'running' | 'done' | 'error';
  id: string;
  startedAt: string | null;
  finishedAt: string | null;
  file: string | null;
  error: string | null;
}

/**
 * `status.json` `file` is written by the host trigger (it currently reports the
 * full archive path, e.g. `/var/backups/morrow/morrow-backup-….tar.gz.enc`).
 * Accept both that and a bare file name; expose the archive name so the UI can
 * match it against the listed archives.
 */
export function normalizeHostArchiveFile(raw: string): string | null {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;
  const base = trimmed.split(/[\\/]/).filter(part => part.length > 0).pop() ?? '';
  if (isBackupArchiveName(base)) return base;
  // Unknown shape: keep a bounded value for diagnostics, never a path join.
  return trimmed.length <= 200 ? trimmed : trimmed.slice(0, 200);
}

function parseHostStatus(value: unknown): HostStatus | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const state = record.state;
  if (state !== 'running' && state !== 'done' && state !== 'error') return null;
  const stringOrNull = (candidate: unknown): string | null =>
    typeof candidate === 'string' && candidate.trim().length > 0 ? candidate.trim() : null;
  return {
    state,
    id: typeof record.id === 'string' ? record.id.trim() : '',
    startedAt: stringOrNull(record.startedAt),
    finishedAt: stringOrNull(record.finishedAt),
    file: typeof record.file === 'string' ? normalizeHostArchiveFile(record.file) : null,
    error: stringOrNull(record.error),
  };
}

function requestFromHostStatus(status: HostStatus): BackupRequestView {
  const id = status.id.length > 0 ? {id: status.id} : {};
  if (status.state === 'done') {
    return {
      state: 'done',
      ...id,
      file: status.file,
      error: null,
      at: status.finishedAt ?? status.startedAt,
    };
  }
  if (status.state === 'error') {
    return {
      state: 'error',
      ...id,
      file: null,
      error: status.error ?? 'The host backup trigger failed.',
      at: status.finishedAt ?? status.startedAt,
    };
  }
  return {
    state: 'running',
    ...id,
    file: status.file,
    at: status.startedAt,
  };
}

/**
 * The in-flight / last-run state, following the host protocol:
 *
 *   - `request.json` present and no `status.json` for the same id → `pending`
 *     (the trigger runs within a minute);
 *   - `request.json` present and `status.json` matches its id → that status
 *     (`running` / `done` / `error`), covering the race where a finished
 *     status has not yet been matched with a removed request;
 *   - no `request.json`: the latest `status.json` is exposed as the last run
 *     (`running` / `done` / `error`), or `idle` when there is none.
 */
function readRequestView(controlDirectory: string, warnings: string[]): BackupRequestView {
  const requestRead = readJsonFile(join(controlDirectory, 'request.json'));
  const statusRead = readJsonFile(join(controlDirectory, 'status.json'));

  if (requestRead.error) warnings.push('The backup request file could not be read.');
  if (statusRead.error) warnings.push('The backup status file could not be read.');

  const request = parseHostRequest(requestRead.value);
  const status = parseHostStatus(statusRead.value);
  if (statusRead.present && statusRead.error === null && status === null) {
    warnings.push('The backup status file has an unexpected shape.');
  }

  if (requestRead.present) {
    if (status && request.id !== null && status.id === request.id) {
      return requestFromHostStatus(status);
    }
    return {
      state: 'pending',
      ...(request.id !== null ? {id: request.id} : {}),
      at: request.requestedAt,
    };
  }
  if (status) return requestFromHostStatus(status);
  return {state: 'idle'};
}

// ---------------------------------------------------------------------------
// In-memory rate limit for POST /api/admin/backup/run
// ---------------------------------------------------------------------------

/** Owner account (email) → epoch ms of the last accepted on-demand request. */
const lastRunByAccount = new Map<string, number>();

function pruneRunLimit(now: number): void {
  const cutoff = now - BACKUP_RUN_COOLDOWN_MS * 2;
  for (const [account, at] of lastRunByAccount) {
    if (at < cutoff) lastRunByAccount.delete(account);
  }
}

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

const NO_STORE = {'cache-control': 'private, no-store'};

function workersStatus(env: AppEnv | undefined): BackupStatusView {
  return {
    available: false,
    runtime: 'workers',
    dir: null,
    keyPath: backupKeyPath(env),
    schedule: backupSchedule(env),
    keep: backupArchivesKeep(env),
    triggerAvailable: false,
    latest: null,
    archives: [],
    count: 0,
    totalBytes: 0,
    request: {state: 'idle'},
    warnings: [WORKERS_BACKUP_WARNING],
  };
}

/** Streams a file from disk as a web `ReadableStream` without buffering it. */
async function* fileChunks(filePath: string): AsyncGenerator<Uint8Array> {
  const stream = createReadStream(filePath);
  try {
    for await (const chunk of stream) {
      const bytes = chunk instanceof Uint8Array ? chunk : new TextEncoder().encode(String(chunk));
      if (bytes.byteLength > 0) yield bytes;
    }
  } finally {
    stream.destroy();
  }
}

// ---------------------------------------------------------------------------
// GET /api/admin/backup/status — owner-only snapshot for the Settings view
// ---------------------------------------------------------------------------

backupViewRoutes.get('/api/admin/backup/status', requireRole('backup.manage'), c => {
  const runtime = runtimeName(c.env);
  if (runtime === 'workers') {
    return c.json(workersStatus(c.env), 200, NO_STORE);
  }

  const now = Date.now();
  const directory = backupDir(c.env);
  const controlDirectory = backupControlDir(c.env);
  const warnings: string[] = [];

  // --- backup archives directory (read-only mount) -------------------------
  const dirState = inspectDirectory(directory, {readable: true});
  let available = dirState.directory && dirState.readable;
  let scan: ArchiveScan = {archives: [], count: 0, totalBytes: 0, latest: null};
  if (!dirState.exists) {
    warnings.push(
      `Backup directory ${directory} is not mounted; automatic backups are not visible until BACKUP_DIR exists.`,
    );
  } else if (!dirState.directory) {
    warnings.push(`Backup directory ${directory} is not a directory.`);
  } else if (!dirState.readable) {
    warnings.push(`Backup directory ${directory} is not readable by the app.`);
  } else {
    try {
      scan = scanArchives(directory, now);
      if (scan.count === 0) {
        warnings.push('No automatic backups found yet.');
      } else if (scan.latest && scan.latest.ageSeconds > BACKUP_STALE_SECONDS) {
        warnings.push(`Latest backup is older than ${BACKUP_STALE_HOURS} hours.`);
      }
    } catch (error) {
      available = false;
      warnings.push(`Could not read the backup directory ${directory}: ${errorMessage(error)}`);
    }
  }

  // --- on-demand trigger control directory (read-write mount) --------------
  const controlState = inspectDirectory(controlDirectory, {readable: true, writable: true});
  const triggerAvailable = controlState.directory && controlState.writable;
  if (!triggerAvailable) {
    warnings.push(
      'On-demand backups are unavailable: the trigger control directory is not mounted or not writable.',
    );
  }
  let request: BackupRequestView = {state: 'idle'};
  try {
    request = readRequestView(controlDirectory, warnings);
  } catch (error) {
    warnings.push(`Could not read the backup trigger state: ${errorMessage(error)}`);
  }

  const status: BackupStatusView = {
    available,
    runtime: 'node',
    dir: directory,
    keyPath: backupKeyPath(c.env),
    schedule: backupSchedule(c.env),
    keep: backupArchivesKeep(c.env),
    triggerAvailable,
    latest: scan.latest,
    archives: scan.archives,
    count: scan.count,
    totalBytes: scan.totalBytes,
    request,
    warnings,
  };
  return c.json(status, 200, NO_STORE);
});

// ---------------------------------------------------------------------------
// GET /api/admin/backup/archives/:name — owner-only encrypted archive download
// ---------------------------------------------------------------------------

backupViewRoutes.get('/api/admin/backup/archives/:name', requireRole('backup.manage'), c => {
  const name = c.req.param('name') ?? '';
  // Reject traversal/odd names before touching the filesystem; only the exact
  // host archive naming scheme can ever be joined onto BACKUP_DIR.
  if (!isBackupArchiveName(name)) {
    return c.json({error: 'not_found'}, 404, NO_STORE);
  }
  if (runtimeName(c.env) === 'workers') {
    return c.json(
      {
        error: 'backup_unavailable',
        message: 'Backup archives are not available on Cloudflare Workers. Use the portable NDJSON export instead.',
      },
      503,
      NO_STORE,
    );
  }

  const directory = backupDir(c.env);
  const dirState = inspectDirectory(directory, {readable: true});
  if (!dirState.directory || !dirState.readable) {
    return c.json(
      {
        error: 'backup_unavailable',
        message: `Backup archives are unavailable: ${directory} is not mounted or not readable.`,
      },
      503,
      NO_STORE,
    );
  }

  const filePath = join(directory, name);
  let stats;
  try {
    // Regular file only: a symlink or a directory answered by the same name is 404.
    stats = lstatSync(filePath);
  } catch {
    return c.json({error: 'not_found'}, 404, NO_STORE);
  }
  if (!stats.isFile()) {
    return c.json({error: 'not_found'}, 404, NO_STORE);
  }

  return c.body(byteStream(fileChunks(filePath)), 200, {
    'content-type': 'application/octet-stream',
    'content-disposition': `attachment; filename="${name}"`,
    'cache-control': 'private, no-store',
    'x-content-type-options': 'nosniff',
    'content-length': String(stats.size),
  });
});

// ---------------------------------------------------------------------------
// POST /api/admin/backup/run — owner-only on-demand request (202 Accepted)
// ---------------------------------------------------------------------------

backupViewRoutes.post('/api/admin/backup/run', requireRole('backup.manage'), c => {
  if (runtimeName(c.env) === 'workers') {
    return c.json(
      {
        error: 'backup_trigger_unavailable',
        message: 'On-demand backups are not available on Cloudflare Workers. Use the portable NDJSON export instead.',
      },
      503,
      NO_STORE,
    );
  }

  const controlDirectory = backupControlDir(c.env);
  const controlState = inspectDirectory(controlDirectory, {readable: true, writable: true});
  if (!controlState.directory || !controlState.writable) {
    return c.json(
      {
        error: 'backup_trigger_unavailable',
        message: `On-demand backups are unavailable: the trigger control directory (${controlDirectory}) is not mounted or not writable.`,
      },
      503,
      NO_STORE,
    );
  }

  const now = Date.now();
  const requestedBy = c.get('email') || 'owner';
  const rateKey = requestedBy;
  pruneRunLimit(now);
  const lastAccepted = lastRunByAccount.get(rateKey);
  if (lastAccepted !== undefined && now - lastAccepted < BACKUP_RUN_COOLDOWN_MS) {
    const retryAfter = Math.max(1, Math.ceil((BACKUP_RUN_COOLDOWN_MS - (now - lastAccepted)) / 1000));
    return c.json(
      {
        error: 'rate_limited',
        message: `A backup was requested recently. Try again in ${retryAfter} second${retryAfter === 1 ? '' : 's'}.`,
        retryAfterSeconds: retryAfter,
      },
      429,
      {...NO_STORE, 'retry-after': String(retryAfter)},
    );
  }

  const requestPath = join(controlDirectory, 'request.json');
  // Do not overwrite a request another owner already queued for the host trigger.
  let requestWaiting = false;
  try {
    requestWaiting = statSync(requestPath).isFile();
  } catch {
    // No queued request (ENOENT) or unreadable entry: the atomic write below decides.
  }
  if (requestWaiting) {
    return c.json(
      {
        error: 'backup_already_pending',
        message: 'A backup request is already waiting for the host trigger; it starts within a minute.',
      },
      409,
      NO_STORE,
    );
  }

  const id = randomUUID();
  const requestedAt = new Date(now).toISOString();
  const tmpPath = join(controlDirectory, '.request.tmp');
  try {
    // Write `.request.tmp` then rename atomically so the host trigger never
    // observes a half-written request.json.
    writeFileSync(tmpPath, `${JSON.stringify({id, requestedAt, requestedBy})}\n`, {
      encoding: 'utf8',
      mode: 0o600,
    });
    renameSync(tmpPath, requestPath);
  } catch (error) {
    try {
      unlinkSync(tmpPath);
    } catch {
      // Nothing to clean up.
    }
    return c.json(
      {
        error: 'backup_trigger_unavailable',
        message: `Could not queue the backup request in ${controlDirectory}: ${errorMessage(error)}`,
      },
      503,
      NO_STORE,
    );
  }

  lastRunByAccount.set(rateKey, now);
  return c.json(
    {
      queued: true,
      id,
      message: 'Backup requested — it starts within a minute.',
    },
    202,
    NO_STORE,
  );
});
