/**
 * Which account a calendar request belongs to.
 *
 * The calendar is Node-only and single-tenant for now: the signed-in account
 * owns its events, while the dev-only AUTH_DISABLED session (`accountId: 'dev'`,
 * see auth/session.ts) and the public booking flow fall back to the account
 * seeded on first boot. That keeps `/calendar` and `/booking` looking at the
 * same rows in a local install.
 */

import type {Context} from 'hono';
import {readSession} from '../auth/session.js';
import {db} from '../mail/db.js';
import {bookingAccountId} from './store.js';

const DEV_ACCOUNT_ID = 'dev';

/** The account the signed-in request acts on; falls back to the default one. */
export function calendarAccountId(c: Context): string {
  const user = readSession(c);
  if (user && user.accountId !== DEV_ACCOUNT_ID) {
    const row = db
      .prepare('SELECT id FROM accounts WHERE id = ?')
      .get(user.accountId) as unknown as {id: string} | undefined;
    if (row?.id) return row.id;
  }
  return bookingAccountId();
}
