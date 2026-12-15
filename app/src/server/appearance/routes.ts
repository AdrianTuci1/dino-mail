/**
 * Appearance endpoints: per-account theme, background image and background
 * opacity (Settings → Appearance).
 *
 *   GET  /api/settings/appearance             session; the acting account's
 *                                             theme, themes catalogue, background
 *                                             URL/state and defaults
 *   PUT  /api/settings/appearance             session; validate + save theme,
 *                                             background ({mimeType, contentBase64}
 *                                             or null) and/or backgroundOpacity
 *   GET  /api/settings/appearance/background  session; raw background bytes for
 *                                             the acting account (no-store, ETag)
 *   HEAD /api/settings/appearance/background  headers only (same metadata)
 *
 * Acting-account semantics match the other account settings (sender identity,
 * app passwords, agent tokens): the theme belongs to the mailbox selected in the
 * topbar switcher (`morrow_account` cookie). A member reads the appearance of
 * the account they are acting as; editing your own account is always allowed,
 * and owner/admin may edit the account they switched to. A read-only grantee
 * cannot mutate it (the mail permission check in `actingAccount` requires
 * read_write for PUT).
 *
 * The background URL is same-origin (`/api/settings/appearance/background?v=…`)
 * and protected by the session cookie like every other session endpoint: the
 * browser sends it for CSS `background-image` and `<img>` previews on the app's
 * own origin. It is never exposed publicly (unlike `/api/branding/avatar`).
 */

import {Hono} from 'hono';
import type {Context} from 'hono';
import {HTTPException} from 'hono/http-exception';
import {readSession} from '../auth/session.js';
import {can, isRole, type AppVariables} from '../roles.js';
import type {AppEnv} from '../env.js';
import {actingAccount} from '../mail/routes.js';
import {
  appearanceDefaults,
  getAppearance,
  getBackground,
  saveAppearance,
  THEMES,
  themeIdList,
  type AccountAppearance,
  type AppearancePatch,
  type BackgroundMimeType,
} from './store.js';
import {isThemeId} from './themes.js';
import {backgroundEtag, parseBackgroundInput} from './image.js';

type AppearanceEnv = {Bindings: AppEnv; Variables: AppVariables};
type AppearanceContext = Context<AppearanceEnv>;

export const appearanceRoutes = new Hono<AppearanceEnv>();

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The acting account, or the JSON response when this session may not edit it. */
type ActingResult =
  | {ok: true; accountId: string}
  | {ok: false; response: Response};

/**
 * Same rule as sender identity: your own account is always editable; editing a
 * different account (switched via the topbar) needs owner/admin. The dev session
 * ("dev", AUTH_DISABLED=1) is the seeded owner.
 */
function canManageAppearance(accountId: string, role: string, sessionAccountId: string): boolean {
  if (sessionAccountId === 'dev' || accountId === sessionAccountId) return true;
  return isRole(role) && can(role, 'accounts.read');
}

function actingAppearanceAccount(c: AppearanceContext, manage: boolean): ActingResult {
  const session = readSession(c);
  if (!session) {
    return {
      ok: false,
      response: c.json({error: 'unauthenticated', message: 'Sign in to change appearance.'}, 401),
    };
  }
  let account;
  try {
    account = actingAccount(c);
  } catch (error) {
    if (error instanceof HTTPException) return {ok: false, response: error.getResponse()};
    throw error;
  }
  if (manage && !canManageAppearance(account.id, session.role, session.accountId)) {
    return {
      ok: false,
      response: c.json(
        {
          error: 'forbidden',
          message:
            'Appearance can be edited for your own account; switching accounts needs owner/admin.',
        },
        403,
      ),
    };
  }
  return {ok: true, accountId: account.id};
}

/** Response shape of GET/PUT /api/settings/appearance. */
export function appearanceResponse(accountId: string, appearance?: AccountAppearance) {
  const resolved = appearance ?? getAppearance(accountId);
  const hasBackground =
    resolved.backgroundMime !== null &&
    resolved.backgroundBytes !== null &&
    resolved.backgroundBytes.byteLength > 0;
  const updatedAt = resolved.updatedAt;
  return {
    /** The mailbox these preferences belong to (the acting account). */
    accountId,
    theme: resolved.theme,
    /** Catalogue for the Settings picker (ids accepted by PUT). */
    themes: THEMES,
    // Same-origin, session-protected, versioned by updated_at. Null when no
    // background is stored for this account.
    backgroundUrl:
      hasBackground && updatedAt !== null
        ? `/api/settings/appearance/background?v=${updatedAt}`
        : null,
    hasBackground,
    backgroundOpacity: resolved.backgroundOpacity,
    defaults: appearanceDefaults(),
    updatedAt,
  };
}

// ---------------------------------------------------------------------------
// GET /api/settings/appearance
// ---------------------------------------------------------------------------
appearanceRoutes.get('/api/settings/appearance', c => {
  const resolved = actingAppearanceAccount(c, false);
  if (!resolved.ok) return resolved.response;
  return c.json(appearanceResponse(resolved.accountId));
});

// ---------------------------------------------------------------------------
// PUT /api/settings/appearance
// ---------------------------------------------------------------------------
appearanceRoutes.put('/api/settings/appearance', async c => {
  const resolved = actingAppearanceAccount(c, true);
  if (!resolved.ok) return resolved.response;

  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    return c.json({error: 'invalid_request', message: 'The request body must be JSON.'}, 400);
  }
  if (!isRecord(body)) {
    return c.json(
      {error: 'invalid_request', message: 'The request body must be a JSON object.'},
      400,
    );
  }

  const patch: AppearancePatch = {};
  let changed = false;

  if (body.theme !== undefined) {
    if (!isThemeId(body.theme)) {
      return c.json(
        {
          error: 'invalid_theme',
          message: `Unknown theme ${JSON.stringify(body.theme)}. Valid themes: ${themeIdList()}.`,
        },
        400,
      );
    }
    patch.theme = body.theme;
    changed = true;
  }

  if (body.background !== undefined) {
    if (body.background === null) {
      patch.background = null;
    } else {
      const parsed = parseBackgroundInput(body.background);
      if (!parsed.ok) return c.json({error: parsed.code, message: parsed.message}, parsed.status);
      patch.background = {
        mimeType: parsed.mimeType as BackgroundMimeType,
        bytes: parsed.bytes,
      };
    }
    changed = true;
  }

  if (body.backgroundOpacity !== undefined) {
    const value = body.backgroundOpacity;
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1) {
      return c.json(
        {
          error: 'invalid_opacity',
          message: '"backgroundOpacity" must be a number between 0 and 1.',
        },
        400,
      );
    }
    patch.backgroundOpacity = value;
    changed = true;
  }

  // PUT {} (or only unknown fields) is a no-op that echoes the current state.
  if (!changed) return c.json(appearanceResponse(resolved.accountId));

  const saved = saveAppearance(resolved.accountId, patch);
  return c.json(appearanceResponse(resolved.accountId, saved));
});

// ---------------------------------------------------------------------------
// GET/HEAD /api/settings/appearance/background
// ---------------------------------------------------------------------------
function etagMatches(header: string | undefined, etag: string): boolean {
  if (!header) return false;
  return header
    .split(',')
    .map(part => part.trim())
    .some(part => part === '*' || part.replace(/^W\//, '') === etag);
}

appearanceRoutes.on(['GET', 'HEAD'], '/api/settings/appearance/background', c => {
  const resolved = actingAppearanceAccount(c, false);
  if (!resolved.ok) return resolved.response;
  const background = getBackground(resolved.accountId);
  if (!background) {
    return c.json(
      {error: 'not_found', message: 'No background image is set for this mailbox.'},
      404,
    );
  }
  const etag = backgroundEtag(background.bytes);
  const headers: Record<string, string> = {
    'Content-Type': background.mime,
    // Per-account bytes behind a session: never shareable and never cached.
    // The `?v=<updated_at>` URL already busts on every save; `no-store` makes
    // sure switching mailboxes can never show the previous account's image.
    'Cache-Control': 'private, no-store',
    Vary: 'Cookie',
    ETag: etag,
    'X-Content-Type-Options': 'nosniff',
  };
  if (etagMatches(c.req.header('if-none-match'), etag)) return c.body(null, 304, headers);
  if (c.req.method === 'HEAD') {
    return c.body(null, 200, {
      ...headers,
      'Content-Length': String(background.bytes.byteLength),
    });
  }
  // Detached ArrayBuffer copy: never widen a view into a larger buffer.
  const body = background.bytes.buffer.slice(
    background.bytes.byteOffset,
    background.bytes.byteOffset + background.bytes.byteLength,
  ) as ArrayBuffer;
  return c.body(body, 200, headers);
});
