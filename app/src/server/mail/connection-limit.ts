/**
 * Process-local per-IP connection limits for the raw-TCP mail listeners.
 *
 * IMAP and both SMTP listeners accept connections from the internet, so one
 * source must not be able to occupy every connection slot (a connection-flood /
 * slowloris variant of resource exhaustion). Limits are deliberately generous:
 * Apple Mail keeps several IMAP connections open at once (typically 4-6) and
 * MUAs may open more than one submission connection, so the defaults leave
 * headroom while still bounding a single source.
 *
 * In-memory only: counts belong to the server process and are released when the
 * socket closes. A restart drops the counters; the mail listeners are
 * single-process (one process owns the SQLite store), so there is nothing to
 * synchronise across replicas.
 */

/**
 * Normalises a remote address for map keys: IPv4-mapped IPv6
 * (`::ffff:127.0.0.1`), bracketed IPv6 (`[::1]`) and plain IPv4 all map to the
 * address itself. Empty/unknown input becomes `unknown`.
 */
export function normalizeRemoteIp(address: unknown): string {
  if (typeof address !== 'string') return 'unknown';
  let value = address.trim().toLowerCase();
  if (value.length === 0) return 'unknown';
  if (value.startsWith('::ffff:')) value = value.slice(7);
  if (value.startsWith('[') && value.endsWith(']')) value = value.slice(1, -1);
  return value.length > 0 ? value : 'unknown';
}

/** Fixed-cap counter of concurrently open connections per remote IP. */
export class IpConnectionLimiter {
  private readonly counts = new Map<string, number>();
  private activeCount = 0;

  constructor(private readonly maxPerIp: number) {
    if (!Number.isInteger(maxPerIp) || maxPerIp < 1) {
      throw new Error(`invalid per-IP connection limit: ${maxPerIp}`);
    }
  }

  /** Reserves one connection slot for the remote address; false when the IP is at its cap. */
  tryAcquire(remoteAddress: unknown): boolean {
    const key = normalizeRemoteIp(remoteAddress);
    const current = this.counts.get(key) ?? 0;
    if (current >= this.maxPerIp) return false;
    this.counts.set(key, current + 1);
    this.activeCount += 1;
    return true;
  }

  /** Releases a slot previously reserved with `tryAcquire()`; safe to call defensively. */
  release(remoteAddress: unknown): void {
    const key = normalizeRemoteIp(remoteAddress);
    const current = this.counts.get(key) ?? 0;
    if (current <= 0) return;
    if (current === 1) this.counts.delete(key);
    else this.counts.set(key, current - 1);
    this.activeCount -= 1;
  }

  /** Total connections currently counted across all IPs (test/diagnostic aid). */
  get active(): number {
    return this.activeCount;
  }

  /** Number of IPs with at least one open connection. */
  get trackedIps(): number {
    return this.counts.size;
  }

  /** The configured per-IP cap. */
  get limitPerIp(): number {
    return this.maxPerIp;
  }
}
