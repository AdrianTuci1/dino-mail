/**
 * Two-factor authentication routes (TOTP + recovery codes).
 *
 * Mounted under `/` in app.ts (paths are absolute), next to the password
 * lifecycle routes. Public/self-service endpoints:
 *
 *   GET  /api/auth/2fa/status          -> {enabled, pending, recoveryCodesRemaining, confirmedAt}
 *   POST /api/auth/2fa/setup           {password}
 *                                      -> {secret, otpauthUri, recoveryCodes}
 *                                         (current password required, owner/admin included;
 *                                          stores a PENDING enrolment, nothing is armed yet)
 *   POST /api/auth/2fa/enable          {code}
 *                                      -> {ok: true} (confirms the pending secret with a TOTP code)
 *   POST /api/auth/2fa/disable         {password, code}
 *                                      -> {ok: true} (TOTP or recovery code; other sessions
 *                                         are signed out, this browser keeps a fresh session)
 *   POST /api/auth/2fa/recovery-codes  {password, code}
 *                                      -> {ok: true, recoveryCodes: [...]} (regenerate the 10 codes)
 *   POST /api/auth/2fa/verify          {challenge, code}   [unauthenticated]
 *                                      -> the same payload as a successful login
 *                                         ({id, email, role, mustChangePassword}) + session cookie
 *
 * Admin/owner recovery for a lost device:
 *
 *   POST /api/admin/accounts/:id/2fa/reset  -> {ok: true, id, email, hadTwoFactor, wasEnabled,
 *                                                   sessionsRevoked}
 *     Requires admin.access and honours ownerProtectionError (an admin never resets
 *     the owner). Self-reset is refused: an enabled account disables 2FA from
 *     Settings with its password + code, so a stolen session alone cannot strip the
 *     second factor. Reset removes the enrolment + challenges and signs the target
 *     out everywhere; the password and app passwords are kept (see docs/security.md).
 *
 * Login step-up: POST /api/auth/login answers `{twoFactorRequired: true, challenge}`
 * instead of starting a session; POST /api/auth/2fa/verify redeems the 5-minute
 * challenge. Challenge ids are stored hashed, attempt-capped (5) and rate-limited
 * per IP through the shared login limiter (rate-limit.ts), so a 6-digit code
 * cannot be brute-forced. Password reset/invite redemption never bypasses 2FA:
 * when the account has it enabled, redemption returns the same `twoFactorRequired`
 * challenge instead of a session.
 *
 * Node-only (node:sqlite), like the rest of auth.
 */

import {Hono} from 'hono';
import type {Context} from 'hono';
import type {AppEnv} from '../env.js';
import {can, isRole, ownerProtectionError, type AppVariables} from '../roles.js';
import {findAccountById, type AccountRow} from './accounts.js';
import {verifyPassword} from './password.js';
import {
  clearLoginFailures,
  isLoginRateLimited,
  LOGIN_RATE_LIMIT,
  recordLoginFailure,
} from './rate-limit.js';
import {
  clientIp,
  endSessionsForAccount,
  readSession,
  startSession,
  type SessionUser,
} from './session.js';
import {
  MAX_CHALLENGE_ATTEMPTS,
  beginTwoFactorSetup,
  clearTwoFactor,
  consumeChallenge,
  enableTwoFactor,
  findChallenge,
  getTwoFactorStatus,
  invalidateChallenge,
  isTwoFactorEnabled,
  recordChallengeAttempt,
  regenerateRecoveryCodes,
  verifySecondFactor,
  type ChallengeState,
} from './two-factor.js';

type TwoFactorEnv = {Bindings: AppEnv; Variables: AppVariables};

export const twoFactorRoutes = new Hono<TwoFactorEnv>();

const MAX_PASSWORD_LENGTH = 1024;

interface TwoFactorBody {
  password?: unknown;
  code?: unknown;
  challenge?: unknown;
}

async function readJson(c: Context<TwoFactorEnv>): Promise<TwoFactorBody | null> {
  try {
    const value = await c.req.json<unknown>();
    return typeof value === 'object' && value !== null ? (value as TwoFactorBody) : null;
  } catch {
    return null;
  }
}

function roleOrDefault(accountRole: string | null): string {
  return isRole(accountRole) ? accountRole : 'member';
}

/** The payload a password-only login used to return; shared by verify and reset. */
function loginPayload(account: AccountRow) {
  return {
    id: account.id,
    email: account.email,
    role: roleOrDefault(account.role),
    mustChangePassword: account.first_login === 1,
  };
}

/** True when the session account exists; false means a dead/dev session. */
function sessionAccount(c: Context<TwoFactorEnv>): {user: SessionUser; account: AccountRow} | null {
  const user = readSession(c);
  if (!user) return null;
  const account = findAccountById(user.accountId);
  return account ? {user, account} : null;
}

/** Verifies the account's current password (owner/admin included). */
async function passwordMatches(account: AccountRow, password: unknown): Promise<boolean> {
  if (typeof password !== 'string' || password.length === 0 || password.length > MAX_PASSWORD_LENGTH) {
    return false;
  }
  return verifyPassword(account.password_hash, password);
}

function invalidPassword(c: Context<TwoFactorEnv>) {
  return c.json(
    {error: 'invalid_password', message: 'The current password is incorrect.'},
    401,
  );
}

function invalidCode(c: Context<TwoFactorEnv>, message = 'That code is not valid.') {
  return c.json({error: 'invalid_code', message}, 401);
}

function tooManyAttempts(c: Context<TwoFactorEnv>, message: string) {
  return c.json(
    {error: 'too_many_attempts', attemptsLeft: 0, message},
    429,
    {'retry-after': String(LOGIN_RATE_LIMIT.windowSeconds)},
  );
}

/** Shared wrong-code handling for POST /2fa/verify (attempts + IP limiter). */
function rejectSecondStep(
  c: Context<TwoFactorEnv>,
  ip: string,
  challenge: ChallengeState,
): Response {
  recordLoginFailure(ip);
  const attempts = recordChallengeAttempt(challenge.id);
  if (attempts >= MAX_CHALLENGE_ATTEMPTS) {
    return tooManyAttempts(
      c,
      'Too many incorrect codes. Wait a minute and sign in again.',
    );
  }
  return c.json(
    {
      error: 'invalid_code',
      attemptsLeft: MAX_CHALLENGE_ATTEMPTS - attempts,
      message: 'That code is not valid.',
    },
    401,
  );
}

// ---------------------------------------------------------------------------
// Status + enrolment (cookie session)
// ---------------------------------------------------------------------------

twoFactorRoutes.get('/api/auth/2fa/status', c => {
  const user = readSession(c);
  if (!user) return c.json({error: 'unauthenticated'}, 401);
  // `user.accountId` is enough: an account without an enrolment reports disabled.
  return c.json(getTwoFactorStatus(user.accountId));
});

twoFactorRoutes.post('/api/auth/2fa/setup', async c => {
  const ctx = sessionAccount(c);
  if (!ctx) return c.json({error: 'unauthenticated'}, 401);

  const body = await readJson(c);
  if (!body || typeof body.password !== 'string' || body.password.length === 0) {
    return c.json({error: 'invalid_request', message: 'Enter your current password.'}, 400);
  }
  // Even the owner/admin proves the current password: a stolen session cookie
  // must not be enough to enrol a new authenticator and take the account over.
  if (!(await passwordMatches(ctx.account, body.password))) return invalidPassword(c);

  const result = beginTwoFactorSetup(ctx.account.id, ctx.account.email);
  if (!result.ok) {
    return c.json(
      {error: 'already_enabled', message: 'Two-factor authentication is already enabled.'},
      409,
    );
  }
  return c.json(result.setup);
});

twoFactorRoutes.post('/api/auth/2fa/enable', async c => {
  const ctx = sessionAccount(c);
  if (!ctx) return c.json({error: 'unauthenticated'}, 401);

  const body = await readJson(c);
  if (!body || typeof body.code !== 'string' || body.code.trim().length === 0) {
    return c.json({error: 'invalid_request', message: 'Enter the 6-digit code.'}, 400);
  }

  const result = enableTwoFactor(ctx.account.id, body.code);
  if (!result.ok) {
    if (result.reason === 'already_enabled') {
      return c.json(
        {error: 'already_enabled', message: 'Two-factor authentication is already enabled.'},
        409,
      );
    }
    if (result.reason === 'not_started') {
      return c.json(
        {error: 'setup_required', message: 'Start two-factor setup before enabling it.'},
        409,
      );
    }
    return invalidCode(c, 'That code is not valid. Check your authenticator app and try again.');
  }
  return c.json({ok: true});
});

// ---------------------------------------------------------------------------
// Disable / regenerate recovery codes (cookie session + password + code)
// ---------------------------------------------------------------------------

twoFactorRoutes.post('/api/auth/2fa/disable', async c => {
  const ctx = sessionAccount(c);
  if (!ctx) return c.json({error: 'unauthenticated'}, 401);

  const body = await readJson(c);
  if (
    !body ||
    typeof body.password !== 'string' ||
    body.password.length === 0 ||
    typeof body.code !== 'string' ||
    body.code.trim().length === 0
  ) {
    return c.json(
      {error: 'invalid_request', message: 'Enter your current password and a code.'},
      400,
    );
  }
  if (!(await passwordMatches(ctx.account, body.password))) return invalidPassword(c);
  if (!isTwoFactorEnabled(ctx.account.id)) {
    return c.json(
      {error: 'not_enabled', message: 'Two-factor authentication is not enabled.'},
      409,
    );
  }

  const verified = verifySecondFactor(ctx.account.id, body.code, {forLogin: false});
  if (!verified.ok) return invalidCode(c);

  clearTwoFactor(ctx.account.id);
  // Disabling changes the account's authentication posture: sign out every
  // other session, then give this browser a fresh one (the old cookie is dead).
  endSessionsForAccount(ctx.account.id);
  startSession(c, ctx.account.id);
  return c.json({ok: true});
});

twoFactorRoutes.post('/api/auth/2fa/recovery-codes', async c => {
  const ctx = sessionAccount(c);
  if (!ctx) return c.json({error: 'unauthenticated'}, 401);

  const body = await readJson(c);
  if (
    !body ||
    typeof body.password !== 'string' ||
    body.password.length === 0 ||
    typeof body.code !== 'string' ||
    body.code.trim().length === 0
  ) {
    return c.json(
      {error: 'invalid_request', message: 'Enter your current password and a code.'},
      400,
    );
  }
  if (!(await passwordMatches(ctx.account, body.password))) return invalidPassword(c);
  if (!isTwoFactorEnabled(ctx.account.id)) {
    return c.json(
      {error: 'not_enabled', message: 'Two-factor authentication is not enabled.'},
      409,
    );
  }

  // A TOTP or a still-unused recovery code proves possession; the old set is
  // replaced only after that check.
  const verified = verifySecondFactor(ctx.account.id, body.code, {forLogin: false});
  if (!verified.ok) return invalidCode(c);

  const recoveryCodes = regenerateRecoveryCodes(ctx.account.id);
  if (!recoveryCodes) {
    return c.json(
      {error: 'not_enabled', message: 'Two-factor authentication is not enabled.'},
      409,
    );
  }
  return c.json({ok: true, recoveryCodes});
});

// ---------------------------------------------------------------------------
// Login second step (unauthenticated; challenge + IP rate limit)
// ---------------------------------------------------------------------------

twoFactorRoutes.post('/api/auth/2fa/verify', async c => {
  const ip = clientIp(c);
  if (isLoginRateLimited(ip)) {
    return tooManyAttempts(c, 'Too many failed attempts. Try again in a minute.');
  }

  const body = await readJson(c);
  if (!body || typeof body.challenge !== 'string' || body.challenge.length === 0) {
    return c.json({error: 'invalid_request'}, 400);
  }

  const challenge = findChallenge(body.challenge);
  if (!challenge) {
    recordLoginFailure(ip);
    return c.json(
      {error: 'invalid_challenge', message: 'This sign-in attempt is no longer valid. Sign in again.'},
      401,
    );
  }
  if (challenge.usedAt !== null) {
    recordLoginFailure(ip);
    return c.json(
      {error: 'invalid_challenge', message: 'This sign-in attempt is no longer valid. Sign in again.'},
      401,
    );
  }
  if (challenge.expiresAt <= Date.now()) {
    invalidateChallenge(challenge.id);
    recordLoginFailure(ip);
    return c.json(
      {error: 'invalid_challenge', message: 'This sign-in attempt expired. Sign in again.'},
      401,
    );
  }
  if (challenge.attempts >= MAX_CHALLENGE_ATTEMPTS) {
    invalidateChallenge(challenge.id);
    recordLoginFailure(ip);
    return tooManyAttempts(c, 'Too many incorrect codes. Wait a minute and sign in again.');
  }

  const account = findAccountById(challenge.accountId);
  if (!account) {
    invalidateChallenge(challenge.id);
    recordLoginFailure(ip);
    return c.json({error: 'invalid_challenge'}, 401);
  }
  if (account.disabled === 1) {
    invalidateChallenge(challenge.id);
    return c.json({error: 'account_disabled'}, 403);
  }

  const verified = verifySecondFactor(account.id, body.code, {forLogin: true});
  if (!verified.ok) return rejectSecondStep(c, ip, challenge);

  // Claim the challenge only after the code verified, so a typo does not burn
  // the pending login. A concurrent request that already spent it loses here.
  if (!consumeChallenge(challenge.id)) {
    recordLoginFailure(ip);
    return c.json(
      {error: 'invalid_challenge', message: 'This sign-in attempt is no longer valid. Sign in again.'},
      401,
    );
  }

  clearLoginFailures(ip);
  startSession(c, account.id);
  return c.json(loginPayload(account));
});

// ---------------------------------------------------------------------------
// Admin/owner recovery: reset another account's 2FA (e.g. lost device)
// ---------------------------------------------------------------------------

twoFactorRoutes.post('/api/admin/accounts/:id/2fa/reset', c => {
  const user = readSession(c);
  if (!user) return c.json({error: 'unauthenticated'}, 401);
  if (!isRole(user.role) || !can(user.role, 'admin.access')) {
    return c.json({error: 'forbidden'}, 403);
  }

  const account = findAccountById(c.req.param('id'));
  if (!account) return c.json({error: 'account_not_found'}, 404);

  // Existing owner protection: a non-owner admin never touches the owner account.
  const rejection = ownerProtectionError(
    user.role,
    {role: account.role, disabled: account.disabled},
    'manage',
  );
  if (rejection) {
    return c.json({error: rejection.error, message: rejection.message}, rejection.status);
  }

  // Self-reset through the admin endpoint would strip 2FA with only a session
  // cookie, bypassing the password + code required by Settings → Disable. The
  // signed-in owner/admin disables 2FA there instead.
  if (account.id === user.accountId) {
    return c.json(
      {
        error: 'self_reset_forbidden',
        message: 'Use Settings → Two-factor authentication to disable 2FA on your own account.',
      },
      403,
    );
  }

  const cleared = clearTwoFactor(account.id);
  // A lost device may still hold a valid session cookie: sign the target out
  // everywhere. Password and app passwords are intentionally kept; see docs.
  const sessionsRevoked = endSessionsForAccount(account.id);
  return c.json({
    ok: true,
    id: account.id,
    email: account.email,
    hadTwoFactor: cleared.hadTwoFactor,
    wasEnabled: cleared.wasEnabled,
    sessionsRevoked,
  });
});
