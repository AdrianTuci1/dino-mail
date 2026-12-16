/**
 * In-memory rate limit for public booking requests (`POST /api/book/:slug`).
 *
 * Keyed by `slug + client IP` (the IP comes from `clientIp()`, the same helper
 * the login and public-form limiters use and which honours `X-Forwarded-For`
 * behind the reverse proxy). Two sliding windows:
 *
 *   - 5 bookings per 10 minutes
 *   - 20 bookings per hour
 *
 * Every attempt that reaches the limiter counts (including ones that later fail
 * validation, mirroring the forms limiter): a script cannot hammer the public
 * endpoint for free. Denied attempts are not recorded. `Retry-After` is the
 * number of seconds until the oldest hit in the violated window ages out.
 *
 * Process-local by design: a restart resets the counters and a multi-process
 * deployment counts per process. That matches the forms/login limiters and is
 * enough for a single-instance, self-contained app; move it to the store if the
 * deployment ever runs replicas.
 */

export const BOOKING_RATE_LIMIT_PER_10_MIN = 5;
export const BOOKING_RATE_LIMIT_PER_HOUR = 20;

const TEN_MINUTES_MS = 10 * 60_000;
const HOUR_MS = 3_600_000;
/** Drop buckets untouched for an hour once the map grows past this size. */
const MAX_BUCKETS = 5_000;

export type BookingRateLimitDecision =
  | {allowed: true}
  | {
      allowed: false;
      reason: 'ten_minutes' | 'hour';
      retryAfterSeconds: number;
      limit: number;
    };

/** `slug + ip` buckets: timestamps of attempts inside the last hour. */
const buckets = new Map<string, number[]>();

function prune(bucket: number[], now: number): number[] {
  const cutoff = now - HOUR_MS;
  let index = 0;
  while (index < bucket.length && (bucket[index] ?? 0) <= cutoff) index += 1;
  return index === 0 ? bucket : bucket.slice(index);
}

/** Checks one booking attempt. Does not record denied attempts. */
export function checkBookingRateLimit(
  slug: string,
  ip: string,
  now: number = Date.now(),
): BookingRateLimitDecision {
  const key = `${slug}\u0000${ip}`;
  const existing = buckets.get(key);
  const bucket = existing ? prune(existing, now) : [];

  const tenMinuteHits = bucket.filter(timestamp => timestamp > now - TEN_MINUTES_MS);
  if (tenMinuteHits.length >= BOOKING_RATE_LIMIT_PER_10_MIN) {
    const oldest = tenMinuteHits[0] ?? now;
    const retryAfterSeconds = Math.max(
      1,
      Math.ceil((oldest + TEN_MINUTES_MS - now) / 1000),
    );
    buckets.set(key, bucket);
    return {
      allowed: false,
      reason: 'ten_minutes',
      retryAfterSeconds,
      limit: BOOKING_RATE_LIMIT_PER_10_MIN,
    };
  }
  if (bucket.length >= BOOKING_RATE_LIMIT_PER_HOUR) {
    const oldest = bucket[0] ?? now;
    const retryAfterSeconds = Math.max(1, Math.ceil((oldest + HOUR_MS - now) / 1000));
    buckets.set(key, bucket);
    return {
      allowed: false,
      reason: 'hour',
      retryAfterSeconds,
      limit: BOOKING_RATE_LIMIT_PER_HOUR,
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
export function resetBookingRateLimits(): void {
  buckets.clear();
}
