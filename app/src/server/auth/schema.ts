/**
 * Auth schema: accounts grow password/role/disabled/first_login columns, sessions
 * get their own table. Invite/reset tokens live in a lazily created
 * `password_tokens` table (see password-tokens.ts) so an installation that never
 * invites anyone never pays for it. The 2FA tables (`account_totp`,
 * `totp_challenges`) come from auth/two-factor.ts and are created here as well so
 * a boot always has them (see two-factor.ts for the schema comment).
 *
 * Runs on import, right after `mail/db.ts` has created the base tables, and is
 * safe to run on every boot: every DDL statement is guarded so a second (or
 * tenth) start never fails or wipes a password.
 *
 * Node-only (node:sqlite), like the rest of the local store.
 */

import {db} from '../mail/db.js';
import {ensureTwoFactorSchema} from './two-factor.js';

/** Columns added to the pre-existing `accounts` table. */
const ACCOUNT_COLUMNS: ReadonlyArray<readonly [name: string, definition: string]> = [
  ['password_hash', 'TEXT'],
  // The first/only account of an installation is the owner. New accounts created
  // through the app pass a role explicitly; this default only backfills rows that
  // predate auth.
  ['role', "TEXT DEFAULT 'owner'"],
  ['disabled', 'INTEGER DEFAULT 0'],
  // Set when an administrator hands out a temporary password (or resets one) so
  // the next login must pick a new password before entering the app. Accounts
  // created from Admin without a password start at 0: they set their own password
  // through an invite, so there is nothing to force.
  ['first_login', 'INTEGER DEFAULT 0'],
];

function tableColumns(table: 'accounts' | 'sessions'): Set<string> {
  // PRAGMA cannot take a bound parameter; the table name is a closed union here.
  const rows = db
    .prepare(`PRAGMA table_info(${table})`)
    .all() as unknown as Array<{name: string}>;
  return new Set(rows.map(row => row.name));
}

function addColumnIfMissing(
  table: 'accounts',
  existing: Set<string>,
  name: string,
  definition: string,
): void {
  if (existing.has(name)) return;
  // Only constant identifiers/SQL types are interpolated; no user input.
  db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${definition}`);
  existing.add(name);
}

let migrated = false;

/** Creates/updates the auth schema. Idempotent; safe to call on every boot. */
export function migrateAuthSchema(): void {
  if (migrated) return;

  const accountColumns = tableColumns('accounts');
  for (const [name, definition] of ACCOUNT_COLUMNS) {
    addColumnIfMissing('accounts', accountColumns, name, definition);
  }

  db.exec(`
    CREATE TABLE IF NOT EXISTS sessions (
      id TEXT PRIMARY KEY,
      account_id TEXT NOT NULL,
      -- SHA-256 of the opaque cookie token. The token itself is never stored.
      token_hash TEXT NOT NULL UNIQUE,
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      ip TEXT,
      user_agent TEXT
    );
    CREATE INDEX IF NOT EXISTS sessions_account ON sessions(account_id);
    CREATE INDEX IF NOT EXISTS sessions_expires ON sessions(expires_at);
  `);

  // Lazy cleanup; expired rows would be rejected anyway.
  db.prepare('DELETE FROM sessions WHERE expires_at <= ?').run(Date.now());

  // The 2FA tables are owned by auth/two-factor.ts; migrating them at boot means
  // a backup/restore always sees them and expired login challenges are cleared.
  ensureTwoFactorSchema();
  migrated = true;
}

migrateAuthSchema();
