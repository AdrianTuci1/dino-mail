/**
 * App roles and the one permission matrix.
 *
 * App roles only gate the app: the UI and /api/admin/*. Mailbox permissions
 * live in the mail store, because IMAP/SMTP clients talk to the mail store directly and
 * anything enforced only here would be bypassable. See docs/roles.md.
 *
 * Owner-account protection (`ownerProtectionError`) is part of the same role
 * boundary: an `admin` administers accounts, but never the `owner` account, and
 * the installation always keeps at least one enabled owner.
 */

import type {MiddlewareHandler} from 'hono';
import type {AppEnv} from './env.js';
import {readSession} from './auth/session.js';
import {db} from './mail/db.js';

export const ROLES = ['owner', 'admin', 'member', 'viewer'] as const;

export type Role = (typeof ROLES)[number];

/** Everything the app authorizes. One action per guardable capability. */
export type Action =
  | 'admin.access'
  | 'domains.read'
  | 'domains.write'
  | 'mailboxes.read'
  | 'mailboxes.write'
  | 'accounts.read'
  | 'accounts.write'
  | 'roles.manage'
  | 'billing.read'
  | 'billing.write'
  | 'audit.read'
  | 'backup.manage';

/** Roles allowed per action. Keep in sync with docs/roles.md. */
const MATRIX: Record<Action, readonly Role[]> = {
  'admin.access': ['owner', 'admin'],
  'domains.read': ['owner', 'admin'],
  'domains.write': ['owner'],
  'mailboxes.read': ['owner', 'admin', 'member'],
  'mailboxes.write': ['owner', 'admin'],
  'accounts.read': ['owner', 'admin'],
  'accounts.write': ['owner', 'admin'],
  // Admins may assign member/viewer only; the owner check is a separate rule.
  'roles.manage': ['owner', 'admin'],
  'billing.read': ['owner', 'admin'],
  'billing.write': ['owner'],
  'audit.read': ['owner', 'admin'],
  // A full-install backup/restore can read or rewrite every table (including
  // accounts, sessions and credentials), so it is effectively root: owner only.
  'backup.manage': ['owner'],
};

export function isRole(value: unknown): value is Role {
  return typeof value === 'string' && (ROLES as readonly string[]).includes(value);
}

export function can(role: Role, action: Action): boolean {
  return MATRIX[action].includes(role);
}

/** What an account-management action does to the target account. */
export type OwnerActionKind = 'manage' | 'disable';

/** The rejection body an owner-protection check returns. */
export interface OwnerProtectionError {
  status: 403 | 409;
  error: 'owner_protected' | 'last_owner';
  message: string;
}

/** Enabled owner accounts in the installation (a disabled owner cannot sign in). */
function enabledOwnerCount(): number {
  const row = db
    .prepare(
      "SELECT COUNT(*) AS count FROM accounts WHERE role = 'owner' AND COALESCE(disabled, 0) = 0",
    )
    .get() as unknown as {count: number} | undefined;
  return row?.count ?? 0;
}

/**
 * Owner-account protection, shared by the account password/invite/reset routes
 * and the mailbox disable/delete routes.
 *
 * - A non-owner (including an `admin`) may never change, invite, reset, disable
 *   or delete the `owner` account: 403 `owner_protected`.
 * - The last enabled owner can never be disabled or deleted, even by the owner:
 *   409 `last_owner`.
 *
 * `kind: 'manage'` covers password/invite/reset (and re-enabling an owner);
 * `kind: 'disable'` covers disable/delete. Returns null when the action is
 * allowed. Callers still check their own role guard first.
 */
export function ownerProtectionError(
  actorRole: string | null | undefined,
  target: {role: string | null | undefined; disabled?: number | null},
  kind: OwnerActionKind,
): OwnerProtectionError | null {
  if (target.role !== 'owner') return null;
  if (actorRole !== 'owner') {
    return {
      status: 403,
      error: 'owner_protected',
      message: 'Only an owner may change, invite, reset, disable or delete the owner account.',
    };
  }
  if (kind === 'disable' && target.disabled !== 1 && enabledOwnerCount() <= 1) {
    return {
      status: 409,
      error: 'last_owner',
      message: 'The last enabled owner cannot be disabled or deleted.',
    };
  }
  return null;
}

/** Request-scoped variables the guards set. */
export type AppVariables = {role: Role; email: string};

/**
 * Guards a route with the same matrix the UI uses.
 *
 * The role comes from the account behind the signed session cookie (see
 * auth/session.ts); there is no role header and no way to self-assign a role.
 * A valid session whose role does not grant the action gets 403; a missing or
 * invalid session gets 401. AUTH_DISABLED=1 (dev only) resolves every request as
 * owner inside readSession.
 */
export function requireRole(
  action: Action,
): MiddlewareHandler<{Bindings: AppEnv; Variables: AppVariables}> {
  return async (c, next) => {
    const user = readSession(c);
    if (!user) {
      return c.json({error: 'unauthenticated'}, 401);
    }
    if (!isRole(user.role)) {
      // A stored role outside the matrix can never be trusted.
      return c.json({error: 'forbidden', action, role: user.role}, 403);
    }
    if (!can(user.role, action)) {
      return c.json({error: 'forbidden', action, role: user.role}, 403);
    }
    c.set('role', user.role);
    c.set('email', user.email);
    await next();
  };
}
