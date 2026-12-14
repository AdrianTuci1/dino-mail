/**
 * Per-token rate limiting for the agent API (`/api/agent/*`).
 *
 * A token is a long-lived credential, so a runaway MCP server or a stolen token
 * must not be able to hammer the store. Limits are a **sliding window**, stored
 * in SQLite rather than process memory: a restart does not reset the counters and
 * two Node processes sharing one `mail.db` enforce the same budget per token.
 *
 * The window is one row per accepted request (`agent_token_usage`), which makes
 * the window exact (not a bucketed approximation) and cheap to reason about:
 *
 *   count = requests of this token in the last 60 s / 3600 s
 *   reject when count >= limit; wait until the oldest counted request ages out
 *
 * Rows older than the longest window (one hour) are pruned once a minute, so the
 * table stays bounded by `limits × requests-per-hour` rather than growing with
 * uptime.
 *
 * Configuration (read once per request, bindings first then `process.env`):
 *
 *   AGENT_RATE_LIMIT_PER_MIN   default 60
 *   AGENT_RATE_LIMIT_PER_HOUR  default 1000
 *
 * A positive integer sets the limit; `0` disables that window; an absent or
 * malformed value keeps the default. The token-management endpoints
 * (`/api/agent-tokens`) are session routes and are not rate limited here.
 *
 * The rejection is `429` with the agent error shape plus `Retry-After`:
 *
 *   {"error":"rate_limited","message":"…","retryAfter":42}
 *   Retry-After: 42
 *
 * Node-only in practice (node:sqlite via the shared store); the Durable Object
 * adapter supports the same statements, so the Worker target works unchanged.
 */

import type {Context, MiddlewareHandler} from 'hono';
import {db} from '../mail/db.js';
import type {AgentEnv} from './auth.js';

/** One documented limit window. */
export interface AgentRateLimit {
  key: 'minute' | 'hour';
  limit: number;
  windowMs: number;
}

/** The effective limits of this process/request. */
export interface AgentRateLimits {
  minute: AgentRateLimit;
  hour: AgentRateLimit;
}

/** Defaults, exported so the docs/tests have one source of truth. */
export const DEFAULT_AGENT_RATE_LIMIT_PER_MIN = 60;
export const DEFAULT_AGENT_RATE_LIMIT_PER_HOUR = 1000;

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;

/** The longest window; usage rows older than this are pruned. */
const LONGEST_WINDOW_MS = HOUR_MS;

/** How often the pruning pass runs at most (a cheap global sweep). */
const PRUNE_INTERVAL_MS = 60_000;

let tableReady = false;
let lastPruneAt = 0;

/** Creates the usage table on first use. Idempotent, safe on every boot. */
function ensureTable(): void {
  if (tableReady) return;
  db.exec(`
    CREATE TABLE IF NOT EXISTS agent_token_usage (
      -- agent_tokens.id of the authenticated token.
      token_id TEXT NOT NULL,
      -- Epoch milliseconds of one accepted request.
      at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS agent_token_usage_token_at ON agent_token_usage(token_id, at);
  `);
  tableReady = true;
}

/** Reads one config value from Worker bindings first, then `process.env`. */
function configValue(env: unknown, key: string): string | undefined {
  const bound = (env as Record<string, unknown> | undefined)?.[key];
  if (typeof bound === 'string' && bound.length > 0) return bound;
  const proc = (globalThis as {process?: {env?: Record<string, string | undefined>}}).process;
  const value = proc?.env?.[key];
  return value !== undefined && value.length > 0 ? value : undefined;
}

/**
 * Parses one limit: a positive integer, `0` for unlimited, anything else
 * (missing, negative, non-numeric, absurdly large) falls back to the default.
 */
function readLimit(env: unknown, key: string, fallback: number): number {
  const raw = configValue(env, key);
  if (raw === undefined) return fallback;
  const parsed = Number(raw.trim());
  if (!Number.isInteger(parsed) || parsed < 0 || parsed > 1_000_000_000) return fallback;
  return parsed;
}

/** The effective limits for one request (allows bindings-based overrides). */
export function agentRateLimits(env?: unknown): AgentRateLimits {
  return {
    minute: {
      key: 'minute',
      limit: readLimit(env, 'AGENT_RATE_LIMIT_PER_MIN', DEFAULT_AGENT_RATE_LIMIT_PER_MIN),
      windowMs: MINUTE_MS,
    },
    hour: {
      key: 'hour',
      limit: readLimit(env, 'AGENT_RATE_LIMIT_PER_HOUR', DEFAULT_AGENT_RATE_LIMIT_PER_HOUR),
      windowMs: HOUR_MS,
    },
  };
}

/** Accounting row counts inside both windows. */
interface UsageCounts {
  minuteCount: number;
  hourCount: number;
}

/** Counts this token's requests in both windows with one indexed query. */
function usageCounts(tokenId: string, now: number): UsageCounts {
  const minuteCutoff = now - MINUTE_MS;
  const hourCutoff = now - HOUR_MS;
  const row = db
    .prepare(
      `SELECT
         SUM(CASE WHEN at > ? THEN 1 ELSE 0 END) AS minute_count,
         COUNT(*) AS hour_count
       FROM agent_token_usage
        WHERE token_id = ? AND at > ?`,
    )
    .get(minuteCutoff, tokenId, hourCutoff) as unknown as
    | {minute_count: number | null; hour_count: number | null}
    | undefined;
  return {
    minuteCount: Number(row?.minute_count ?? 0),
    hourCount: Number(row?.hour_count ?? 0),
  };
}

/** Prunes rows that can no longer affect either window. Best effort. */
function maybePrune(now: number): void {
  if (now - lastPruneAt < PRUNE_INTERVAL_MS) return;
  lastPruneAt = now;
  try {
    db.prepare('DELETE FROM agent_token_usage WHERE at < ?').run(now - LONGEST_WINDOW_MS);
  } catch (error) {
    // Pruning is housekeeping: never fail a request because of it.
    console.error('[agent] rate-limit prune failed', error);
  }
}

/** Result of the pre-request check. */
export type AgentRateLimitResult =
  | {ok: true}
  | {
      ok: false;
      /** Whole seconds until the request may be retried (>= 1). */
      retryAfter: number;
      /** Which configured window was exhausted. */
      window: AgentRateLimit;
    };

/** Seconds until `oldest` ages out of the window, at least one. */
function retryAfterSeconds(now: number, oldest: number | null, windowMs: number): number {
  if (oldest === null) return Math.max(1, Math.ceil(windowMs / 1000));
  const remaining = oldest + windowMs - now;
  return Math.max(1, Math.ceil(remaining / 1000));
}

/**
 * The wait until this token has room in one window again.
 *
 * Normally `count === limit`, so the oldest row leaving the window is enough.
 * It is not enough when the limit was lowered while requests were already
 * counted (`count > limit`): then `count - limit + 1` rows have to age out, so
 * the row at 0-based offset `count - limit` is the one that frees the slot.
 * This is only computed on the rejection path, so the extra query is rare.
 */
function waitingSeconds(
  tokenId: string,
  now: number,
  window: AgentRateLimit,
  count: number,
): number {
  const offset = Math.max(0, count - window.limit);
  const row = db
    .prepare(
      `SELECT at FROM agent_token_usage
        WHERE token_id = ? AND at > ?
        ORDER BY at
        LIMIT 1 OFFSET ?`,
    )
    .get(tokenId, now - window.windowMs, offset) as unknown as {at: number} | undefined;
  return retryAfterSeconds(now, row ? Number(row.at) : null, window.windowMs);
}

/**
 * Checks the token's budget and, when allowed, records this request.
 *
 * Both windows are checked; when more than one is exhausted the longest wait is
 * reported (the caller must satisfy every window). A `0` limit is unlimited and
 * is not recorded, so disabling one window does not waste rows.
 */
export function enforceAgentRateLimit(
  tokenId: string,
  limits: AgentRateLimits,
  now = Date.now(),
): AgentRateLimitResult {
  ensureTable();
  maybePrune(now);

  const counts = usageCounts(tokenId, now);
  let exhausted: {retryAfter: number; window: AgentRateLimit} | null = null;

  if (limits.minute.limit > 0 && counts.minuteCount >= limits.minute.limit) {
    exhausted = {
      retryAfter: waitingSeconds(tokenId, now, limits.minute, counts.minuteCount),
      window: limits.minute,
    };
  }
  if (limits.hour.limit > 0 && counts.hourCount >= limits.hour.limit) {
    const retryAfter = waitingSeconds(tokenId, now, limits.hour, counts.hourCount);
    if (!exhausted || retryAfter > exhausted.retryAfter) {
      exhausted = {retryAfter, window: limits.hour};
    }
  }
  if (exhausted) return {ok: false, ...exhausted};

  db.prepare('INSERT INTO agent_token_usage (token_id, at) VALUES (?, ?)').run(tokenId, now);
  return {ok: true};
}

/** The 429 response: one JSON error shape plus the standard `Retry-After` header. */
export function rateLimitedResponse(
  c: Context<AgentEnv>,
  rejected: Extract<AgentRateLimitResult, {ok: false}>,
): Response {
  const unit = rejected.window.key === 'minute' ? 'minute' : 'hour';
  const message =
    `Rate limit exceeded: at most ${rejected.window.limit} requests per ${unit} per token. ` +
    `Retry in ${rejected.retryAfter} second${rejected.retryAfter === 1 ? '' : 's'}.`;
  return c.json(
    {
      error: 'rate_limited',
      message,
      retryAfter: rejected.retryAfter,
      limit: rejected.window.limit,
      window: unit,
    },
    429,
    {'Retry-After': String(rejected.retryAfter)},
  );
}

/**
 * Guards every `/api/agent/*` request. Must run after `requireAgent` (it needs
 * the resolved token id). Token-management routes (`/api/agent-tokens`) are
 * mounted on a different router, so they are never counted.
 */
export const rateLimitAgent: MiddlewareHandler<AgentEnv> = async (c, next) => {
  const agent = c.get('agent');
  if (!agent) {
    // requireAgent always runs first; this is a programming-error fallback.
    return c.json({error: 'unauthorized', message: 'Missing Authorization header.'}, 401);
  }
  const result = enforceAgentRateLimit(agent.tokenId, agentRateLimits(c.env));
  if (!result.ok) return rateLimitedResponse(c, result);
  await next();
};
