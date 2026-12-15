/**
 * Sender identity endpoints.
 *
 *   GET /api/settings/identity   session; the acting account's display name,
 *                                signature, avatar URL and env defaults
 *   PUT /api/settings/identity   session; validate + save display name,
 *                                signature text and/or profile image
 *   GET /api/branding/avatar     public (no session): the raw profile image
 *                                embedded in email signatures, with long cache,
 *                                ETag and Last-Modified; 404 when none
 *
 * Acting-account semantics match the other account settings (app passwords,
 * agent tokens): a member edits their own account; owner/admin may edit the
 * account they switched to with the `morrow_account` cookie. The permission
 * part of that comes from `actingAccount()`; the extra owner/admin rule keeps a
 * member from editing a shared account's branding through a grant.
 *
 * `GET /api/branding/avatar` is deliberately unauthenticated: mail clients load
 * `<img src="APP_URL/api/branding/avatar?v=…">` without cookies. It serves the
 * installation-wide profile image (see `getPublicAvatar`).
 */

import {Hono} from 'hono';
import type {Context} from 'hono';
import {HTTPException} from 'hono/http-exception';
import {readSession} from '../auth/session.js';
import {can, isRole, type AppVariables} from '../roles.js';
import type {AppEnv} from '../env.js';
import {actingAccount} from '../mail/routes.js';
import {
  DISPLAY_NAME_MAX,
  SIGNATURE_TEXT_MAX,
  getIdentity,
  getPublicAvatar,
  identityDefaults,
  normalizeDisplayName,
  normalizeSignatureText,
  saveIdentity,
  type AccountIdentity,
  type IdentityPatch,
} from './store.js';
import {avatarEtag, parseAvatarInput} from './avatar.js';

type BrandingEnv = {Bindings: AppEnv; Variables: AppVariables};
type BrandingContext = Context<BrandingEnv>;

export const brandingRoutes = new Hono<BrandingEnv>();

/**
 * Public origin for the avatar URL: APP_URL from the bindings, then
 * process.env (the Node entry has no Hono bindings), then the reverse proxy's
 * forwarded scheme + Host, and only then the request URL (which behind Caddy
 * still says http:// even though the browser is on https).
 */
function appBaseUrl(c: BrandingContext): string {
  const fromBinding = typeof c.env?.APP_URL === 'string' && c.env.APP_URL.length > 0 ? c.env.APP_URL : undefined;
  const fromEnv = typeof process.env.APP_URL === 'string' && process.env.APP_URL.length > 0 ? process.env.APP_URL : undefined;
  let origin = fromBinding ?? fromEnv;
  if (!origin) {
    const forwardedProto = c.req.header('x-forwarded-proto')?.split(',')[0]?.trim();
    const host = c.req.header('x-forwarded-host')?.split(',')[0]?.trim() ?? c.req.header('host');
    if (forwardedProto && host) origin = `${forwardedProto}://${host}`;
  }
  return (origin ?? new URL(c.req.url).origin).replace(/\/+$/, '');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The acting account, or the 403 response when this session may not edit it. */
type ActingResult =
  | {ok: true; accountId: string}
  | {ok: false; response: Response};

function canManageIdentity(accountId: string, role: string, sessionAccountId: string): boolean {
  // AUTH_DISABLED resolves the dev session ("dev") as the seeded owner.
  if (sessionAccountId === 'dev' || accountId === sessionAccountId) return true;
  return isRole(role) && can(role, 'accounts.read');
}

function actingIdentityAccount(c: BrandingContext): ActingResult {
  const session = readSession(c);
  if (!session) {
    return {
      ok: false,
      response: c.json({error: 'unauthenticated', message: 'Sign in to edit sender identity.'}, 401),
    };
  }
  let account;
  try {
    account = actingAccount(c);
  } catch (error) {
    if (error instanceof HTTPException) return {ok: false, response: error.getResponse()};
    throw error;
  }
  if (!canManageIdentity(account.id, session.role, session.accountId)) {
    return {
      ok: false,
      response: c.json(
        {
          error: 'forbidden',
          message: 'Sender identity can be edited for your own account; switching accounts needs owner/admin.',
        },
        403,
      ),
    };
  }
  return {ok: true, accountId: account.id};
}

/** Response shape of GET/PUT /api/settings/identity. */
export function identityResponse(c: BrandingContext, accountId: string, identity?: AccountIdentity) {
  const resolved = identity ?? getIdentity(accountId, c.env);
  const hasAvatar =
    resolved.avatarMime !== null &&
    resolved.avatarBytes !== null &&
    resolved.avatarBytes.byteLength > 0;
  const updatedAt = resolved.updatedAt;
  return {
    displayName: resolved.displayName,
    signatureText: resolved.signatureText,
    avatarUrl:
      hasAvatar && updatedAt !== null
        ? `${appBaseUrl(c)}/api/branding/avatar?v=${updatedAt}`
        : null,
    hasAvatar,
    defaults: identityDefaults(c.env),
    updatedAt,
  };
}

// ---------------------------------------------------------------------------
// GET /api/settings/identity
// ---------------------------------------------------------------------------
brandingRoutes.get('/api/settings/identity', c => {
  const resolved = actingIdentityAccount(c);
  if (!resolved.ok) return resolved.response;
  return c.json(identityResponse(c, resolved.accountId));
});

// ---------------------------------------------------------------------------
// PUT /api/settings/identity
// ---------------------------------------------------------------------------
brandingRoutes.put('/api/settings/identity', async c => {
  const resolved = actingIdentityAccount(c);
  if (!resolved.ok) return resolved.response;

  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    return c.json({error: 'invalid_request', message: 'The request body must be JSON.'}, 400);
  }
  if (!isRecord(body)) {
    return c.json({error: 'invalid_request', message: 'The request body must be a JSON object.'}, 400);
  }

  const patch: IdentityPatch = {};
  let changed = false;

  if (body.displayName !== undefined) {
    if (typeof body.displayName !== 'string') {
      return c.json({error: 'invalid_display_name', message: '"displayName" must be a string.'}, 400);
    }
    if (/[\u0000-\u001f\u007f]/.test(body.displayName)) {
      return c.json(
        {
          error: 'invalid_display_name',
          message: 'Display name cannot contain line breaks or control characters.',
        },
        400,
      );
    }
    const value = normalizeDisplayName(body.displayName);
    if (value.length > DISPLAY_NAME_MAX) {
      return c.json(
        {
          error: 'invalid_display_name',
          message: `Display name must be at most ${DISPLAY_NAME_MAX} characters.`,
        },
        400,
      );
    }
    patch.displayName = value;
    changed = true;
  }

  if (body.signatureText !== undefined) {
    if (typeof body.signatureText !== 'string') {
      return c.json({error: 'invalid_signature', message: '"signatureText" must be a string.'}, 400);
    }
    const normalized = normalizeSignatureText(body.signatureText);
    if (body.signatureText.length > SIGNATURE_TEXT_MAX || normalized.length > SIGNATURE_TEXT_MAX) {
      return c.json(
        {
          error: 'invalid_signature',
          message: `Signature text must be at most ${SIGNATURE_TEXT_MAX} characters.`,
        },
        400,
      );
    }
    patch.signatureText = normalized;
    changed = true;
  }

  if (body.avatar !== undefined) {
    if (body.avatar === null) {
      patch.avatar = null;
    } else {
      const parsed = parseAvatarInput(body.avatar);
      if (!parsed.ok) return c.json({error: parsed.code, message: parsed.message}, parsed.status);
      patch.avatar = {mimeType: parsed.mimeType, bytes: parsed.bytes};
    }
    changed = true;
  }

  // PUT {} (or only unknown fields) is a no-op that echoes the current state.
  if (!changed) return c.json(identityResponse(c, resolved.accountId));

  const saved = saveIdentity(resolved.accountId, patch, c.env);
  return c.json(identityResponse(c, resolved.accountId, saved));
});

// ---------------------------------------------------------------------------
// GET /api/branding/avatar — public, no session
// ---------------------------------------------------------------------------
function etagMatches(header: string | undefined, etag: string): boolean {
  if (!header) return false;
  return header
    .split(',')
    .map(part => part.trim())
    .some(part => part === '*' || part.replace(/^W\//, '') === etag);
}

function modifiedSinceMatches(header: string | undefined, updatedAt: number): boolean {
  if (!header) return false;
  const since = Date.parse(header);
  if (Number.isNaN(since)) return false;
  // HTTP dates have second granularity; compare at that resolution.
  return Math.floor(updatedAt / 1000) * 1000 <= since;
}

brandingRoutes.on(['GET', 'HEAD'], '/api/branding/avatar', c => {
  const avatar = getPublicAvatar();
  if (!avatar) {
    return c.json(
      {error: 'not_found', message: 'No profile image has been uploaded yet.'},
      404,
    );
  }
  const etag = avatarEtag(avatar.bytes);
  const lastModified = new Date(avatar.updatedAt).toUTCString();
  const headers: Record<string, string> = {
    'Content-Type': avatar.mime,
    // The URL carries ?v=<updated_at>, so a changed image has a new URL; long
    // immutable caching is safe. ETag/Last-Modified let unversioned fetches
    // revalidate cheaply (304) without downloading the bytes again.
    'Cache-Control': 'public, max-age=31536000, immutable',
    ETag: etag,
    'Last-Modified': lastModified,
    'X-Content-Type-Options': 'nosniff',
  };
  const ifNoneMatch = c.req.header('if-none-match');
  const notModified =
    ifNoneMatch !== undefined
      ? etagMatches(ifNoneMatch, etag)
      : modifiedSinceMatches(c.req.header('if-modified-since'), avatar.updatedAt);
  if (notModified) return c.body(null, 304, headers);
  if (c.req.method === 'HEAD') {
    return c.body(null, 200, {
      ...headers,
      'Content-Length': String(avatar.bytes.byteLength),
    });
  }
  // Detached ArrayBuffer copy: both Node and the Workers runtime accept it, and
  // it never widens a view into a larger buffer.
  const body = avatar.bytes.buffer.slice(
    avatar.bytes.byteOffset,
    avatar.bytes.byteOffset + avatar.bytes.byteLength,
  ) as ArrayBuffer;
  return c.body(body, 200, headers);
});
