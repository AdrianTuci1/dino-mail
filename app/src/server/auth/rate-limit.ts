/**
 * Tiny in-memory login rate limiter: 10 failed attempts per minute per client IP.
 *
 * Deliberately process-local (no store, no dependency): it resets on restart and
 * does not coordinate between replicas. Good enough for a single-instance,
 * self-contained app; move it to the store if that ever changes.
 */

const WINDOW_MS = 60_000;
const MAX_FAILURES = 10;

/** Cap the map so a flood of spoofed IPs cannot grow it without bound. */
const MAX_ENTRIES = 10_000;

interface FailureWindow {
  count: number;
  resetAt: number;
}

const failures = new Map<string, FailureWindow>();

/** True when this client has exhausted its attempts for the current window. */
export function isLoginRateLimited(clientKey: string): boolean {
  const entry = failures.get(clientKey);
  if (!entry) return false;
  if (entry.resetAt <= Date.now()) {
    failures.delete(clientKey);
    return false;
  }
  return entry.count >= MAX_FAILURES;
}

/** Counts one failed login for the client. */
export function recordLoginFailure(clientKey: string): void {
  const now = Date.now();
  const entry = failures.get(clientKey);
  if (!entry || entry.resetAt <= now) {
    if (failures.size >= MAX_ENTRIES) failures.clear();
    failures.set(clientKey, {count: 1, resetAt: now + WINDOW_MS});
    return;
  }
  entry.count += 1;
}

/** Forgets the client's failures after a successful login. */
export function clearLoginFailures(clientKey: string): void {
  failures.delete(clientKey);
}

export const LOGIN_RATE_LIMIT = {maxFailures: MAX_FAILURES, windowSeconds: WINDOW_MS / 1000};
