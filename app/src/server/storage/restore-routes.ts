/**
 * `POST /api/admin/restore` — import an NDJSON backup (plain or gzipped).
 *
 * The restore counterpart of `GET /api/admin/backup`: owner only
 * (`backup.manage`), because an import can rewrite every table (including
 * accounts and sessions) and is effectively root.
 *
 * Request:
 *
 *   POST /api/admin/restore?mode=merge|replace&dryRun=0|1
 *   Content-Type: application/x-ndjson        (or application/gzip)
 *   Content-Encoding: gzip                     (optional, streamed)
 *
 *   body: the NDJSON export, exactly as `/api/admin/backup` or
 *         `scripts/backup.mjs --http` wrote it. It is streamed, never buffered,
 *         and capped at `RESTORE_MAX_BYTES` (2 GiB) of decoded NDJSON.
 *
 * Response 200 (a completed restore or a dry run):
 *
 *   {
 *     ok: true, mode: 'merge'|'replace', dryRun: boolean, runtime: 'node'|'workers',
 *     manifest: {format, version, createdAt, runtime, store, tables: [...]} | null,
 *     tables:    {messages: 42, …},   // rows per table in the backup
 *     skipped:   {messages: 0, …},    // rows already present (INSERT OR IGNORE)
 *     deleted:   {messages: 0, …},    // replace: rows wiped first (planned in a dry run)
 *     rows: 42,
 *     attachments: {stored: 2, verified: 2, missing: 0},
 *     attachmentStore: 'sqlite (attachment_chunks)' | null,
 *     bytes: 1234567, checksum: '<sha256 of the NDJSON lines>',
 *     warnings: [],
 *     errors: [],
 *     durationMs: 42
 *   }
 *
 * Failures never leave a partially restored database on the Node/VPS runtime
 * (one BEGIN/COMMIT); the JSON body keeps the same shape with `ok: false`,
 * `errors: ["line 123: …"]` and an `error` code:
 *
 *   400 invalid_backup / unsupported_version / manifest_mismatch /
 *       target_schema / references_missing
 *   413 too_large           (RESTORE_MAX_BYTES, or the per-line/per-attachment cap)
 *   503 attachments_unavailable (broken/misconfigured ATTACHMENTS_STORE)
 *
 * Worker/DO caveat: Durable Object transactions are no-ops (`worker/sqlite.ts`),
 * so `merge` is safe because it is idempotent and `replace` is best-effort there.
 * Documented in docs/storage.md.
 */

import {Hono, type Context} from 'hono';
import {runtimeName, type AppEnv} from '../env.js';
import {requireRole, type AppVariables} from '../roles.js';
import {
  isRestoreMode,
  restoreMaxBytes,
  restoreNdjsonStream,
  RestoreError,
  type RestoreMode,
} from './restore.js';

type RestoreEnv = {Bindings: AppEnv; Variables: AppVariables};

export const restoreRoutes = new Hono<RestoreEnv>();

/** `gzip` and the historical `x-gzip` are accepted; anything else is a 415. */
const GZIP_ENCODING = /^(?:x-)?gzip$/i;

/** Parses `?dryRun=1|true|yes|0|false|no` (and a bare `?dryRun`); null = invalid. */
export function parseDryRunFlag(value: string | undefined): boolean | null {
  if (value === undefined) return false;
  const normalized = value.trim().toLowerCase();
  if (normalized === '' || normalized === '1' || normalized === 'true' || normalized === 'yes') return true;
  if (normalized === '0' || normalized === 'false' || normalized === 'no') return false;
  return null;
}

/**
 * Adapts a web `ReadableStream` to an async byte generator without relying on
 * `Symbol.asyncIterator` (the DOM typings do not declare it, but both runtimes
 * support it). Cancels the body when the restore stops early so a rejected
 * upload does not keep the connection busy.
 */
async function* bodyChunks(stream: ReadableStream<Uint8Array>): AsyncGenerator<Uint8Array> {
  const reader = stream.getReader();
  let finished = false;
  try {
    for (;;) {
      const {value, done} = await reader.read();
      if (done) {
        finished = true;
        return;
      }
      if (value) yield value;
    }
  } finally {
    if (!finished) {
      try {
        await reader.cancel();
      } catch {
        // Already cancelled/errored by the client: nothing else to release.
      }
    }
    try {
      reader.releaseLock();
    } catch {
      // Reader ownership already transferred on cancel.
    }
  }
}

/** HTTP status for a rejected restore; `RestoreError.code` drives it. */
export function restoreErrorStatus(code: RestoreError['code'] | undefined): 400 | 413 | 503 {
  if (code === 'too_large') return 413;
  if (code === 'attachments_unavailable') return 503;
  return 400;
}

type RestoreContext = Context<RestoreEnv>;

/** The failure body: same shape as a report so a client can render it either way. */
function failureBody(
  mode: RestoreMode,
  dryRun: boolean,
  runtime: 'node' | 'workers',
  code: string,
  message: string,
): Record<string, unknown> {
  return {
    ok: false,
    error: code,
    mode,
    dryRun,
    runtime,
    manifest: null,
    tables: {},
    skipped: {},
    deleted: {},
    rows: 0,
    attachments: {stored: 0, verified: 0, missing: 0},
    attachmentStore: null,
    bytes: 0,
    checksum: '',
    warnings: [],
    errors: [message],
    durationMs: 0,
  };
}

function fail(
  c: RestoreContext,
  mode: RestoreMode,
  dryRun: boolean,
  code: string,
  message: string,
  status: 400 | 413 | 415 | 503,
): Response {
  return c.json(failureBody(mode, dryRun, runtimeName(c.env), code, message), status);
}

restoreRoutes.post('/api/admin/restore', requireRole('backup.manage'), async c => {
  const rawMode = c.req.query('mode');
  const mode = (rawMode ?? 'merge').trim().toLowerCase();
  if (!isRestoreMode(mode)) {
    return fail(c, 'merge', false, 'invalid_request', `mode must be merge or replace (got "${rawMode}")`, 400);
  }
  const dryRun = parseDryRunFlag(c.req.query('dryRun'));
  if (dryRun === null) {
    return fail(c, mode, false, 'invalid_request', 'dryRun must be 1/0 (or true/false)', 400);
  }

  const encoding = (c.req.header('content-encoding') ?? 'identity').trim().toLowerCase();
  const gzipped = GZIP_ENCODING.test(encoding);
  if (encoding.length > 0 && encoding !== 'identity' && !gzipped) {
    return fail(
      c,
      mode,
      dryRun,
      'unsupported_encoding',
      `unsupported Content-Encoding "${encoding}"; send identity or gzip`,
      415,
    );
  }

  const maxBytes = restoreMaxBytes(c.env);
  const declaredLength = Number(c.req.header('content-length') ?? Number.NaN);
  if (declaredLength === 0) {
    return fail(c, mode, dryRun, 'invalid_backup', 'the request body is empty: send the NDJSON backup', 400);
  }
  if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
    return fail(
      c,
      mode,
      dryRun,
      'too_large',
      `request body is ${declaredLength} bytes, above the ${maxBytes} byte restore limit (RESTORE_MAX_BYTES)`,
      413,
    );
  }

  const body = c.req.raw.body;
  if (!body) {
    return fail(c, mode, dryRun, 'invalid_backup', 'the request has no body: send the NDJSON backup', 400);
  }

  let source: ReadableStream<Uint8Array> = body;
  if (gzipped) {
    if (typeof DecompressionStream !== 'function') {
      return fail(
        c,
        mode,
        dryRun,
        'unsupported_encoding',
        'this runtime cannot decompress gzip request bodies; send the backup with Content-Encoding: identity',
        415,
      );
    }
    // The lib.dom DecompressionStream types its writable side as
    // WritableStream<BufferSource> while pipeThrough wants the stream's own
    // chunk type; they are the same stream, the cast only bridges the typings.
    const transform = new DecompressionStream('gzip') as unknown as {
      readable: ReadableStream<Uint8Array>;
      writable: WritableStream<Uint8Array>;
    };
    source = body.pipeThrough(transform);
  }

  try {
    const report = await restoreNdjsonStream(bodyChunks(source), {mode, dryRun, env: c.env, maxBytes});
    return c.json(report, 200);
  } catch (error) {
    if (error instanceof RestoreError) {
      return fail(c, mode, dryRun, error.code, error.message, restoreErrorStatus(error.code));
    }
    // A malformed gzip stream surfaces here as a DecompressionStream error whose
    // message is empty; fall back to the error name so the client sees something.
    const detail =
      error instanceof Error
        ? error.message.length > 0
          ? error.message
          : error.name || 'unknown error'
        : String(error);
    const hint = gzipped
      ? ' The body could not be gunzipped: send gzip bytes with Content-Encoding: gzip, or plain NDJSON with identity.'
      : '';
    return fail(c, mode, dryRun, 'invalid_backup', `could not read the backup stream: ${detail}.${hint}`, 400);
  }
});
