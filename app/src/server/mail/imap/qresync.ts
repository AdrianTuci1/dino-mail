/**
 * QRESYNC (RFC 7162 §3.2) expunge history for the IMAP layer.
 *
 * CONDSTORE alone only tracks the mod-sequence of a *message* (flags). To answer
 * `VANISHED (EARLIER)` a QRESYNC server must also remember, for every destroyed
 * message, the UID and the mailboxes' mod-sequence that the expunge consumed.
 * This module owns that append-only side table; like `condstore.ts` it creates
 * its schema here so `mail/db.ts` stays untouched.
 *
 * QRESYNC is advertised only when this table could be created
 * (`qresyncStoreAvailable()`), and the IMAP layer records an expunge only after
 * it has already reserved the matching mod-sequence with `nextModseq()`, so the
 * history rows and HIGHESTMODSEQ can never disagree.
 */

import {db} from '../db.js';

/** One remembered destruction: the UID that disappeared and its expunge mod-seq. */
export interface ExpungedMessage {
  uid: number;
  modseq: number;
}

interface ExpungeRow {
  uid: number;
  modseq: number;
}

/** Set once at import: false when the side table cannot be created (QRESYNC is then not advertised). */
let available = true;

try {
  db.exec(`
    CREATE TABLE IF NOT EXISTS imap_expunge_history (
      mailbox_id TEXT NOT NULL,
      uid INTEGER NOT NULL,
      modseq INTEGER NOT NULL,
      PRIMARY KEY (mailbox_id, uid)
    );
    CREATE INDEX IF NOT EXISTS imap_expunge_history_mailbox
      ON imap_expunge_history(mailbox_id, modseq);
  `);
} catch (error) {
  // Degrade to plain CONDSTORE rather than failing IMAP startup.
  available = false;
  console.error('[imap] QRESYNC expunge history table is unavailable; advertising CONDSTORE only', error);
}

/** True when the expunge history can be read/written, i.e. when QRESYNC may be advertised. */
export function qresyncStoreAvailable(): boolean {
  return available;
}

/**
 * Remembers that `uid` was permanently removed from `mailboxId` by an expunge
 * that consumed `modseq`. UIDs are never reused, so a conflict can only happen
 * if the same expunge is recorded twice; keep the highest mod-sequence then.
 */
export function recordExpunge(mailboxId: string, uid: number, modseq: number): void {
  if (!available) return;
  db.prepare(
    `INSERT INTO imap_expunge_history (mailbox_id, uid, modseq) VALUES (?, ?, ?)
     ON CONFLICT(mailbox_id, uid) DO UPDATE SET modseq = MAX(imap_expunge_history.modseq, excluded.modseq)`,
  ).run(mailboxId, uid, modseq);
}

/**
 * The messages destroyed from the mailbox after `sinceModseq`, oldest UID first.
 * This is exactly the input for a `VANISHED (EARLIER)` response. History is
 * never pruned, so the whole replay range is available for the life of the DB.
 */
export function expungedSince(mailboxId: string, sinceModseq: number): ExpungedMessage[] {
  if (!available) return [];
  const rows = db
    .prepare(
      `SELECT uid, modseq FROM imap_expunge_history
       WHERE mailbox_id = ? AND modseq > ? ORDER BY uid ASC`,
    )
    .all(mailboxId, sinceModseq) as unknown as ExpungeRow[];
  return rows.map(row => ({uid: Number(row.uid), modseq: Number(row.modseq)}));
}

/** The lowest mod-sequence ever spent on an expunge in the mailbox, or null when none. */
export function earliestExpungeModseq(mailboxId: string): number | null {
  if (!available) return null;
  const row = db
    .prepare('SELECT MIN(modseq) AS modseq FROM imap_expunge_history WHERE mailbox_id = ?')
    .get(mailboxId) as unknown as {modseq: number | null} | undefined;
  const value = Number(row?.modseq ?? 0);
  return value > 0 ? value : null;
}
