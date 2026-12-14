/**
 * App roles and the one permission matrix.
 *
 * App roles only gate the app: the UI and /api/admin/*. Mailbox permissions
 * live in the mail store, because IMAP/SMTP clients talk to the mail store directly and
 * anything enforced only here would be bypassable. See docs/roles.md.
 */

import type {MiddlewareHandler} from 'hono';
import type {AppEnv} from './env.js';
import {readSession} from './auth/session.js';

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
  | 'audit.read';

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
};

export function isRole(value: unknown): value is Role {
  return typeof value === 'string' && (ROLES as readonly string[]).includes(value);
}

export function can(role: Role, action: Action): boolean {
  return MATRIX[action].includes(role);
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
