/**
 * Security middleware shared by both runtimes (Node/VPS and Workers).
 *
 * Mounted once at the top of the Hono app (`app.ts`) so every API route, the
 * SPA/static middleware the Node entry adds later, the not-found handler and
 * unhandled-error responses get the same treatment. The Worker edge serves
 * static assets without going through Hono, so `worker.ts` calls
 * `secureResponse()` itself for those responses.
 *
 * Three concerns, in order:
 *
 *   1. Response headers (`securityHeaders`): HSTS (HTTPS only), CSP,
 *      X-Frame-Options, nosniff, Referrer-Policy, Permissions-Policy. Route
 *      headers win: a header already set by a route (e.g. an attachment's own
 *      `Content-Security-Policy`/`Content-Disposition`/`nosniff`) is never
 *      overwritten.
 *   2. CSRF defence in depth (`csrfProtection`): a mutation that carries a
 *      session/switch cookie is only accepted when its `Origin` (if sent)
 *      matches the app's own origin (`APP_URL`, the request URL or
 *      `X-Forwarded-Proto` + `Host`/`X-Forwarded-Host`) and `Sec-Fetch-Site` is
 *      not `cross-site`. Cookie-authenticated JSON APIs must send
 *      `Content-Type: application/json` (so an HTML form cannot trigger a
 *      mutation), and the unauthenticated setup/login/invite/reset POSTs must
 *      send JSON too (blocks login CSRF through text/plain or urlencoded
 *      forms). Requests without an `Origin` header (curl, CLI scripts, tests)
 *      are allowed; bearer-token agent requests are not cookie-authenticated
 *      and have no CSRF surface. See "Exemptions" below.
 *   3. Request body limits (`bodyLimit`): 64 KB for auth/account-password/
 *      booking/credential endpoints, 16 MB for the rest of the API. Both the
 *      declared `Content-Length` and the actual streamed byte count are
 *      enforced. `/api/admin/restore` (NDJSON up to 2 GiB, streamed with its
 *      own cap) and `/api/forms/*` (public submissions, 64 KB cap handled
 *      inside the router with its own 400 `body_too_large` contract) are
 *      exempt from the global limit.
 *
 * Exemptions (kept deliberately narrow and documented in docs/security.md):
 *
 *   - `/api/forms/*`  public forms endpoint; its router does per-form CORS /
 *                     Origin validation and its own 64 KB body cap.
 *   - `/api/book/*`   public booking endpoint; no cookies, JSON-only route,
 *                     own per-IP rate limit + horizon.
 *   - `POST /api/admin/restore`  bulk NDJSON restore; `application/x-ndjson`
 *                     or gzip, streamed, capped by `RESTORE_MAX_BYTES` (2 GiB).
 *
 * The edge (Caddy) mirrors the same response headers and adds a coarse body
 * cap; `docs/security.md` lists the exact values and how to verify them.
 */

import type {Context, MiddlewareHandler} from 'hono';
import type {AppEnv} from './env.js';
import {readEnv} from './env.js';
import type {AppVariables} from './roles.js';

type SecurityEnv = {Bindings: AppEnv; Variables: AppVariables};

// ---------------------------------------------------------------------------
// Response headers
// ---------------------------------------------------------------------------

/** HSTS: one year, subdomains included. Emitted over HTTPS only. */
export const HSTS_VALUE = 'max-age=31536000; includeSubDomains';

/**
 * Content-Security-Policy for the whole app (and the email `srcdoc` iframe,
 * which inherits it).
 *
 *   script-src 'self'          the SPA is an external module bundle; no inline
 *                              script, no eval. Email scripts never reach the
 *                              DOM (sanitizer + sandbox without allow-scripts).
 *   style-src 'self' 'unsafe-inline'
 *                              the SPA uses React style attributes and the
 *                              email frame embeds sanitized author <style> and
 *                              inline styles; there is no remote stylesheet.
 *   img-src ... https: http:   email bodies keep remote images on by default
 *                              (and the sanitizer allows http(s) image URLs);
 *                              `cid:` images resolve to the same-origin
 *                              attachment endpoint; data:/blob: for inline
 *                              previews.
 *   font-src 'self' data:      no remote webfonts (none are used).
 *   connect-src 'self'         every API call is same-origin; no CORS surface
 *                              except the public forms endpoint (which the
 *                              browser posts to cross-origin, not fetched
 *                              from this app).
 *   frame-src 'self'           only same-origin/srcdoc frames; email HTML is
 *                              rendered in a sandboxed srcdoc iframe.
 *   frame-ancestors 'none'     nothing may embed the app (X-Frame-Options DENY
 *                              mirrors it for older clients). The booking page
 *                              is a normal top-level page, not an embed.
 *   base-uri 'self', form-action 'self', object-src 'none'
 *                              no <base> hijack, no cross-origin form posts, no
 *                              plugins.
 */
export const CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob: https: http:",
  "font-src 'self' data:",
  "connect-src 'self'",
  "frame-src 'self'",
  "frame-ancestors 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "object-src 'none'",
].join('; ');

export const X_FRAME_OPTIONS = 'DENY';
export const X_CONTENT_TYPE_OPTIONS = 'nosniff';
export const REFERRER_POLICY = 'strict-origin-when-cross-origin';
export const PERMISSIONS_POLICY =
  'camera=(), microphone=(), geolocation=(), payment=(), usb=()';

/**
 * Applies the security headers that are missing, leaving route-specific values
 * untouched (`serveStatic` ETag/Cache-Control, attachment `Content-Disposition`,
 * a route's own CSP, cookies, …).
 */
export function applySecurityHeaders(
  headers: Headers,
  options: {https: boolean},
): void {
  if (options.https && !headers.has('strict-transport-security')) {
    headers.set('Strict-Transport-Security', HSTS_VALUE);
  }
  if (!headers.has('content-security-policy')) {
    headers.set('Content-Security-Policy', CONTENT_SECURITY_POLICY);
  }
  if (!headers.has('x-frame-options')) headers.set('X-Frame-Options', X_FRAME_OPTIONS);
  if (!headers.has('x-content-type-options')) {
    headers.set('X-Content-Type-Options', X_CONTENT_TYPE_OPTIONS);
  }
  if (!headers.has('referrer-policy')) headers.set('Referrer-Policy', REFERRER_POLICY);
  if (!headers.has('permissions-policy')) {
    headers.set('Permissions-Policy', PERMISSIONS_POLICY);
  }
  headers.delete('x-powered-by');
}

/**
 * Returns `response` with security headers applied. Responses whose headers are
 * immutable (e.g. a `fetch()` result in Workers) are cloned with copied headers.
 */
export function secureResponse(response: Response, https: boolean): Response {
  try {
    applySecurityHeaders(response.headers, {https});
    return response;
  } catch {
    const headers = new Headers(response.headers);
    applySecurityHeaders(headers, {https});
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  }
}

function firstHeaderValue(value: string | null | undefined): string {
  if (!value) return '';
  return value.split(',')[0]?.trim() ?? '';
}

/**
 * Whether the request reached us over HTTPS. Trusts `X-Forwarded-Proto` from the
 * reverse proxy, then the request URL, then an `https://` APP_URL (so a
 * production build behind a proxy that does not forward the header still emits
 * HSTS). Plain-HTTP localhost dev gets no HSTS.
 */
export function requestIsHttps(
  url: string,
  headers: Headers,
  appUrl?: string,
): boolean {
  const forwarded = firstHeaderValue(headers.get('x-forwarded-proto')).toLowerCase();
  if (forwarded === 'https') return true;
  if (forwarded === 'http') return false;
  try {
    if (new URL(url).protocol === 'https:') return true;
  } catch {
    // Fall through to APP_URL.
  }
  return typeof appUrl === 'string' && appUrl.trim().toLowerCase().startsWith('https://');
}

export function isHttpsRequest(c: Context): boolean {
  return requestIsHttps(
    c.req.url,
    c.req.raw.headers,
    readEnv(c.env as AppEnv | undefined, 'APP_URL'),
  );
}

/** Applies the security headers to every response that leaves the Hono app. */
export const securityHeaders: MiddlewareHandler<SecurityEnv> = async (c, next) => {
  await next();
  const secured = secureResponse(c.res, isHttpsRequest(c));
  if (secured !== c.res) c.res = secured;
};

// ---------------------------------------------------------------------------
// CSRF: Origin / Sec-Fetch-Site / Content-Type
// ---------------------------------------------------------------------------

/** Cookie names that authenticate a browser session (session + switch cookie). */
export const SESSION_COOKIE_NAME = 'morrow_session';
export const ACCOUNT_COOKIE_NAME = 'morrow_account';

const MUTATION_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

/** Public endpoints with their own CORS/Origin handling; skipped entirely. */
function isPublicOriginOwned(path: string): boolean {
  return (
    path === '/api/forms' ||
    path.startsWith('/api/forms/') ||
    path === '/api/book' ||
    path.startsWith('/api/book/')
  );
}

/** Endpoints that legitimately take a non-JSON body (or handle it themselves). */
function isNonJsonBodyExempt(path: string): boolean {
  return (
    path === '/api/admin/restore' ||
    isPublicOriginOwned(path)
  );
}

/**
 * Unauthenticated credential endpoints: JSON is mandatory (even when the body
 * is empty) so a cross-site HTML form cannot sign a victim in or redeem a
 * one-time link. The admin/self password endpoints are covered by the generic
 * cookie-authenticated JSON rule below.
 */
const JSON_REQUIRED_UNAUTHENTICATED = new Set([
  '/api/setup',
  '/api/auth/login',
  // The 2FA login step is unauthenticated (challenge-based): JSON-only too, so a
  // form cannot probe/submit codes cross-site.
  '/api/auth/2fa/verify',
  '/api/auth/accept-invite',
  '/api/auth/reset-password',
]);

function cookieNames(c: Context): Set<string> {
  const header = c.req.header('cookie');
  const names = new Set<string>();
  if (!header) return names;
  for (const part of header.split(';')) {
    const name = part.split('=')[0]?.trim();
    if (name) names.add(name);
  }
  return names;
}

function hasAuthCookie(c: Context): boolean {
  const names = cookieNames(c);
  return names.has(SESSION_COOKIE_NAME) || names.has(ACCOUNT_COOKIE_NAME);
}

function normalizeOrigin(value: string): string | null {
  try {
    const url = new URL(value);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    return url.origin;
  } catch {
    return null;
  }
}

/**
 * Origins this request is allowed to have come from: the configured public
 * origin, the request's own URL, and the (possibly proxied) Host. `X-Forwarded-*`
 * is what Caddy sends for the public scheme/hostname while the Node server sees
 * `http://app:3000`.
 */
function allowedOrigins(c: Context): Set<string> {
  const allowed = new Set<string>();
  const configured = readEnv(c.env as AppEnv | undefined, 'APP_URL');
  if (configured) {
    const origin = normalizeOrigin(configured);
    if (origin) allowed.add(origin);
  }
  try {
    allowed.add(new URL(c.req.url).origin);
  } catch {
    // A malformed request URL cannot be trusted; Host/forwarded below still apply.
  }
  const forwardedHost = firstHeaderValue(c.req.header('x-forwarded-host'));
  const host = forwardedHost || firstHeaderValue(c.req.header('host'));
  if (host) {
    const forwardedProto = firstHeaderValue(c.req.header('x-forwarded-proto')).toLowerCase();
    let proto = forwardedProto === 'https' || forwardedProto === 'http' ? forwardedProto : '';
    if (!proto) {
      try {
        proto = new URL(c.req.url).protocol === 'https:' ? 'https' : 'http';
      } catch {
        proto = 'http';
      }
    }
    const origin = normalizeOrigin(`${proto}://${host}`);
    if (origin) allowed.add(origin);
  }
  return allowed;
}

function crossOriginResponse(c: Context): Response {
  return c.json(
    {
      error: 'cross_origin_request',
      message: 'Cross-origin requests are not allowed for this endpoint.',
    },
    403,
  );
}

function unsupportedMediaTypeResponse(c: Context, message: string): Response {
  return c.json({error: 'unsupported_media_type', message}, 415);
}

/** True when the body is `application/json` (parameters such as charset allowed). */
export function isJsonContentType(value: string | undefined): boolean {
  if (!value) return false;
  const mediaType = value.split(';')[0]?.trim().toLowerCase() ?? '';
  return mediaType === 'application/json';
}

/**
 * True when the request carries a body (or explicitly declares a content type):
 * a browser form always sends one or both, so an empty form POST to a
 * no-body endpoint is still rejected. Endpoints that are legitimately called
 * with no body and no headers (`POST /api/send/verify`, `DELETE …`) pass.
 */
function hasBodyOrContentType(c: Context): boolean {
  if (c.req.header('content-type') !== undefined) return true;
  if (c.req.header('transfer-encoding') !== undefined) return true;
  const declared = c.req.header('content-length');
  if (declared === undefined) return false;
  const length = Number(declared);
  return Number.isFinite(length) && length > 0;
}

/**
 * CSRF guard for API mutations. See the file header for the exact rules.
 *
 * Runs before the body-limit middleware so a cross-origin or form-encoded
 * mutation is rejected without reading its body.
 */
export const csrfProtection: MiddlewareHandler<SecurityEnv> = async (c, next) => {
  const method = c.req.method.toUpperCase();
  if (!MUTATION_METHODS.has(method)) return next();

  const path = c.req.path;
  if (isPublicOriginOwned(path)) return next();

  const cookieAuth = hasAuthCookie(c);

  // 1. Origin + Sec-Fetch-Site for browser-cookie requests (CSRF).
  if (cookieAuth) {
    const fetchSite = c.req.header('sec-fetch-site')?.trim().toLowerCase();
    if (fetchSite === 'cross-site') return crossOriginResponse(c);

    const origin = c.req.header('origin');
    if (origin !== undefined) {
      const normalized = normalizeOrigin(origin);
      if (normalized === null || !allowedOrigins(c).has(normalized)) {
        return crossOriginResponse(c);
      }
    }
  }

  // 2. Content-Type: JSON for cookie-authenticated mutations and for the
  //    unauthenticated login/setup/invite/reset endpoints.
  const jsonRequiredUnauthenticated = JSON_REQUIRED_UNAUTHENTICATED.has(path);
  if (isNonJsonBodyExempt(path)) return next();

  if (jsonRequiredUnauthenticated) {
    if (!isJsonContentType(c.req.header('content-type'))) {
      return unsupportedMediaTypeResponse(
        c,
        'Content-Type must be application/json for this endpoint.',
      );
    }
  } else if (cookieAuth && hasBodyOrContentType(c)) {
    if (!isJsonContentType(c.req.header('content-type'))) {
      return unsupportedMediaTypeResponse(
        c,
        'Content-Type must be application/json for authenticated API mutations.',
      );
    }
  }

  return next();
};

// ---------------------------------------------------------------------------
// Request body limits
// ---------------------------------------------------------------------------

/** Auth, account-password, booking and credential endpoints: tiny JSON bodies. */
export const SMALL_BODY_LIMIT_BYTES = 64 * 1024;
/** Default API ceiling: covers 5 MiB of base64 attachments (~6.7 MB) + JSON. */
export const DEFAULT_BODY_LIMIT_BYTES = 16 * 1024 * 1024;

const SMALL_BODY_PREFIXES = [
  '/api/auth/',
  '/api/setup',
  '/api/book/',
  '/api/app-passwords',
  '/api/agent-tokens',
];

const SMALL_BODY_PATTERNS = [
  /^\/api\/admin\/accounts\/[^/]+\/(?:password|invite|password-reset|2fa\/reset)$/,
];

/** Body limit for one path, or `null` when the global limit does not apply. */
export function bodyLimitForPath(path: string): number | null {
  // Restore streams NDJSON up to RESTORE_MAX_BYTES (2 GiB) with its own cap.
  if (path === '/api/admin/restore') return null;
  // Public forms enforce their own 64 KB cap and answer 400 `body_too_large`.
  if (path === '/api/forms' || path.startsWith('/api/forms/')) return null;
  if (SMALL_BODY_PREFIXES.some(prefix => path === prefix || path.startsWith(prefix))) {
    return SMALL_BODY_LIMIT_BYTES;
  }
  if (SMALL_BODY_PATTERNS.some(pattern => pattern.test(path))) return SMALL_BODY_LIMIT_BYTES;
  return DEFAULT_BODY_LIMIT_BYTES;
}

function bodyTooLargeResponse(c: Context, limit: number): Response {
  const kb = limit / 1024;
  const label = kb >= 1024 ? `${Math.round(kb / 1024)} MB` : `${Math.round(kb)} KB`;
  return c.json(
    {
      error: 'payload_too_large',
      message: `The request body is larger than ${label}.`,
      limit,
    },
    413,
  );
}

function concatChunks(chunks: readonly Uint8Array[], total: number): ArrayBuffer {
  const combined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return combined.buffer as ArrayBuffer;
}

/**
 * Buffers the body up to the path's limit and rebuilds `c.req.raw` for the
 * downstream handler. Buffering lets us enforce the *actual* byte count even
 * when `Content-Length` is absent (chunked) or lies; the rebuilt request carries
 * the real `Content-Length`, so route-level pre-checks (e.g. the agent API's
 * 2 MB / 8 MB limits) also see the true size.
 */
export const bodyLimit: MiddlewareHandler<SecurityEnv> = async (c, next) => {
  const method = c.req.method.toUpperCase();
  if (!MUTATION_METHODS.has(method)) return next();

  const path = c.req.path;
  const limit = bodyLimitForPath(path);
  if (limit === null) return next();

  const raw = c.req.raw;
  const declaredHeader = raw.headers.get('content-length');
  if (declaredHeader !== null) {
    const declared = Number(declaredHeader);
    if (Number.isFinite(declared) && declared > limit) {
      // Reject before reading the body; Node closes/limits the upload.
      try {
        await raw.body?.cancel();
      } catch {
        // Already consumed or unavailable; the 413 is still correct.
      }
      return bodyTooLargeResponse(c, limit);
    }
  }

  if (raw.body === null) return next();

  const reader = raw.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let tooLarge = false;
  for (;;) {
    const {done, value} = await reader.read();
    if (done) break;
    if (!value || value.byteLength === 0) continue;
    total += value.byteLength;
    if (total > limit) {
      tooLarge = true;
      try {
        await reader.cancel();
      } catch {
        // Body already closed.
      }
      break;
    }
    chunks.push(value);
  }
  if (tooLarge) return bodyTooLargeResponse(c, limit);

  const body = total > 0 ? concatChunks(chunks, total) : undefined;
  const headers = new Headers(raw.headers);
  // The rebuilt request is in memory: replace the transfer framing with the
  // real byte count (content-length is computed by the Request if omitted, but
  // route pre-checks read the header explicitly).
  headers.delete('transfer-encoding');
  headers.delete('content-length');
  if (body !== undefined) headers.set('content-length', String(total));
  try {
    c.req.raw = new Request(raw.url, {
      method: raw.method,
      headers,
      body,
      redirect: raw.redirect,
    });
  } catch (error) {
    // Some runtimes reject a hand-set content-length on a synthetic Request;
    // fall back to a request without it (the body itself is already bounded).
    headers.delete('content-length');
    c.req.raw = new Request(raw.url, {
      method: raw.method,
      headers,
      body,
      redirect: raw.redirect,
    });
    console.warn('[security] rebuilt request without content-length', error);
  }
  return next();
};
