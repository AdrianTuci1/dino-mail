/**
 * Account reads/writes auth cares about. The accounts table lives in
 * mail/db.ts; this module only adds the auth columns it owns (see schema.ts).
 */

import {randomUUID} from 'node:crypto';
import {db} from '../mail/db.js';
// Side-effect import: the auth columns must exist before the queries below.
import './schema.js';

export interface AccountRow {
  id: string;
  email: string;
  name: string | null;
  password_hash: string | null;
  role: string | null;
  disabled: number | null;
  first_login: number | null;
}

const ACCOUNT_COLUMNS = 'id, email, name, password_hash, role, disabled, first_login';

/** Account by email, case-insensitive (emails are unique case-insensitively). */
export function findAccountByEmail(email: string): AccountRow | undefined {
  return db
    .prepare(`SELECT ${ACCOUNT_COLUMNS} FROM accounts WHERE lower(email) = lower(?) LIMIT 1`)
    .get(email) as unknown as AccountRow | undefined;
}

/** Account by id (used by admin password/invite/reset routes). */
export function findAccountById(id: string): AccountRow | undefined {
  return db
    .prepare(`SELECT ${ACCOUNT_COLUMNS} FROM accounts WHERE id = ? LIMIT 1`)
    .get(id) as unknown as AccountRow | undefined;
}

/** The oldest account: the one created on first boot, promoted to owner by setup. */
export function firstAccount(): AccountRow | undefined {
  return db
    .prepare(`SELECT ${ACCOUNT_COLUMNS} FROM accounts ORDER BY created_at, rowid LIMIT 1`)
    .get() as unknown as AccountRow | undefined;
}

/**
 * True once an owner has a password, i.e. setup must refuse to run again.
 * A seeded account without a password does not count.
 */
export function ownerPasswordExists(): boolean {
  const row = db
    .prepare(
      `SELECT COUNT(*) AS count FROM accounts
        WHERE role = 'owner' AND password_hash IS NOT NULL AND length(password_hash) > 0`,
    )
    .get() as unknown as {count: number} | undefined;
  return (row?.count ?? 0) > 0;
}

export interface OwnerCredentials {
  email: string;
  name: string | null;
  passwordHash: string;
}

/**
 * Sets up the installation owner: updates the first account (the one seeded by
 * mail/db.ts) or inserts a fresh one when the table is empty. The caller must
 * have verified that setup is still open.
 */
export function saveOwnerCredentials(input: OwnerCredentials): AccountRow {
  const existing = firstAccount();
  if (existing) {
    const name = input.name ?? existing.name;
    db.prepare(
      `UPDATE accounts
          SET email = ?, name = ?, password_hash = ?, role = 'owner', disabled = 0,
              first_login = 0
        WHERE id = ?`,
    ).run(input.email, name, input.passwordHash, existing.id);
    return {
      id: existing.id,
      email: input.email,
      name,
      password_hash: input.passwordHash,
      role: 'owner',
      disabled: 0,
      first_login: 0,
    };
  }

  const id = randomUUID();
  db.prepare(
    `INSERT INTO accounts (id, email, name, created_at, password_hash, role, disabled, first_login)
     VALUES (?, ?, ?, ?, ?, 'owner', 0, 0)`,
  ).run(id, input.email, input.name, Date.now(), input.passwordHash);
  return {
    id,
    email: input.email,
    name: input.name,
    password_hash: input.passwordHash,
    role: 'owner',
    disabled: 0,
    first_login: 0,
  };
}

/**
 * Stores a new password hash. `firstLogin` marks that the password was handed to
 * the account by an administrator (or reset by one), so the next login has to
 * choose a new one; a password the account chose itself clears the flag.
 */
export function setAccountPassword(
  accountId: string,
  passwordHash: string,
  options: {firstLogin: boolean},
): void {
  db.prepare(
    `UPDATE accounts
        SET password_hash = ?, first_login = ?
      WHERE id = ?`,
  ).run(passwordHash, options.firstLogin ? 1 : 0, accountId);
}
