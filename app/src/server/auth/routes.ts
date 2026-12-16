/**
 * Auth routes: first-run setup, login, logout.
 *
 * Mounted under /api by app.ts:
 *   GET  /api/setup/status   -> {needsSetup}
 *   POST /api/setup          -> {id, email, role, mustChangePassword} + session cookie
 *                               (only when setup is open)
 *   POST /api/auth/login     -> {id, email, role, mustChangePassword} + session cookie;
 *                               mustChangePassword means an admin handed out a
 *                               temporary password and /api/me stays 403 until a
 *                               new one is chosen (see auth/account-routes.ts)
 *                               When 2FA is enabled, no session is created:
 *                               the answer is {twoFactorRequired: true, challenge}
 *                               and POST /api/auth/2fa/verify completes the login
 *                               (see auth/two-factor-routes.ts).
 *   POST /api/auth/logout    -> {ok: true}, session deleted and cookie cleared
 *
 * Errors are machine-readable codes ({error: 'invalid_credentials'}); the client
 * turns them into localized copy. Node-only (node:sqlite via session/accounts).
 */

import {Hono} from 'hono';
import type {Context} from 'hono';
import type {AppEnv} from '../env.js';
import {isRole, type AppVariables} from '../roles.js';
import {findAccountByEmail, firstAccount, ownerPasswordExists, saveOwnerCredentials} from './accounts.js';
import {hashPassword, verifyPassword} from './password.js';
import {
  clearLoginFailures,
  isLoginRateLimited,
  LOGIN_RATE_LIMIT,
  recordLoginFailure,
} from './rate-limit.js';
import {clientIp, endSession, startSession} from './session.js';
import {createLoginChallenge, isTwoFactorEnabled} from './two-factor.js';

/** Type every route in this file is checked against. */
type AuthEnv = {Bindings: AppEnv; Variables: AppVariables};

export const authRoutes = new Hono<AuthEnv>();

const MIN_PASSWORD_LENGTH = 8;
const MAX_PASSWORD_LENGTH = 1024;
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+$/;

interface CredentialsBody {
  email?: unknown;
  password?: unknown;
  name?: unknown;
}

async function readJson(c: Context<AuthEnv>): Promise<CredentialsBody | null> {
  try {
    const value = await c.req.json<unknown>();
    return typeof value === 'object' && value !== null ? (value as CredentialsBody) : null;
  } catch {
    return null;
  }
}

function normalizeEmail(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const email = value.trim().toLowerCase();
  return EMAIL_PATTERN.test(email) ? email : null;
}

function validPassword(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  if (value.length < MIN_PASSWORD_LENGTH || value.length > MAX_PASSWORD_LENGTH) return null;
  return value;
}

function roleOrDefault(accountRole: string | null): string {
  return isRole(accountRole) ? accountRole : 'member';
}

/** Setup is open until an owner has a password. */
authRoutes.get('/setup/status', c => c.json({needsSetup: !ownerPasswordExists()}));

authRoutes.post('/setup', async c => {
  if (ownerPasswordExists()) {
    return c.json({error: 'setup_complete'}, 409);
  }

  const body = await readJson(c);
  if (!body) return c.json({error: 'invalid_request'}, 400);

  const email = normalizeEmail(body.email);
  if (!email) return c.json({error: 'invalid_email'}, 400);

  const password = validPassword(body.password);
  if (!password) return c.json({error: 'weak_password'}, 400);

  const name = typeof body.name === 'string' && body.name.trim().length > 0
    ? body.name.trim()
    : null;

  // The account that predates auth is reused, so a different email here is a
  // second account, not a rename: reject it if it is already taken.
  const existing = firstAccount();
  const clash = existing ? findAccountByEmail(email) : undefined;
  if (clash && clash.id !== existing?.id) return c.json({error: 'email_taken'}, 409);

  const passwordHash = await hashPassword(password);

  // Another request may have completed setup while scrypt was running.
  if (ownerPasswordExists()) return c.json({error: 'setup_complete'}, 409);

  const account = saveOwnerCredentials({email, name, passwordHash});
  startSession(c, account.id);
  return c.json({
    id: account.id,
    email: account.email,
    role: 'owner',
    mustChangePassword: false,
  });
});

authRoutes.post('/auth/login', async c => {
  const ip = clientIp(c);
  if (isLoginRateLimited(ip)) {
    return c.json(
      {error: 'too_many_attempts'},
      429,
      {'retry-after': String(LOGIN_RATE_LIMIT.windowSeconds)},
    );
  }

  const body = await readJson(c);
  if (!body) return c.json({error: 'invalid_request'}, 400);

  const email = normalizeEmail(body.email);
  const password = typeof body.password === 'string' ? body.password : null;
  if (!email || password === null || password.length > MAX_PASSWORD_LENGTH) {
    return c.json({error: 'invalid_credentials'}, 401);
  }

  const account = findAccountByEmail(email);
  if (account?.disabled === 1) {
    return c.json({error: 'account_disabled'}, 403);
  }

  // verifyPassword also burns the scrypt cost when the account does not exist,
  // so login timing does not reveal which emails are registered.
  const ok = await verifyPassword(account?.password_hash ?? null, password);
  if (!ok) {
    recordLoginFailure(ip);
    return c.json({error: 'invalid_credentials'}, 401);
  }

  if (!account) {
    // Unreachable: verifyPassword only returns true with a stored hash.
    return c.json({error: 'invalid_credentials'}, 401);
  }

  // Password accepted, but an enrolled account still needs its second factor.
  // No session is created/cleared here: the short-lived challenge is redeemed
  // by POST /api/auth/2fa/verify, which starts the session and clears failures.
  if (isTwoFactorEnabled(account.id)) {
    const challenge = createLoginChallenge(account.id);
    return c.json({twoFactorRequired: true, challenge: challenge.challenge});
  }

  clearLoginFailures(ip);
  startSession(c, account.id);
  // first_login means an administrator handed out a temporary password: the
  // client must ask for a new one before the session may be used (see /api/me).
  return c.json({
    id: account.id,
    email: account.email,
    role: roleOrDefault(account.role),
    mustChangePassword: account.first_login === 1,
  });
});

authRoutes.post('/auth/logout', c => {
  endSession(c);
  return c.json({ok: true});
});
