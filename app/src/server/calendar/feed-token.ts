/**
 * Signed, per-account tokens for the public .ics feed.
 *
 * External calendar clients (Apple Calendar, Google Calendar) cannot send the
 * app's session cookie, so the feed also accepts a capability URL:
 *
 *   token = base64url(HMAC-SHA256(SESSION_SECRET, "feed:<accountId>"))
 *   url   = /api/calendar/feed.ics?token=<token>
 *
 * The token is derived, not stored, so rotating SESSION_SECRET revokes every
 * subscription at once. It only grants the read-only feed of that one account.
 *
 * If SESSION_SECRET is unset the app already runs with an ephemeral cookie key
 * (see auth/session.ts); this module does the same so local dev works, at the
 * cost of tokens dying on restart. Node-only (node:crypto).
 */

import {createHmac, randomBytes, timingSafeEqual} from 'node:crypto';
import {readEnv, type AppEnv} from '../env.js';
import {db} from '../mail/db.js';

const TOKEN_CONTEXT = 'feed:';
const MAX_TOKEN_LENGTH = 200;

let ephemeralSecret: string | undefined;

/** The HMAC key: SESSION_SECRET, or a per-process fallback for local dev. */
function tokenSecret(env: AppEnv | undefined): string {
  const configured = readEnv(env, 'SESSION_SECRET');
  if (configured) return configured;
  if (!ephemeralSecret) {
    ephemeralSecret = randomBytes(32).toString('hex');
    console.warn(
      '[calendar] SESSION_SECRET is not set: feed tokens use an ephemeral key and will not survive a restart.',
    );
  }
  return ephemeralSecret;
}

/** The feed token for one account. Deterministic for a given SESSION_SECRET. */
export function feedToken(env: AppEnv | undefined, accountId: string): string {
  return createHmac('sha256', tokenSecret(env))
    .update(`${TOKEN_CONTEXT}${accountId}`)
    .digest('base64url');
}

/** Constant-time check of `token` against one account. */
export function verifyFeedToken(env: AppEnv | undefined, accountId: string, token: string): boolean {
  const expected = feedToken(env, accountId);
  const given = Buffer.from(token);
  const wanted = Buffer.from(expected);
  if (given.length !== wanted.length) return false;
  return timingSafeEqual(given, wanted);
}

/** Resolves a feed token to an account id, or null when it matches none. */
export function resolveFeedToken(env: AppEnv | undefined, token: string): string | null {
  if (token.length === 0 || token.length > MAX_TOKEN_LENGTH) return null;
  const rows = db.prepare('SELECT id FROM accounts').all() as unknown as Array<{id: string}>;
  for (const row of rows) {
    if (verifyFeedToken(env, row.id, token)) return row.id;
  }
  return null;
}

/** The tokenized feed URL path for an account. */
export function feedPath(env: AppEnv | undefined, accountId: string): string {
  return `/api/calendar/feed.ics?token=${feedToken(env, accountId)}`;
}
