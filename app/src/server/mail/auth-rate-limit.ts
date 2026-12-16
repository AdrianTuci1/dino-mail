/**
 * In-memory brute-force throttle for mail-client authentication:
 * IMAP `LOGIN` / `AUTHENTICATE PLAIN` and SMTP submission `AUTH`.
 *
 * Two sliding-window counters, both scoped by the remote IP:
 *
 *   - IP + normalised username: 10 failures per 5 minutes. This is the primary
 *     key: it stops password guessing against one account without letting an
 *     attacker behind the same NAT lock out unrelated users.
 *   - IP alone: 50 failures per 5 minutes. Catches username spraying from one
 *     source (many usernames tried a few times each).
 *
 * Reaching a limit starts a lockout: 5 minutes, doubling on each subsequent
 * lockout up to 1 hour. A successful authentication clears both the user and IP
 * counters (including the lockout level). Locked attempts are rejected before
 * any scrypt verification runs, so a brute-force loop cannot also burn the
 * server's CPU. Failed attempts while already locked do not extend the lockout.
 *
 * The limiter is process-local and shared by the IMAP and submission listeners:
 * a lockout acquired over IMAP also blocks submission for the same IP+username,
 * and counts reset on restart. DinoMail runs one mail process against its SQLite
 * store, so there is no shared store/Redis dependency; a multi-process
 * deployment would count per process.
 *
 * `AUTH_DISABLED=1` (the dev-only IMAP bypass) skips this limiter entirely, just
 * as it skips password verification. Error messages stay generic: callers must
 * not reveal whether the username exists or why the password was refused.
 */

import {normalizeRemoteIp} from './connection-limit.js';

/** Failures per IP+username before the first lockout. */
export const AUTH_MAX_FAILURES_PER_USER = 10;
/** Failures per IP across all usernames before an IP-wide lockout. */
export const AUTH_MAX_FAILURES_PER_IP = 50;
/** Sliding window in which failures are counted. */
export const AUTH_FAILURE_WINDOW_MS = 5 * 60_000;
/** First lockout duration; doubles on each subsequent lockout for the same key. */
export const AUTH_LOCKOUT_BASE_MS = 5 * 60_000;
/** Cap on the exponential lockout. */
export const AUTH_LOCKOUT_MAX_MS = 60 * 60_000;
/** Hard cap on retained buckets so a spray of usernames/IPs cannot grow memory without bound. */
export const AUTH_MAX_BUCKETS = 10_000;

export interface AuthAttempt {
  /** Remote IP address (IPv4-mapped IPv6 and empty values are normalised). */
  ip?: unknown;
  /** Presented username/email, any case. */
  username?: unknown;
}

export type AuthThrottleKind = 'user' | 'ip';

export type AuthThrottleDecision =
  | {allowed: true}
  | {allowed: false; kind: AuthThrottleKind; retryAfterMs: number};

interface Bucket {
  /** Failure timestamps inside the sliding window, oldest first. */
  failures: number[];
  /** Epoch milliseconds before which attempts for this key are refused. */
  lockoutUntil: number;
  /** Number of lockouts already applied (drives the exponential backoff). */
  lockoutLevel: number;
}

const buckets = new Map<string, Bucket>();

/** Case/space-insensitive username key; capped so a huge input cannot bloat the map key. */
export function normalizeAuthUsername(username: unknown): string {
  if (typeof username !== 'string') return '';
  return username.trim().toLowerCase().slice(0, 320);
}

function userKey(ip: string, username: string): string {
  // NUL separators: usernames/IPs cannot collide by concatenation.
  return `u\u0000${ip}\u0000${username}`;
}

function ipKey(ip: string): string {
  return `i\u0000${ip}`;
}

function lockoutDuration(level: number): number {
  const factor = 2 ** Math.min(level, 10);
  return Math.min(AUTH_LOCKOUT_BASE_MS * factor, AUTH_LOCKOUT_MAX_MS);
}

function blockedFor(bucket: Bucket | undefined, now: number): number {
  if (!bucket) return 0;
  return bucket.lockoutUntil > now ? bucket.lockoutUntil - now : 0;
}

function pruneFailures(bucket: Bucket, now: number): void {
  const cutoff = now - AUTH_FAILURE_WINDOW_MS;
  while (bucket.failures.length > 0 && (bucket.failures[0] as number) <= cutoff) bucket.failures.shift();
}

function recordFailure(key: string, limit: number, now: number): void {
  let bucket = buckets.get(key);
  if (!bucket) {
    bucket = {failures: [], lockoutUntil: 0, lockoutLevel: 0};
    buckets.set(key, bucket);
  }
  // Already locked: keep the existing deadline and do not count the attempt.
  if (bucket.lockoutUntil > now) return;
  pruneFailures(bucket, now);
  bucket.failures.push(now);
  if (bucket.failures.length >= limit) {
    bucket.lockoutUntil = now + lockoutDuration(bucket.lockoutLevel);
    bucket.lockoutLevel += 1;
  }
}

function pruneBuckets(now: number): void {
  if (buckets.size <= AUTH_MAX_BUCKETS) return;
  const cutoff = now - AUTH_FAILURE_WINDOW_MS;
  for (const [key, bucket] of buckets) {
    const locked = bucket.lockoutUntil > now;
    const hasRecentFailure = bucket.failures.some(timestamp => timestamp > cutoff);
    if (!locked && !hasRecentFailure) buckets.delete(key);
  }
  // Still over the cap (e.g. a burst of active lockouts): evict oldest buckets.
  while (buckets.size > AUTH_MAX_BUCKETS) {
    const oldest = buckets.keys().next().value;
    if (oldest === undefined) break;
    buckets.delete(oldest);
  }
}

/**
 * Checks whether an authentication attempt may proceed (and compute a password
 * hash). Does not record the attempt; call `recordAuthFailure`/`recordAuthSuccess`
 * after verification.
 */
export function checkAuthThrottle(attempt: AuthAttempt, now: number = Date.now()): AuthThrottleDecision {
  const ip = normalizeRemoteIp(attempt.ip);
  const username = normalizeAuthUsername(attempt.username);
  const userBlocked = blockedFor(buckets.get(userKey(ip, username)), now);
  if (userBlocked > 0) return {allowed: false, kind: 'user', retryAfterMs: userBlocked};
  const ipBlocked = blockedFor(buckets.get(ipKey(ip)), now);
  if (ipBlocked > 0) return {allowed: false, kind: 'ip', retryAfterMs: ipBlocked};
  return {allowed: true};
}

/** Records one failed attempt for both the IP+username and the IP-only counter. */
export function recordAuthFailure(attempt: AuthAttempt, now: number = Date.now()): void {
  const ip = normalizeRemoteIp(attempt.ip);
  const username = normalizeAuthUsername(attempt.username);
  recordFailure(userKey(ip, username), AUTH_MAX_FAILURES_PER_USER, now);
  recordFailure(ipKey(ip), AUTH_MAX_FAILURES_PER_IP, now);
  pruneBuckets(now);
}

/** Clears the counters and lockout level after a successful authentication. */
export function recordAuthSuccess(attempt: AuthAttempt): void {
  const ip = normalizeRemoteIp(attempt.ip);
  buckets.delete(userKey(ip, normalizeAuthUsername(attempt.username)));
  buckets.delete(ipKey(ip));
}

/** Test hook: clears every bucket. */
export function resetAuthRateLimits(): void {
  buckets.clear();
}
