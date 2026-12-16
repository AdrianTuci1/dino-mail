/**
 * Account password lifecycle: admin/self password set, invite links, reset links,
 * and the two public endpoints that redeem them.
 *
 * Mounted in app.ts under `/` (all paths are absolute). The admin endpoints are
 * deliberately NOT behind the generic requireRole middleware: a member changing
 * their own password goes through `/api/admin/accounts/:id/password` too, with the
 * old password as proof. The check is:
 *   - no session                          -> 401
 *   - session is the account itself       -> allowed only with the correct oldPassword
 *                                            (owner/admin included)
 *   - otherwise                           -> accounts.write (owner/admin), else 403
 *   - an admin never manages the owner account (owner_protected, see roles.ts)
 *
 * The admin always gets the link back in the response. When an outbound provider
 * is configured (Resend or an SMTP relay) the same link is also emailed to the
 * account; `emailSent` reports whether the provider accepted it and
 * `emailProvider` names the provider (`resend` / `smtp`) so the UI can describe
 * what happened accurately. With no provider (or the dev `local` one) only the
 * returned link exists and the admin shares it. Both links are one-time and
 * expire after 24h; only their SHA-256 is stored (see password-tokens.ts).
 *
 * Every password set/reset/invite redemption revokes the account's derived
 * credentials too: all app passwords (IMAP/SMTP) and all agent tokens, so a
 * leaked credential cannot outlive a password reset. Other sessions are ended
 * as well; a self-service change re-issues the current browser's session.
 *
 * A new password never bypasses 2FA: when the account has TOTP enabled, redeem
 * (`/api/auth/accept-invite`, `/api/auth/reset-password`) stores the password and
 * returns the same `{twoFactorRequired: true, challenge}` step as login instead of
 * a session; `/api/auth/2fa/verify` then starts the session. The admin password
 * endpoint only sets the password and ends sessions, so the target's next login
 * still hits the second factor. Recovering a lost device is a separate action:
 * Admin → Accounts → Reset 2FA (POST /api/admin/accounts/:id/2fa/reset).
 *
 * Node-only (node:sqlite), like the rest of auth.
 */

import {Hono} from 'hono';
import type {Context} from 'hono';
import {readEnv, type AppEnv} from '../env.js';
import {can, isRole, ownerProtectionError, type AppVariables} from '../roles.js';
import {
  findAccountById,
  setAccountPassword,
  type AccountRow,
} from './accounts.js';
import {revokeAllAgentTokens} from '../agent/tokens.js';
import {revokeAllAppPasswords} from './app-passwords.js';
import {hashPassword, verifyPassword} from './password.js';
import {sendMail, sendStatus} from '../mail/send/index.js';
import {
  consumePasswordToken,
  issuePasswordToken,
  revokePasswordTokens,
  type PasswordTokenKind,
} from './password-tokens.js';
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
import {createLoginChallenge, isTwoFactorEnabled} from './two-factor.js';

type AccountEnv = {Bindings: AppEnv; Variables: AppVariables};

export const accountRoutes = new Hono<AccountEnv>();

const MIN_PASSWORD_LENGTH = 8;
const MAX_PASSWORD_LENGTH = 1024;
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+$/;

/** Body fields the password endpoints accept (aliases are tolerated). */
interface PasswordBody {
  password?: unknown;
  newPassword?: unknown;
  oldPassword?: unknown;
  currentPassword?: unknown;
  token?: unknown;
  email?: unknown;
}

async function readJson(c: Context<AccountEnv>): Promise<PasswordBody | null> {
  try {
    const value = await c.req.json<unknown>();
    return typeof value === 'object' && value !== null ? (value as PasswordBody) : null;
  } catch {
    return null;
  }
}

function firstString(...values: unknown[]): string | null {
  for (const value of values) {
    if (typeof value === 'string' && value.length > 0) return value;
  }
  return null;
}

function validPassword(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  if (value.length < MIN_PASSWORD_LENGTH || value.length > MAX_PASSWORD_LENGTH) return null;
  return value;
}

function normalizeEmail(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const email = value.trim().toLowerCase();
  return EMAIL_PATTERN.test(email) ? email : null;
}

function roleOrDefault(accountRole: string | null): string {
  return isRole(accountRole) ? accountRole : 'member';
}

/** Whether the role may administer accounts (owner/admin). */
function canManageAccounts(role: string | null): boolean {
  return isRole(role) && can(role, 'accounts.write');
}

/** Public origin for links: APP_URL when configured, else this request's origin. */
function appBaseUrl(c: Context<AccountEnv>): string {
  const configured = readEnv(c.env, 'APP_URL');
  const origin = configured ?? new URL(c.req.url).origin;
  return origin.replace(/\/+$/, '');
}

/** The client reads `?invite=` / `?reset=` on the login screen (see Login.tsx). */
function passwordLink(c: Context<AccountEnv>, kind: PasswordTokenKind, token: string): string {
  return `${appBaseUrl(c)}/?${kind}=${encodeURIComponent(token)}`;
}

function accountResponse(account: AccountRow, mustChangePassword: boolean) {
  return {
    ok: true as const,
    id: account.id,
    email: account.email,
    name: account.name,
    role: roleOrDefault(account.role),
    mustChangePassword,
  };
}

/**
 * Revokes every credential derived from the account password: IMAP/SMTP app
 * passwords and agent bearer tokens. Invite/reset links are short-lived and
 * revoked separately by `revokePasswordTokens`.
 */
function revokeDetachedCredentials(account: AccountRow): void {
  revokeAllAppPasswords(account.email);
  revokeAllAgentTokens(account.id);
}

// ---------------------------------------------------------------------------
// Password set: owner/admin for any account, anyone for themselves with the old
// password. This is also the endpoint the forced "change password" step calls.
// ---------------------------------------------------------------------------

accountRoutes.post('/api/admin/accounts/:id/password', async c => {
  const user: SessionUser | null = readSession(c);
  if (!user) return c.json({error: 'unauthenticated'}, 401);

  // `me`/`self` are aliases for the session account, so a client can change its
  // own password without knowing the account id.
  const requested = c.req.param('id');
  const targetId = requested === 'me' || requested === 'self' ? user.accountId : requested;

  const account = findAccountById(targetId);
  if (!account) return c.json({error: 'account_not_found'}, 404);

  const isSelf = user.accountId === account.id;
  const privileged = canManageAccounts(user.role);
  if (!isSelf && !privileged) return c.json({error: 'forbidden'}, 403);
  const rejection = ownerProtectionError(
    user.role,
    {role: account.role, disabled: account.disabled},
    'manage',
  );
  if (rejection) {
    return c.json({error: rejection.error, message: rejection.message}, rejection.status);
  }

  const body = await readJson(c);
  if (!body) return c.json({error: 'invalid_request'}, 400);

  const newPassword = validPassword(firstString(body.newPassword, body.password));
  if (!newPassword) return c.json({error: 'weak_password'}, 400);

  const oldPassword = firstString(body.oldPassword, body.currentPassword);
  if (isSelf) {
    // Every self-service change proves the current password, owner/admin
    // included: a stolen session cookie alone must not take over the account
    // (and with it every app password and agent token).
    if (!oldPassword) return c.json({error: 'old_password_required'}, 400);
    if (!(await verifyPassword(account.password_hash, oldPassword))) {
      return c.json({error: 'invalid_credentials'}, 401);
    }
  }

  const passwordHash = await hashPassword(newPassword);
  // A password the account chose itself clears first_login; an admin setting it
  // for someone else arms the forced change on their next login.
  setAccountPassword(account.id, passwordHash, {firstLogin: !isSelf});
  revokePasswordTokens(account.id);
  revokeDetachedCredentials(account);
  endSessionsForAccount(account.id);
  // The current browser is the one that changed the password: give it a new
  // session instead of silently logging it out. Everyone else was dropped above.
  if (isSelf) startSession(c, account.id);

  return c.json(accountResponse(account, !isSelf));
});

// ---------------------------------------------------------------------------
/** Result of trying to deliver a one-time link by email. */
interface LinkDelivery {
  sent: boolean;
  /** Provider that accepted the message; null when nothing left the app. */
  provider: 'resend' | 'smtp' | null;
}

/**
 * Emails an invite/reset link when an outbound provider is configured. The
 * `local` provider only stores a Sent copy, so it is not counted as delivered.
 */
async function emailPasswordLink(
  email: string,
  kind: 'invite' | 'reset',
  url: string,
): Promise<LinkDelivery> {
  const status = sendStatus();
  if (!status.configured || status.provider === 'local') return {sent: false, provider: null};
  try {
    await sendMail({
      to: email,
      subject: kind === 'invite' ? 'You are invited to DinoMail' : 'Reset your DinoMail password',
      text: `Open this link to ${kind === 'invite' ? 'set your password' : 'reset your password'}:\n\n${url}\n\nThe link expires in 24 hours and can be used once.`,
    });
    return {sent: true, provider: status.provider};
  } catch {
    return {sent: false, provider: null};
  }
}

// Admin: issue one-time links (invite = set the first password, reset = replace).
// ---------------------------------------------------------------------------

accountRoutes.post('/api/admin/accounts/:id/invite', async c => {
  const user = readSession(c);
  if (!user) return c.json({error: 'unauthenticated'}, 401);
  if (!canManageAccounts(user.role)) return c.json({error: 'forbidden'}, 403);

  const account = findAccountById(c.req.param('id'));
  if (!account) return c.json({error: 'account_not_found'}, 404);
  const rejection = ownerProtectionError(
    user.role,
    {role: account.role, disabled: account.disabled},
    'manage',
  );
  if (rejection) {
    return c.json({error: rejection.error, message: rejection.message}, rejection.status);
  }

  // Optional {email}: accepted for convenience but the link is bound to the
  // account id, never to an address, so the admin cannot invite somewhere else.
  const body = await readJson(c).catch(() => null);
  if (body?.email !== undefined && normalizeEmail(body.email) === null) {
    return c.json({error: 'invalid_email'}, 400);
  }

  const issued = issuePasswordToken(account.id, 'invite', user.accountId);
  const inviteUrl = passwordLink(c, 'invite', issued.token);
  const delivery = await emailPasswordLink(account.email, 'invite', inviteUrl);
  return c.json(
    {
      ok: true,
      id: account.id,
      email: account.email,
      token: issued.token,
      expiresAt: new Date(issued.expiresAt).toISOString(),
      inviteUrl,
      emailSent: delivery.sent,
      emailProvider: delivery.provider,
      hasPassword: typeof account.password_hash === 'string' && account.password_hash.length > 0,
    },
    201,
  );
});

accountRoutes.post('/api/admin/accounts/:id/password-reset', async c => {
  const user = readSession(c);
  if (!user) return c.json({error: 'unauthenticated'}, 401);
  if (!canManageAccounts(user.role)) return c.json({error: 'forbidden'}, 403);

  const account = findAccountById(c.req.param('id'));
  if (!account) return c.json({error: 'account_not_found'}, 404);
  const rejection = ownerProtectionError(
    user.role,
    {role: account.role, disabled: account.disabled},
    'manage',
  );
  if (rejection) {
    return c.json({error: rejection.error, message: rejection.message}, rejection.status);
  }

  const issued = issuePasswordToken(account.id, 'reset', user.accountId);
  const resetUrl = passwordLink(c, 'reset', issued.token);
  const delivery = await emailPasswordLink(account.email, 'reset', resetUrl);
  return c.json(
    {
      ok: true,
      id: account.id,
      email: account.email,
      token: issued.token,
      expiresAt: new Date(issued.expiresAt).toISOString(),
      resetUrl,
      emailSent: delivery.sent,
      emailProvider: delivery.provider,
    },
    201,
  );
});

// ---------------------------------------------------------------------------
// Public redemption: the invitee / account holder sets the password and is signed
// in. Forged, expired, used and wrong-kind tokens all answer 401 invalid_token, so
// the response cannot be used to tell them apart.
// ---------------------------------------------------------------------------

async function redeemPasswordToken(
  c: Context<AccountEnv>,
  kind: PasswordTokenKind,
): Promise<Response> {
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

  // Validate the password before burning the token: a typo should not cost a
  // valid 24h link.
  const password = validPassword(firstString(body.password, body.newPassword));
  if (!password) return c.json({error: 'weak_password'}, 400);

  const consumed = consumePasswordToken(body.token, kind);
  if (!consumed.ok) {
    recordLoginFailure(ip);
    return c.json({error: 'invalid_token'}, 401);
  }

  const account = findAccountById(consumed.accountId);
  if (!account) {
    recordLoginFailure(ip);
    return c.json({error: 'invalid_token'}, 401);
  }
  if (account.disabled === 1) return c.json({error: 'account_disabled'}, 403);

  const passwordHash = await hashPassword(password);
  // The account chose this password itself, so no forced change is needed.
  setAccountPassword(account.id, passwordHash, {firstLogin: false});
  revokePasswordTokens(account.id);
  revokeDetachedCredentials(account);
  endSessionsForAccount(account.id);

  // The link proved the password only. With TOTP enabled the account still has
  // to pass the second step, so do not create a session here: hand back the same
  // challenge login would, and let /api/auth/2fa/verify start the session.
  if (isTwoFactorEnabled(account.id)) {
    const challenge = createLoginChallenge(account.id);
    return c.json({twoFactorRequired: true, challenge: challenge.challenge});
  }

  clearLoginFailures(ip);
  startSession(c, account.id);

  return c.json(accountResponse(account, false));
}

accountRoutes.post('/api/auth/accept-invite', c => redeemPasswordToken(c, 'invite'));
accountRoutes.post('/api/auth/reset-password', c => redeemPasswordToken(c, 'reset'));
