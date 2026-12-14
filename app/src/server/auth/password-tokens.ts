/**
 * One-time invite / password-reset links.
 *
 * A token is 32 random bytes, base64url, returned to the caller exactly once. The
 * database stores only its SHA-256 hash, so a dump of the SQLite file cannot be
 * replayed as a link. Every token is bound to one account and one purpose
 * (`invite` or `reset`), expires after 24 hours, and can be consumed once;
 * consuming it also retires any other outstanding link for that account.
 *
 * Like app passwords, the table is created lazily on first use, so a deployment
 * that never invites anyone never pays for it. Node-only (node:sqlite).
 */

import {createHash, randomBytes, randomUUID} from 'node:crypto';
import {db} from '../mail/db.js';
// Side-effect import: the accounts columns this module writes must exist.
import './schema.js';

/** Invite and reset links are valid for a day. */
export const PASSWORD_TOKEN_TTL_MS = 24 * 60 * 60 * 1000;

/** 32 random bytes -> 43 base64url characters. */
const TOKEN_BYTES = 32;

/** Shape check before touching the store: anything else is a forged token. */
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{20,128}$/;

export type PasswordTokenKind = 'invite' | 'reset';

interface PasswordTokenRow {
  id: string;
  account_id: string;
  kind: string;
  expires_at: number;
  used_at: number | null;
}

/** A freshly issued link. The plaintext `token` is never stored. */
export interface IssuedPasswordToken {
  token: string;
  kind: PasswordTokenKind;
  accountId: string;
  /** Unix epoch milliseconds. */
  expiresAt: number;
}

export type ConsumePasswordTokenResult =
  | {ok: true; accountId: string; kind: PasswordTokenKind}
  | {ok: false; reason: 'invalid' | 'expired' | 'used'};

let tableReady = false;

/** Creates the table/index on first use. Idempotent. */
function ensureTable(): void {
  if (tableReady) return;
  db.exec(`
    CREATE TABLE IF NOT EXISTS password_tokens (
      id TEXT PRIMARY KEY,
      account_id TEXT NOT NULL,
      -- 'invite' or 'reset'; a token is never valid for the other purpose.
      kind TEXT NOT NULL,
      -- SHA-256 of the opaque link token. The token itself is never stored.
      token_hash TEXT NOT NULL UNIQUE,
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      -- Set when consumed; a used token is rejected even before it expires.
      used_at INTEGER,
      -- Account that generated the link, for audit only.
      created_by TEXT
    );
    CREATE INDEX IF NOT EXISTS password_tokens_account ON password_tokens(account_id);
    CREATE INDEX IF NOT EXISTS password_tokens_expires ON password_tokens(expires_at);
  `);
  tableReady = true;
}

function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

/** Retires every outstanding link of one kind for an account. */
function retireOutstanding(accountId: string, kind: PasswordTokenKind, now: number): void {
  db.prepare(
    `UPDATE password_tokens SET used_at = ?
      WHERE account_id = ? AND kind = ? AND used_at IS NULL`,
  ).run(now, accountId, kind);
}

/**
 * Issues a one-time link for the account. Any previous unused link of the same
 * kind is retired, so an admin who clicks "invite" twice invalidates the first
 * link instead of leaving two live secrets around.
 */
export function issuePasswordToken(
  accountId: string,
  kind: PasswordTokenKind,
  createdBy: string | null,
): IssuedPasswordToken {
  ensureTable();
  const now = Date.now();
  retireOutstanding(accountId, kind, now);

  // Lazy cleanup; expired rows would be rejected anyway.
  db.prepare('DELETE FROM password_tokens WHERE expires_at <= ?').run(now);

  const token = randomBytes(TOKEN_BYTES).toString('base64url');
  const expiresAt = now + PASSWORD_TOKEN_TTL_MS;
  db.prepare(
    `INSERT INTO password_tokens (id, account_id, kind, token_hash, created_at, expires_at, used_at, created_by)
     VALUES (?, ?, ?, ?, ?, ?, NULL, ?)`,
  ).run(randomUUID(), accountId, kind, hashToken(token), now, expiresAt, createdBy);

  return {token, kind, accountId, expiresAt};
}

/**
 * Claims a token. The row is marked used with a conditional UPDATE, so two
 * concurrent requests cannot both consume the same link. All failure modes look
 * the same to the caller (see routes): only the account holder should be able to
 * tell an expired link from a forged one.
 */
export function consumePasswordToken(
  token: unknown,
  kind: PasswordTokenKind,
): ConsumePasswordTokenResult {
  ensureTable();
  if (typeof token !== 'string' || !TOKEN_PATTERN.test(token)) {
    return {ok: false, reason: 'invalid'};
  }

  const row = db
    .prepare(
      `SELECT id, account_id, kind, expires_at, used_at
         FROM password_tokens WHERE token_hash = ?`,
    )
    .get(hashToken(token)) as unknown as PasswordTokenRow | undefined;
  if (!row || row.kind !== kind) return {ok: false, reason: 'invalid'};
  if (row.used_at !== null) return {ok: false, reason: 'used'};

  const now = Date.now();
  if (row.expires_at <= now) {
    db.prepare('DELETE FROM password_tokens WHERE id = ?').run(row.id);
    return {ok: false, reason: 'expired'};
  }

  const claimed = db
    .prepare('UPDATE password_tokens SET used_at = ? WHERE id = ? AND used_at IS NULL')
    .run(now, row.id);
  if (Number(claimed.changes) !== 1) return {ok: false, reason: 'used'};

  // A password change invalidates every other outstanding link for the account.
  db.prepare(
    'UPDATE password_tokens SET used_at = ? WHERE account_id = ? AND used_at IS NULL',
  ).run(now, row.account_id);

  return {ok: true, accountId: row.account_id, kind};
}

/** Retires every outstanding link for an account (e.g. after a password set). */
export function revokePasswordTokens(accountId: string): void {
  ensureTable();
  retireOutstanding(accountId, 'invite', Date.now());
  retireOutstanding(accountId, 'reset', Date.now());
}
