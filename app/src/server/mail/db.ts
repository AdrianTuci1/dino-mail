/**
 * Self-contained mail store: one SQLite file, no external mail server.
 *
 * Uses the built-in `node:sqlite` module (Node 22+), so the VPS image needs no
 * native build step. The Worker target does not run this file.
 */

import {DatabaseSync} from 'node:sqlite';
import {mkdirSync} from 'node:fs';
import {dirname} from 'node:path';
import {randomUUID} from 'node:crypto';

const DB_PATH = process.env.MAIL_DB_PATH ?? './data/mail.db';
mkdirSync(dirname(DB_PATH), {recursive: true});

export const db = new DatabaseSync(DB_PATH);

db.exec(`
  PRAGMA journal_mode = WAL;
  CREATE TABLE IF NOT EXISTS accounts (
    id TEXT PRIMARY KEY,
    email TEXT NOT NULL UNIQUE,
    name TEXT,
    created_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS mailboxes (
    id TEXT PRIMARY KEY,
    account_id TEXT NOT NULL,
    name TEXT NOT NULL,
    role TEXT NOT NULL,
    UNIQUE(account_id, role)
  );
  CREATE TABLE IF NOT EXISTS messages (
    id TEXT PRIMARY KEY,
    account_id TEXT NOT NULL,
    mailbox_id TEXT NOT NULL,
    uid INTEGER NOT NULL,
    message_id TEXT,
    thread_id TEXT,
    in_reply_to TEXT,
    from_name TEXT,
    from_email TEXT,
    to_json TEXT NOT NULL DEFAULT '[]',
    subject TEXT,
    preview TEXT,
    body_text TEXT,
    body_html TEXT,
    raw TEXT,
    size INTEGER NOT NULL DEFAULT 0,
    received_at INTEGER NOT NULL,
    seen INTEGER NOT NULL DEFAULT 0,
    flagged INTEGER NOT NULL DEFAULT 0
  );
  CREATE UNIQUE INDEX IF NOT EXISTS messages_mailbox_uid ON messages(mailbox_id, uid);
  CREATE INDEX IF NOT EXISTS messages_received ON messages(received_at DESC);
  CREATE INDEX IF NOT EXISTS messages_thread ON messages(thread_id);
  -- Plus-addressing categories (you+news@host -> 'news'). One row per tag of one
  -- stored copy; the copy is identified by messages.id, which is already scoped to
  -- its account. account_id is denormalised so the category list (and the bulk tag
  -- delete) never has to join messages unless it needs folder/unread state.
  CREATE TABLE IF NOT EXISTS message_tags (
    message_id TEXT NOT NULL,
    tag TEXT NOT NULL,
    account_id TEXT NOT NULL,
    created_at INTEGER,
    PRIMARY KEY (message_id, tag)
  );
  CREATE INDEX IF NOT EXISTS message_tags_account_tag ON message_tags(account_id, tag);
`);

// Schema evolution without a migration step: `messages.body_html` stores the
// HTML body of a message for the reader (see mail/html.ts). It was added after
// the first release, so existing store files get the column lazily here, the
// first time the process opens the database. New files already have it from the
// CREATE TABLE above. `NULL` means "not extracted yet" (legacy row), `''` means
// "known to have no HTML part" and a non-empty string is the HTML body.
const messageColumns = db.prepare('PRAGMA table_info(messages)').all() as unknown as Array<{
  name: string;
}>;
if (!messageColumns.some(column => column.name === 'body_html')) {
  db.exec('ALTER TABLE messages ADD COLUMN body_html TEXT');
}

export interface Account {
  id: string;
  email: string;
  name: string | null;
}

const DEFAULT_EMAIL = process.env.ADMIN_EMAIL ?? 'you@localhost';
const DEFAULT_NAME = process.env.ADMIN_NAME ?? 'Local user';

function seedDefault(): Account {
  const existing = db
    .prepare('SELECT id, email, name FROM accounts ORDER BY created_at LIMIT 1')
    .get() as Account | undefined;
  if (existing) return existing;

  const accountId = randomUUID();
  const now = Date.now();
  db.prepare('INSERT INTO accounts (id, email, name, created_at) VALUES (?, ?, ?, ?)').run(
    accountId,
    DEFAULT_EMAIL,
    DEFAULT_NAME,
    now,
  );
  db.prepare('INSERT INTO mailboxes (id, account_id, name, role) VALUES (?, ?, ?, ?)').run(
    randomUUID(),
    accountId,
    'Inbox',
    'inbox',
  );
  return {id: accountId, email: DEFAULT_EMAIL, name: DEFAULT_NAME};
}

export const defaultAccount: Account = seedDefault();

export function inboxMailboxId(accountId: string): string {
  const row = db
    .prepare("SELECT id FROM mailboxes WHERE account_id = ? AND role = 'inbox'")
    .get(accountId) as {id: string} | undefined;
  if (row) return row.id;
  const id = randomUUID();
  db.prepare('INSERT INTO mailboxes (id, account_id, name, role) VALUES (?, ?, ?, ?)').run(
    id,
    accountId,
    'Inbox',
    'inbox',
  );
  return id;
}

/** Returns the account's spam/junk mailbox id, creating it if missing. */
export function spamMailboxId(accountId: string): string {
  const row = db
    .prepare("SELECT id FROM mailboxes WHERE account_id = ? AND role = 'spam'")
    .get(accountId) as {id: string} | undefined;
  if (row) return row.id;
  const id = randomUUID();
  db.prepare('INSERT INTO mailboxes (id, account_id, name, role) VALUES (?, ?, ?, ?)').run(
    id,
    accountId,
    'Spam',
    'spam',
  );
  return id;
}

/** Next IMAP UID for a mailbox (1-based, monotonic). */
/**
 * Reserves the next UID for a mailbox. The counter survives expunges and is
 * shared with the IMAP server (same table), so a message can never reuse a UID.
 */
export function nextUid(mailboxId: string): number {
  db.exec(
    'CREATE TABLE IF NOT EXISTS imap_mailbox_uidnext (mailbox_id TEXT PRIMARY KEY, next_uid INTEGER NOT NULL)',
  );
  const maxRow = db
    .prepare('SELECT MAX(uid) AS maxUid FROM messages WHERE mailbox_id = ?')
    .get(mailboxId) as unknown as {maxUid: number | null} | undefined;
  const stored = db
    .prepare('SELECT next_uid FROM imap_mailbox_uidnext WHERE mailbox_id = ?')
    .get(mailboxId) as unknown as {next_uid: number} | undefined;
  const uid = Math.max(Number(maxRow?.maxUid ?? 0) + 1, Number(stored?.next_uid ?? 1));
  db.prepare(
    `INSERT INTO imap_mailbox_uidnext (mailbox_id, next_uid) VALUES (?, ?)
     ON CONFLICT(mailbox_id) DO UPDATE SET next_uid = MAX(imap_mailbox_uidnext.next_uid, excluded.next_uid)`,
  ).run(mailboxId, uid + 1);
  return uid;
}

export function ensureMailbox(accountId: string, name: string, role: string): string {
  const row = db
    .prepare('SELECT id FROM mailboxes WHERE account_id = ? AND name = ?')
    .get(accountId, name) as {id: string} | undefined;
  if (row) return row.id;
  const id = randomUUID();
  db.prepare('INSERT INTO mailboxes (id, account_id, name, role) VALUES (?, ?, ?, ?)').run(
    id,
    accountId,
    name,
    role,
  );
  return id;
}
