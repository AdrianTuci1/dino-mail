/**
 * Sender avatars for the mail list and reader (`GET /api/mail/sender-avatar`).
 *
 * The user asks to see the face/logo of whoever wrote a message. DinoMail
 * resolves it server-side, in this order:
 *
 *   1. internal account/alias → that account's uploaded identity image, fresh
 *      from `account_identity` (per-account, never cached here so a newly
 *      uploaded logo appears immediately);
 *   2. Gravatar (MD5 of the normalised address, `d=404`, 96px) — best effort;
 *   3. the sender domain's favicon from a FIXED public service
 *      (`icons.duckduckgo.com`, 404 when unknown) — best effort.
 *
 * Only fixed upstream hosts are ever contacted. The sender address contributes
 * nothing to the host: Gravatar gets an MD5 hex string and the favicon service
 * gets the validated domain as a path segment. No URL from the mail content is
 * ever fetched, so the endpoint cannot be turned into an SSRF proxy. Upstream
 * responses are bounded (timeout + byte cap), redirects are not followed, and
 * the bytes must sniff as a raster image (PNG/JPEG/GIF/WebP/ICO/BMP/AVIF) — an
 * HTML error page or SVG can never be served as an avatar.
 *
 * External lookups are cached in the lazily created `sender_avatar_cache` table
 * (7 days for an image, 1 day for a miss by default), so a mailbox full of
 * unknown senders does not fan out to the network on every render. Internal
 * avatars bypass the cache entirely and are read fresh.
 *
 * The endpoint is session-guarded in `extra-routes.ts`; it returns image bytes
 * with cache headers or 404, and the client renders initials until/unless the
 * image loads.
 *
 * Env overrides (`SENDER_AVATAR_GRAVATAR_BASE`, `SENDER_AVATAR_FAVICON_BASE`,
 * `SENDER_AVATAR_TTL_MS`, `SENDER_AVATAR_NEGATIVE_TTL_MS`,
 * `SENDER_AVATAR_TIMEOUT_MS`, `SENDER_AVATAR_MAX_BYTES`) exist for tests and
 * self-hosted mirrors; defaults target the fixed public services.
 */

import {createHash} from 'node:crypto';
import {db} from './db.js';
import {findAliasByAddress, normalizeAddress} from './aliases.js';
import {parsePlusAddress} from './routing.js';
import {findAccountByEmail} from '../auth/accounts.js';
import {getAccountAvatar} from '../branding/store.js';
import {toBytes} from '../storage/content.js';

/** Fixed public services used when no env override is configured. */
const DEFAULT_GRAVATAR_BASE = 'https://secure.gravatar.com/avatar';
/** Append `<encoded-domain>.ico`; 404 for domains without a favicon. */
const DEFAULT_FAVICON_BASE = 'https://icons.duckduckgo.com/ip3';

const DEFAULT_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const DEFAULT_NEGATIVE_TTL_MS = 24 * 60 * 60 * 1000;
const DEFAULT_TIMEOUT_MS = 3000;
const DEFAULT_MAX_BYTES = 256 * 1024;

/** Preferred avatar size requested from Gravatar. */
const GRAVATAR_SIZE = 96;

/**
 * Consumer mailbox domains where a domain favicon is the provider's logo, not
 * the sender's: showing the Gmail/Yahoo/Outlook icon for every unknown sender
 * would be noise. Gravatar (step 2) still applies to these addresses.
 */
const FREEMAIL_DOMAINS = new Set([
  'gmail.com',
  'googlemail.com',
  'yahoo.com',
  'yahoo.co.uk',
  'ymail.com',
  'rocketmail.com',
  'hotmail.com',
  'hotmail.co.uk',
  'outlook.com',
  'live.com',
  'msn.com',
  'icloud.com',
  'me.com',
  'mac.com',
  'aol.com',
  'proton.me',
  'protonmail.com',
  'pm.me',
  'gmx.com',
  'gmx.net',
  'mail.com',
  'zoho.com',
  'yandex.com',
  'yandex.ru',
  'tutanota.com',
  'tuta.com',
]);

export type SenderAvatarSource = 'internal' | 'gravatar' | 'favicon';

/** One resolved avatar ready to be served. */
export interface ResolvedSenderAvatar {
  bytes: Uint8Array;
  mime: string;
  source: SenderAvatarSource;
  /** True for external results (covered by the TTL cache), false for internal. */
  cacheable: boolean;
  /** Avatar version for internal images; cache write time for external ones. */
  updatedAt: number | null;
}

type RasterMime =
  | 'image/png'
  | 'image/jpeg'
  | 'image/gif'
  | 'image/webp'
  | 'image/x-icon'
  | 'image/bmp'
  | 'image/avif';

/** Reads an optional string setting from bindings first, then process.env. */
function envString(env: unknown, key: string): string | undefined {
  const bound = (env as Record<string, unknown> | undefined)?.[key];
  if (typeof bound === 'string' && bound.trim().length > 0) return bound.trim();
  const proc = (globalThis as {process?: {env?: Record<string, string | undefined>}}).process;
  const value = proc?.env?.[key];
  return value && value.trim().length > 0 ? value.trim() : undefined;
}

function envNumber(env: unknown, key: string, fallback: number): number {
  const raw = envString(env, key);
  if (!raw) return fallback;
  const value = Number(raw);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

/** An overridable upstream base; only http(s) URLs are accepted. */
function baseUrl(env: unknown, key: string, fallback: string): string {
  const configured = envString(env, key);
  if (!configured) return fallback;
  try {
    const parsed = new URL(configured);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      console.warn(`[mail] ignoring ${key}: only http(s) URLs are supported`);
      return fallback;
    }
    return configured.replace(/\/+$/, '');
  } catch {
    console.warn(`[mail] ignoring ${key}: not a valid URL`);
    return fallback;
  }
}

/** True when a domain is a plausible public host for a favicon lookup. */
export function isFaviconCandidateDomain(domain: string): boolean {
  if (domain.length === 0 || domain.length > 253) return false;
  if (!domain.includes('.')) return false; // single-label hosts (localhost, intranet)
  if (domain.startsWith('.') || domain.endsWith('.') || domain.includes('..')) return false;
  if (!/^[a-z0-9.-]+$/.test(domain)) return false;
  if (domain.endsWith('.localhost') || domain.endsWith('.local') || domain.endsWith('.internal') || domain.endsWith('.arpa')) {
    return false;
  }
  if (FREEMAIL_DOMAINS.has(domain)) return false;
  // IPv4 literals are never a brand domain; IPv6 never passes the charset check.
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(domain)) return false;
  return true;
}

/** Detects a raster image from its magic bytes; SVG/HTML/text return null. */
export function sniffSenderAvatarImage(bytes: Uint8Array): RasterMime | null {
  const at = (index: number): number => bytes[index] ?? -1;
  if (bytes.length >= 8) {
    const png = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
    if (png.every((byte, index) => bytes[index] === byte)) return 'image/png';
  }
  if (bytes.length >= 3 && at(0) === 0xff && at(1) === 0xd8 && at(2) === 0xff) return 'image/jpeg';
  if (bytes.length >= 6) {
    const signature = String.fromCharCode(at(0), at(1), at(2), at(3), at(4), at(5));
    if (signature === 'GIF87a' || signature === 'GIF89a') return 'image/gif';
  }
  if (
    bytes.length >= 12 &&
    at(0) === 0x52 && // R
    at(1) === 0x49 && // I
    at(2) === 0x46 && // F
    at(3) === 0x46 && // F
    at(8) === 0x57 && // W
    at(9) === 0x45 && // E
    at(10) === 0x42 && // B
    at(11) === 0x50 // P
  ) {
    return 'image/webp';
  }
  // ICO: reserved 0, type 1 (icon), one or more images.
  if (bytes.length >= 6 && at(0) === 0 && at(1) === 0 && at(2) === 1 && at(3) === 0) {
    return 'image/x-icon';
  }
  if (bytes.length >= 2 && at(0) === 0x42 && at(1) === 0x4d) return 'image/bmp';
  if (bytes.length >= 12) {
    const box = String.fromCharCode(at(4), at(5), at(6), at(7));
    const brand = String.fromCharCode(at(8), at(9), at(10), at(11));
    if (box === 'ftyp' && (brand === 'avif' || brand === 'avis')) return 'image/avif';
  }
  return null;
}

/** Reads a response body while enforcing a hard byte cap (never buffers more). */
async function readBoundedBody(response: Response, maxBytes: number): Promise<Uint8Array | null> {
  const declared = Number(response.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) {
    try {
      await response.body?.cancel();
    } catch {
      // nothing to release
    }
    return null;
  }
  if (!response.body) {
    const buffer = new Uint8Array(await response.arrayBuffer());
    return buffer.byteLength <= maxBytes ? buffer : null;
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const {done, value} = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        return null;
      }
      chunks.push(value);
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // already released
    }
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

interface UpstreamImage {
  bytes: Uint8Array;
  mime: RasterMime;
}

/**
 * Fetches one fixed upstream URL and validates it as a raster image.
 *
 * Redirects are refused (`manual`), non-200 answers are misses, the body is
 * capped, and the bytes themselves must sniff as an allowed image type: the
 * declared Content-Type alone is never trusted.
 */
async function fetchUpstreamImage(
  url: string,
  env: unknown,
): Promise<UpstreamImage | null> {
  const timeoutMs = envNumber(env, 'SENDER_AVATAR_TIMEOUT_MS', DEFAULT_TIMEOUT_MS);
  const maxBytes = envNumber(env, 'SENDER_AVATAR_MAX_BYTES', DEFAULT_MAX_BYTES);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, {
      method: 'GET',
      redirect: 'manual',
      headers: {
        accept: 'image/png,image/jpeg,image/webp,image/gif,image/x-icon,image/*;q=0.8',
        'user-agent': 'DinoMail/1.0 (sender-avatar)',
      },
      signal: controller.signal,
    });
    if (response.status !== 200) {
      try {
        await response.body?.cancel();
      } catch {
        // nothing to release
      }
      return null;
    }
    const declaredType = (response.headers.get('content-type') ?? '').split(';')[0]?.trim().toLowerCase() ?? '';
    if (declaredType.length > 0 && !declaredType.startsWith('image/')) return null;
    const bytes = await readBoundedBody(response, maxBytes);
    if (!bytes || bytes.byteLength === 0) return null;
    const mime = sniffSenderAvatarImage(bytes);
    if (!mime) return null;
    // SVG/HTML can never pass the sniff above; a declared image type that is
    // actually SVG is rejected by the same check.
    return {bytes, mime};
  } catch {
    // Timeout, network failure, DNS error or abort: a miss, back to initials.
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** Gravatar URL for a normalised address (MD5 of the lowercase address). */
export function gravatarUrl(email: string, env?: unknown): string {
  const base = baseUrl(env, 'SENDER_AVATAR_GRAVATAR_BASE', DEFAULT_GRAVATAR_BASE);
  const hash = createHash('md5').update(email).digest('hex');
  return `${base}/${hash}?d=404&s=${GRAVATAR_SIZE}`;
}

/** Favicon service URL for a validated sender domain. */
export function faviconUrl(domain: string, env?: unknown): string {
  const base = baseUrl(env, 'SENDER_AVATAR_FAVICON_BASE', DEFAULT_FAVICON_BASE);
  return `${base}/${encodeURIComponent(domain)}.ico`;
}

/** The internal account an address belongs to (account, exact alias, plus base). */
function internalAccountIdForSender(normalized: string): string | null {
  const parsed = parsePlusAddress(normalized);
  const candidates = [parsed?.address ?? normalized, parsed?.base ?? null].filter(
    (value): value is string => typeof value === 'string' && value.length > 0,
  );
  for (const candidate of candidates) {
    const account = findAccountByEmail(candidate);
    if (account) return account.id;
    const alias = findAliasByAddress(candidate);
    if (alias && alias.catch_all === 0) return alias.account_id;
  }
  return null;
}

// ---------------------------------------------------------------------------
// External-lookup cache (lazily created table)
// ---------------------------------------------------------------------------

const CACHE_TABLE_SQL = `
  CREATE TABLE IF NOT EXISTS sender_avatar_cache (
    email TEXT PRIMARY KEY,
    source TEXT NOT NULL,
    mime TEXT,
    bytes BLOB,
    found INTEGER NOT NULL,
    fetched_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL
  );
`;

let cacheReady = false;

function ensureCacheTable(): void {
  if (cacheReady) return;
  db.exec(CACHE_TABLE_SQL);
  cacheReady = true;
}

interface CacheRow {
  source: string;
  mime: string | null;
  bytes: unknown;
  found: number;
  fetched_at: number;
  expires_at: number;
}

function readCacheRow(email: string): CacheRow | undefined {
  ensureCacheTable();
  try {
    return db
      .prepare(
        `SELECT source, mime, bytes, found, fetched_at, expires_at
           FROM sender_avatar_cache WHERE email = ?`,
      )
      .get(email) as unknown as CacheRow | undefined;
  } catch (error) {
    console.error('[mail] sender avatar cache read failed; resolving live', error);
    return undefined;
  }
}

function writeCacheRow(email: string, result: ExternalLookup | null, env: unknown): void {
  ensureCacheTable();
  const now = Date.now();
  const ttl = result
    ? envNumber(env, 'SENDER_AVATAR_TTL_MS', DEFAULT_TTL_MS)
    : envNumber(env, 'SENDER_AVATAR_NEGATIVE_TTL_MS', DEFAULT_NEGATIVE_TTL_MS);
  try {
    db.prepare(
      `INSERT INTO sender_avatar_cache (email, source, mime, bytes, found, fetched_at, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(email) DO UPDATE SET
         source = excluded.source,
         mime = excluded.mime,
         bytes = excluded.bytes,
         found = excluded.found,
         fetched_at = excluded.fetched_at,
         expires_at = excluded.expires_at`,
    ).run(
      email,
      result?.source ?? 'none',
      result?.mime ?? null,
      (result?.bytes ?? null) as never,
      result ? 1 : 0,
      now,
      now + ttl,
    );
  } catch (error) {
    console.error('[mail] sender avatar cache write failed', error);
  }
}

interface ExternalLookup {
  bytes: Uint8Array;
  mime: RasterMime;
  source: 'gravatar' | 'favicon';
}

/** Gravatar then domain favicon, each best-effort. */
async function lookupExternalAvatar(normalized: string, env: unknown): Promise<ExternalLookup | null> {
  const gravatar = await fetchUpstreamImage(gravatarUrl(normalized, env), env);
  if (gravatar) return {...gravatar, source: 'gravatar'};

  const domain = normalized.slice(normalized.lastIndexOf('@') + 1);
  if (!isFaviconCandidateDomain(domain)) return null;
  const favicon = await fetchUpstreamImage(faviconUrl(domain, env), env);
  if (favicon) return {...favicon, source: 'favicon'};
  return null;
}

/**
 * Resolves the avatar for one sender address, or null when none is known.
 *
 * Order: internal account/alias avatar (fresh, bypasses the cache) → cached
 * external result (if unexpired) → Gravatar → domain favicon (cached).
 */
export async function resolveSenderAvatar(
  emailInput: string,
  env?: unknown,
  options: {internalOnly?: boolean} = {},
): Promise<ResolvedSenderAvatar | null> {
  const normalized = normalizeAddress(emailInput);
  if (!normalized) return null;

  // (a) Internal sender: the account's own uploaded image, read fresh.
  const accountId = internalAccountIdForSender(normalized);
  if (accountId) {
    const avatar = getAccountAvatar(accountId);
    if (avatar) {
      return {
        bytes: avatar.bytes,
        mime: avatar.mime,
        source: 'internal',
        cacheable: false,
        updatedAt: avatar.updatedAt,
      };
    }
    // No internal image: fall through to the external chain (Gravatar/favicon)
    // unless the caller asked for the mailbox's own uploaded image only (Admin
    // and the account switcher show initials instead of a domain favicon).
    if (options.internalOnly) return null;
  } else if (options.internalOnly) {
    return null;
  }

  // (b/c) External chain, served from the TTL cache when still valid.
  const now = Date.now();
  const cached = readCacheRow(normalized);
  if (cached && Number(cached.expires_at) > now) {
    if (Number(cached.found) === 1 && cached.mime) {
      const bytes = toBytes(cached.bytes);
      if (bytes && bytes.byteLength > 0) {
        const sniffed = sniffSenderAvatarImage(bytes);
        if (sniffed) {
          return {
            bytes,
            mime: sniffed,
            source: cached.source === 'gravatar' ? 'gravatar' : 'favicon',
            cacheable: true,
            updatedAt: Number(cached.fetched_at),
          };
        }
      }
    } else {
      // Cached miss: no network call until the negative TTL expires.
      return null;
    }
  }

  const found = await lookupExternalAvatar(normalized, env);
  writeCacheRow(normalized, found, env);
  if (!found) return null;
  return {
    bytes: found.bytes,
    mime: found.mime,
    source: found.source,
    cacheable: true,
    updatedAt: now,
  };
}

// The module is loaded at app boot (via extra-routes), so create the cache table
// then rather than on the first lookup: backup/restore only knows tables that
// exist, and a fresh target must already have the table when restoring a
// backup that carries cached avatars. `ensureCacheTable` stays idempotent for
// callers that import this module in isolation.
ensureCacheTable();
