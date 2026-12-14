/**
 * CONDSTORE (RFC 7162) mod-sequence state for the IMAP layer.
 *
 * Every message owns a positive mod-sequence that is bumped whenever its
 * metadata (in practice: flags) changes. Each mailbox owns a monotonic
 * counter, HIGHESTMODSEQ, which never decreases and from which appended or
 * copied messages draw their initial value.
 *
 * The side tables are created here so `mail/db.ts` stays untouched, matching
 * how the IMAP layer already keeps its flags and UIDNEXT tables.
 *
 * Scope note: this module owns the per-message/per-mailbox mod-sequence state.
 * The QRESYNC expunge history (the UID + mod-sequence of destroyed messages,
 * needed for VANISHED) lives next door in `qresync.ts`; the IMAP layer reserves
 * the mod-sequence for each expunge here and records it there.
 */

import {db} from '../db.js';

db.exec(`
  CREATE TABLE IF NOT EXISTS imap_message_modseq (
    message_id TEXT PRIMARY KEY,
    mailbox_id TEXT NOT NULL,
    modseq INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS imap_mailbox_modseq (
    mailbox_id TEXT PRIMARY KEY,
    highest_modseq INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS imap_message_modseq_mailbox ON imap_message_modseq(mailbox_id);
`);

/** The value a message without a stored mod-sequence is treated as having. */
const BASELINE_MODSEQ = 1;

interface MailboxModseqRow {
  highest_modseq: number;
}

interface MessageModseqRow {
  modseq: number;
}

function maxMessageModseq(mailboxId: string): number {
  const row = db
    .prepare('SELECT MAX(modseq) AS modseq FROM imap_message_modseq WHERE mailbox_id = ?')
    .get(mailboxId) as unknown as {modseq: number | null} | undefined;
  return Number(row?.modseq ?? 0);
}

/** The persisted counter value, 0 when the mailbox was never modified. */
function storedHighest(mailboxId: string): number {
  const row = db
    .prepare('SELECT highest_modseq FROM imap_mailbox_modseq WHERE mailbox_id = ?')
    .get(mailboxId) as unknown as MailboxModseqRow | undefined;
  return Number(row?.highest_modseq ?? 0);
}

/**
 * The highest mod-sequence known for a mailbox. Falls back to the highest
 * per-message value when the counter row is missing (for example mail written
 * before the table existed), never below the baseline.
 */
export function highestModseq(mailboxId: string): number {
  return Math.max(BASELINE_MODSEQ, storedHighest(mailboxId), maxMessageModseq(mailboxId));
}

/**
 * Reserves the next mod-sequence for a mailbox. The first value handed out is
 * 1; afterwards it is one more than the highest value ever used in the mailbox,
 * so it never repeats even after expunges or a server restart (RFC 7162 3.1).
 */
export function nextModseq(mailboxId: string): number {
  const next = Math.max(storedHighest(mailboxId), maxMessageModseq(mailboxId), BASELINE_MODSEQ - 1) + 1;
  db.prepare(
    `INSERT INTO imap_mailbox_modseq (mailbox_id, highest_modseq) VALUES (?, ?)
     ON CONFLICT(mailbox_id) DO UPDATE SET highest_modseq = excluded.highest_modseq`,
  ).run(mailboxId, next);
  return next;
}

/** The stored mod-sequence of a message, or the baseline for legacy mail. */
export function messageModseq(messageId: string): number {
  const row = db
    .prepare('SELECT modseq FROM imap_message_modseq WHERE message_id = ?')
    .get(messageId) as unknown as MessageModseqRow | undefined;
  return Math.max(BASELINE_MODSEQ, Number(row?.modseq ?? BASELINE_MODSEQ));
}

/** Stores the mod-sequence of a message (used on INSERT/APPEND/COPY). */
export function setMessageModseq(messageId: string, mailboxId: string, modseq: number): void {
  db.prepare(
    `INSERT INTO imap_message_modseq (message_id, mailbox_id, modseq) VALUES (?, ?, ?)
     ON CONFLICT(message_id) DO UPDATE SET mailbox_id = excluded.mailbox_id, modseq = excluded.modseq`,
  ).run(messageId, mailboxId, modseq);
}

/**
 * Assigns a fresh mod-sequence to a message whose flags changed, returning the
 * new value. A flag change that leaves the flag set unchanged must not call
 * this: RFC 7162 3.1 says setting an already set flag SHOULD NOT bump MODSEQ.
 */
export function bumpMessageModseq(messageId: string, mailboxId: string): number {
  const modseq = nextModseq(mailboxId);
  setMessageModseq(messageId, mailboxId, modseq);
  return modseq;
}

/** Drops the mod-sequence of an expunged message. */
export function forgetMessage(messageId: string): void {
  db.prepare('DELETE FROM imap_message_modseq WHERE message_id = ?').run(messageId);
}

/**
 * Assigns a fresh mod-sequence to messages in the mailbox that do not have one
 * yet (mail delivered through SMTP or the web API, which never touch the IMAP
 * layer). Called when a mailbox is opened/queried so CONDSTORE clients see a
 * monotonic MODSEQ for externally delivered mail as well.
 */
export function reconcileModseqs(mailboxId: string): void {
  const missing = db
    .prepare(
      `SELECT id FROM messages
       WHERE mailbox_id = ? AND id NOT IN (SELECT message_id FROM imap_message_modseq)
       ORDER BY uid ASC`,
    )
    .all(mailboxId) as unknown as Array<{id: string}>;
  for (const row of missing) setMessageModseq(row.id, mailboxId, nextModseq(mailboxId));
}
