/**
 * App passwords: revocable credentials for mail clients (IMAP/SMTP submission).
 *
 * The account password belongs to the web login, so a mail client should not
 * have to store it. An app password is a random, high-entropy secret shown once
 * at creation and stored only as a scrypt hash (the same `auth/password.ts`
 * format as account passwords). Each one can be limited to a protocol and can be
 * revoked without touching the account password.
 *
 * Schema is created lazily on first use, so `mail/db.ts` stays untouched and a
 * deployment that never creates an app password never pays for the table.
 *
 * Node-only (node:sqlite via the shared store).
 */

import {randomBytes, randomUUID} from 'node:crypto';
import {db} from '../mail/db.js';
// Side-effect import inside accounts.ts: guarantees the auth columns exist.
import {findAccountByEmail} from './accounts.js';
import {hashPassword, verifyPassword} from './password.js';

/** Protocols a mail client can authenticate with. */
export type MailProtocol = 'imap' | 'smtp';

export const MAIL_PROTOCOLS: readonly MailProtocol[] = ['imap', 'smtp'];

/** Everything a caller needs after a successful mail login; never the hash. */
export interface MailAccount {
  id: string;
  email: string;
  name: string | null;
  role: string | null;
}

/** A stored app password, minus the hash. */
export interface AppPasswordSummary {
  id: string;
  label: string;
  protocols: MailProtocol[];
  createdAt: number;
  lastUsedAt: number | null;
}

/** Returned by createAppPassword: the plaintext is shown exactly once. */
export interface CreatedAppPassword extends AppPasswordSummary {
  password: string;
}

interface AppPasswordRow {
  id: string;
  account_id: string;
  label: string;
  hash: string;
  protocols: string;
  created_at: number;
  last_used_at: number | null;
}

let tableReady = false;

/** Creates the table/index on first use. Idempotent. */
function ensureTable(): void {
  if (tableReady) return;
  db.exec(`
    CREATE TABLE IF NOT EXISTS app_passwords (
      id TEXT PRIMARY KEY,
      account_id TEXT NOT NULL,
      label TEXT NOT NULL,
      -- scrypt hash in the auth/password.ts format; the secret itself is never stored.
      hash TEXT NOT NULL,
      -- Comma-separated MailProtocol list ('imap,smtp'); empty means all protocols.
      protocols TEXT NOT NULL DEFAULT 'imap,smtp',
      created_at INTEGER NOT NULL,
      last_used_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS app_passwords_account ON app_passwords(account_id);
  `);
  tableReady = true;
}

// No 0/O/1/l/I: the secret is typed by hand into mail clients.
const PASSWORD_ALPHABET = 'abcdefghijkmnpqrstuvwxyz23456789';
const PASSWORD_GROUPS = 6;
const PASSWORD_GROUP_SIZE = 4; // 24 chars * log2(32) = 120 bits of entropy.

/** Human-friendly random secret: xxxx-xxxx-xxxx-xxxx-xxxx-xxxx. */
function generatePassword(): string {
  const groups: string[] = [];
  for (let group = 0; group < PASSWORD_GROUPS; group++) {
    let chunk = '';
    // randomBytes rejects are not a thing; drawing from a 32-symbol alphabet is unbiased
    // because 256 is a multiple of 32.
    for (const byte of randomBytes(PASSWORD_GROUP_SIZE)) {
      chunk += PASSWORD_ALPHABET[byte % PASSWORD_ALPHABET.length] ?? '';
    }
    groups.push(chunk);
  }
  return groups.join('-');
}

/** Normalizes and validates a requested protocol list. Unknown values are ignored. */
export function normalizeProtocols(value: unknown): MailProtocol[] {
  if (value === undefined || value === null) return [...MAIL_PROTOCOLS];
  const values = Array.isArray(value) ? value : String(value).split(',');
  const selected: MailProtocol[] = [];
  for (const item of values) {
    const candidate = String(item).trim().toLowerCase();
    if ((MAIL_PROTOCOLS as readonly string[]).includes(candidate) && !selected.includes(candidate as MailProtocol)) {
      selected.push(candidate as MailProtocol);
    }
  }
  return selected.length > 0 ? selected : [...MAIL_PROTOCOLS];
}

function protocolsToStored(protocols: MailProtocol[]): string {
  return normalizeProtocols(protocols).join(',');
}

function protocolsFromStored(stored: string | null | undefined): MailProtocol[] {
  return normalizeProtocols(stored ?? '');
}

/** True when a stored protocol restriction allows the given protocol. */
function allowsProtocol(stored: string | null | undefined, protocol: MailProtocol): boolean {
  const protocols = protocolsFromStored(stored);
  // An empty/unknown stored value is treated as "all protocols" rather than a lockout.
  return protocols.length === 0 || protocols.includes(protocol);
}

function summaryOf(row: AppPasswordRow): AppPasswordSummary {
  return {
    id: row.id,
    label: row.label,
    protocols: protocolsFromStored(row.protocols),
    createdAt: Number(row.created_at),
    lastUsedAt: row.last_used_at === null ? null : Number(row.last_used_at),
  };
}

function publicAccount(row: ReturnType<typeof findAccountByEmail>): MailAccount | null {
  if (!row) return null;
  return {id: row.id, email: row.email, name: row.name, role: row.role};
}

/**
 * Creates an app password for the account with this email. Returns null when no
 * such account exists; the plaintext `password` is returned only here, once.
 */
export async function createAppPassword(
  email: string,
  label = 'App password',
  protocols: MailProtocol[] | string = [...MAIL_PROTOCOLS],
): Promise<CreatedAppPassword | null> {
  ensureTable();
  const account = findAccountByEmail(email.trim());
  if (!account) return null;

  const password = generatePassword();
  const hash = await hashPassword(password);
  const id = randomUUID();
  const createdAt = Date.now();
  const normalizedLabel = label.trim().slice(0, 120) || 'App password';
  const storedProtocols = protocolsToStored(normalizeProtocols(protocols));

  db.prepare(
    `INSERT INTO app_passwords (id, account_id, label, hash, protocols, created_at, last_used_at)
     VALUES (?, ?, ?, ?, ?, ?, NULL)`,
  ).run(id, account.id, normalizedLabel, hash, storedProtocols, createdAt);

  return {
    id,
    label: normalizedLabel,
    protocols: protocolsFromStored(storedProtocols),
    createdAt,
    lastUsedAt: null,
    password,
  };
}

/** All app passwords of one account, newest first. Hashes are never returned. */
export function listAppPasswords(email: string): AppPasswordSummary[] {
  ensureTable();
  const account = findAccountByEmail(email.trim());
  if (!account) return [];
  const rows = db
    .prepare(
      `SELECT id, account_id, label, hash, protocols, created_at, last_used_at
         FROM app_passwords WHERE account_id = ? ORDER BY created_at DESC`,
    )
    .all(account.id) as unknown as AppPasswordRow[];
  return rows.map(summaryOf);
}

/** Revokes one app password (scoped to the account so ids cannot be used cross-account). */
export function revokeAppPassword(email: string, id: string): boolean {
  ensureTable();
  const account = findAccountByEmail(email.trim());
  if (!account) return false;
  const result = db
    .prepare('DELETE FROM app_passwords WHERE id = ? AND account_id = ?')
    .run(id, account.id);
  return Number(result.changes) > 0;
}

/** Revokes every app password of an account; returns how many were removed. */
export function revokeAllAppPasswords(email: string): number {
  ensureTable();
  const account = findAccountByEmail(email.trim());
  if (!account) return 0;
  const result = db.prepare('DELETE FROM app_passwords WHERE account_id = ?').run(account.id);
  return Number(result.changes);
}

/**
 * Verifies credentials presented by a mail client.
 *
 * Accepts either the account password (the web login) or any app password of
 * that account. When `protocol` is given, an app password restricted to other
 * protocols is refused; the account password always works. Returns the account
 * or null — never throws for bad input, a disabled account or a missing user.
 *
 * A successful app-password login bumps `last_used_at` for the UI.
 */
export async function verify(
  email: string,
  password: string,
  protocol?: MailProtocol,
): Promise<MailAccount | null> {
  ensureTable();
  const normalizedEmail = typeof email === 'string' ? email.trim().toLowerCase() : '';
  if (normalizedEmail.length === 0 || typeof password !== 'string' || password.length === 0) {
    return null;
  }

  const account = findAccountByEmail(normalizedEmail);
  if (account?.disabled === 1) return null;

  if (account?.password_hash) {
    if (await verifyPassword(account.password_hash, password)) return publicAccount(account);
  }

  if (account) {
    const rows = db
      .prepare('SELECT id, account_id, label, hash, protocols, created_at, last_used_at FROM app_passwords WHERE account_id = ?')
      .all(account.id) as unknown as AppPasswordRow[];
    // Hash comparison is timing-safe per row; iterate all candidates so an early
    // match does not reveal how many app passwords exist.
    let matchedId: string | null = null;
    for (const row of rows) {
      if (protocol && !allowsProtocol(row.protocols, protocol)) continue;
      if (await verifyPassword(row.hash, password)) matchedId = row.id;
    }
    if (matchedId) {
      db.prepare('UPDATE app_passwords SET last_used_at = ? WHERE id = ?').run(Date.now(), matchedId);
      return publicAccount(account);
    }
  }

  // Unknown user: burn the same scrypt cost so timing does not reveal whether an
  // account exists (verifyPassword does the dummy derivation for a null hash).
  if (!account) await verifyPassword(null, password);
  return null;
}
