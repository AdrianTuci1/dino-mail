/**
 * Sessions: an opaque random token in a signed, HttpOnly cookie; only a SHA-256
 * hash of the token is stored in SQLite.
 *
 * Two secrets have to leak for a stolen row to become a usable session:
 *   - the cookie token itself (never stored, only hashed), and
 *   - SESSION_SECRET, which HMACs the cookie value (`token.signature`). A database
 *     dump alone therefore cannot be replayed as a cookie.
 *
 * The cookie carries no payload: no user id, no role, no expiry. Everything is
 * resolved from the sessions row on each request.
 *
 * Node-only (node:sqlite), like the local store.
 */

import {createHash, createHmac, randomBytes, randomUUID, timingSafeEqual} from 'node:crypto';
import type {Context, Env} from 'hono';
import {deleteCookie, getCookie, setCookie} from 'hono/cookie';
import {readEnv, type AppEnv} from '../env.js';
import {db} from '../mail/db.js';
// Side-effect import: makes sure accounts/sessions have their auth columns and
// table before any read below runs. Idempotent.
import './schema.js';

export const SESSION_COOKIE = 'morrow_session';

/** 30 days, in both seconds (cookie) and milliseconds (row). */
const SESSION_TTL_SECONDS = 30 * 24 * 60 * 60;
const SESSION_TTL_MS = SESSION_TTL_SECONDS * 1000;

/** 32 random bytes -> 43 base64url chars, no dots. */
const TOKEN_BYTES = 32;

/** The account behind a request. `role` is validated against roles.ts by callers. */
export interface SessionUser {
  accountId: string;
  email: string;
  role: string;
}

/** Used by the dev-only AUTH_DISABLED escape hatch. */
const DEV_SESSION: SessionUser = {accountId: 'dev', email: 'dev@local', role: 'owner'};

let ephemeralSecret: string | undefined;

/**
 * The cookie-signing key. SESSION_SECRET is required in production; without it a
 * random per-process key is used so local dev still works, at the cost of
 * sessions dying on restart. (Never persisted: a key in the same SQLite file
 * would defeat the point of signing.)
 */
function cookieSecret(env: AppEnv | undefined): string {
  const configured = readEnv(env, 'SESSION_SECRET');
  if (configured) return configured;
  if (!ephemeralSecret) {
    ephemeralSecret = randomBytes(32).toString('hex');
    console.warn(
      '[auth] SESSION_SECRET is not set: using an ephemeral key, sessions will not survive a restart.',
    );
  }
  return ephemeralSecret;
}

/**
 * Reads a boolean flag that is not part of the typed AppEnv. Works for both
 * bound vars (Workers) and process.env (Node).
 */
function readFlag(env: AppEnv | undefined, key: string): boolean {
  const bound = (env as Record<string, unknown> | undefined)?.[key];
  const fromBindings = typeof bound === 'string' ? bound : undefined;
  const proc = (globalThis as {process?: {env?: Record<string, string | undefined>}}).process;
  const value = fromBindings ?? proc?.env?.[key];
  return value === '1' || value === 'true';
}

/**
 * Dev-only escape hatch: AUTH_DISABLED=1 makes every request an owner and skips
 * login entirely. Never set this on a public deployment; it exists so the UI can
 * be worked on before the first setup.
 */
export function authDisabled(env: AppEnv | undefined): boolean {
  return readFlag(env, 'AUTH_DISABLED');
}

function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

function sign(secret: string, token: string): string {
  return createHmac('sha256', secret).update(token).digest('base64url');
}

function sealCookie(env: AppEnv | undefined, token: string): string {
  return `${token}.${sign(cookieSecret(env), token)}`;
}

/** Returns the token only when the HMAC matches; otherwise null. */
function openCookie(env: AppEnv | undefined, value: string): string | null {
  const dot = value.lastIndexOf('.');
  if (dot <= 0) return null;
  const token = value.slice(0, dot);
  const signature = value.slice(dot + 1);
  const expected = sign(cookieSecret(env), token);
  if (signature.length !== expected.length) return null;
  return timingSafeEqual(Buffer.from(signature), Buffer.from(expected)) ? token : null;
}

function isHttps(env: AppEnv | undefined): boolean {
  const appUrl = readEnv(env, 'APP_URL');
  return typeof appUrl === 'string' && appUrl.startsWith('https://');
}

/** Client address for the sessions row (and login rate limiting). */
export function clientIp(c: Context): string {
  const forwarded = c.req.header('x-forwarded-for');
  if (forwarded) {
    const first = forwarded.split(',')[0];
    if (first && first.trim().length > 0) return first.trim();
  }
  return 'local';
}

function sessionMeta(c: Context): {ip: string; userAgent: string | null} {
  return {ip: clientIp(c), userAgent: c.req.header('user-agent') ?? null};
}

function setSessionCookie(c: Context, value: string): void {
  setCookie(c, SESSION_COOKIE, value, {
    path: '/',
    httpOnly: true,
    sameSite: 'Lax',
    maxAge: SESSION_TTL_SECONDS,
    // Only over HTTPS. APP_URL is the public origin of this app.
    secure: isHttps(c.env as AppEnv | undefined),
  });
}

/** Expires the cookie in the browser (the row is deleted separately). */
function clearSessionCookie(c: Context): void {
  deleteCookie(c, SESSION_COOKIE, {
    path: '/',
    httpOnly: true,
    sameSite: 'Lax',
    secure: isHttps(c.env as AppEnv | undefined),
  });
}

/** Creates a session row and returns the sealed cookie value to send. */
export function issueSession(env: AppEnv | undefined, accountId: string, meta: {ip: string; userAgent: string | null}): string {
  const token = randomBytes(TOKEN_BYTES).toString('base64url');
  const now = Date.now();
  db.prepare(
    `INSERT INTO sessions (id, account_id, token_hash, created_at, expires_at, ip, user_agent)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(randomUUID(), accountId, hashToken(token), now, now + SESSION_TTL_MS, meta.ip, meta.userAgent);
  return sealCookie(env, token);
}

interface SessionRow {
  session_id: string;
  account_id: string;
  email: string;
  role: string | null;
  disabled: number | null;
  expires_at: number;
}

/** Resolves a raw cookie value to an account, or null when invalid/expired. */
export function resolveSession(env: AppEnv | undefined, cookieValue: string | undefined): SessionUser | null {
  if (!cookieValue) return null;
  const token = openCookie(env, cookieValue);
  if (!token) return null;

  const row = db
    .prepare(
      `SELECT s.id AS session_id, s.expires_at,
              a.id AS account_id, a.email, a.role, a.disabled
         FROM sessions s
         JOIN accounts a ON a.id = s.account_id
        WHERE s.token_hash = ?`,
    )
    .get(hashToken(token)) as unknown as SessionRow | undefined;
  if (!row) return null;

  if (row.expires_at <= Date.now()) {
    db.prepare('DELETE FROM sessions WHERE id = ?').run(row.session_id);
    return null;
  }
  if (row.disabled === 1) return null;

  return {accountId: row.account_id, email: row.email, role: row.role ?? 'member'};
}

/** The session on this request, honouring the dev-only AUTH_DISABLED flag. */
export function readSession<E extends Env>(c: Context<E>): SessionUser | null {
  const env = c.env as AppEnv | undefined;
  if (authDisabled(env)) return DEV_SESSION;
  return resolveSession(env, getCookie(c, SESSION_COOKIE));
}

/** Creates a session for the account and sets the cookie on the response. */
export function startSession(c: Context, accountId: string): void {
  const value = issueSession(c.env as AppEnv | undefined, accountId, sessionMeta(c));
  setSessionCookie(c, value);
}

/** Deletes the session row the cookie points at and clears the cookie. */
export function endSession(c: Context): void {
  const env = c.env as AppEnv | undefined;
  const cookieValue = getCookie(c, SESSION_COOKIE);
  if (cookieValue) {
    const token = openCookie(env, cookieValue);
    if (token) {
      db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(hashToken(token));
    }
  }
  clearSessionCookie(c);
}

/**
 * Drops every session of an account: used when its password changes, so a stolen
 * cookie cannot outlive the credential it was obtained with. A caller that keeps
 * the current browser signed in (self-service password change) issues a fresh
 * session afterwards; the cookie for the old one is dead.
 */
export function endSessionsForAccount(accountId: string): number {
  const result = db.prepare('DELETE FROM sessions WHERE account_id = ?').run(accountId);
  return Number(result.changes);
}
