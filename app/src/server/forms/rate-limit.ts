/**
 * In-memory sliding-window rate limit for public form submissions.
 *
 * Keyed by `form_id + client IP` (the IP comes from `clientIp()`, which honours
 * `X-Forwarded-For` behind the reverse proxy). Two windows:
 *
 *   - 5 submissions per minute
 *   - 20 submissions per hour
 *
 * Denied attempts are not recorded (the existing hits already block the
 * caller); `Retry-After` is the seconds until the oldest hit in the violated
 * window expires. Preflights and honeypot hits do not count.
 *
 * Process-local by design: a restart resets the counters and a multi-process
 * deployment would count per process. That is enough to stop form spam from a
 * single source without adding a store dependency; a shared limiter (SQLite or
 * Redis) is the upgrade path if the deployment ever runs replicas.
 */

export const FORM_RATE_LIMIT_PER_MINUTE = 5;
export const FORM_RATE_LIMIT_PER_HOUR = 20;

const MINUTE_MS = 60_000;
const HOUR_MS = 3_600_000;
/** Drop buckets untouched for an hour once the map grows past this size. */
const MAX_BUCKETS = 5_000;

export type FormRateLimitDecision =
  | {allowed: true}
  | {allowed: false; reason: 'minute' | 'hour'; retryAfterSeconds: number; limit: number};

/** `formId + ip` buckets: timestamps of accepted submissions inside the last hour. */
const buckets = new Map<string, number[]>();

function prune(bucket: number[], now: number): number[] {
  const cutoff = now - HOUR_MS;
  let index = 0;
  while (index < bucket.length && (bucket[index] ?? 0) <= cutoff) index += 1;
  return index === 0 ? bucket : bucket.slice(index);
}

/** Checks one submission attempt. Does not record denied attempts. */
export function checkFormRateLimit(
  formId: string,
  ip: string,
  now: number = Date.now(),
): FormRateLimitDecision {
  const key = `${formId}\u0000${ip}`;
  const existing = buckets.get(key);
  const bucket = existing ? prune(existing, now) : [];

  const minuteHits = bucket.filter(timestamp => timestamp > now - MINUTE_MS);
  if (minuteHits.length >= FORM_RATE_LIMIT_PER_MINUTE) {
    const oldest = minuteHits[0] ?? now;
    const retryAfterSeconds = Math.max(1, Math.ceil((oldest + MINUTE_MS - now) / 1000));
    buckets.set(key, bucket);
    return {
      allowed: false,
      reason: 'minute',
      retryAfterSeconds,
      limit: FORM_RATE_LIMIT_PER_MINUTE,
    };
  }
  if (bucket.length >= FORM_RATE_LIMIT_PER_HOUR) {
    const oldest = bucket[0] ?? now;
    const retryAfterSeconds = Math.max(1, Math.ceil((oldest + HOUR_MS - now) / 1000));
    buckets.set(key, bucket);
    return {
      allowed: false,
      reason: 'hour',
      retryAfterSeconds,
      limit: FORM_RATE_LIMIT_PER_HOUR,
    };
  }

  bucket.push(now);
  buckets.set(key, bucket);

  // Lazy cleanup so a long-lived process does not retain idle buckets forever.
  if (buckets.size > MAX_BUCKETS) {
    for (const [candidateKey, timestamps] of buckets) {
      const pruned = prune(timestamps, now);
      if (pruned.length === 0) buckets.delete(candidateKey);
      else buckets.set(candidateKey, pruned);
    }
  }
  return {allowed: true};
}

/** Test hook: clears every bucket. */
export function resetFormRateLimits(): void {
  buckets.clear();
}
