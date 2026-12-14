/**
 * Permanent message delete for the agent API (scope `delete`).
 *
 * The rest of the app only ever moves a message to Trash; emptying Trash is a
 * browser/owner action in `mail/api.ts`. That is still the default for agents
 * (`DELETE /api/agent/messages/:id` moves to Trash, `POST …/move {folder:"trash"}`
 * and `mail/api.ts#deleteToTrash`). This module is the one extra path the v2
 * agent API adds: `?permanent=1` drops the stored copy.
 *
 * Safety rules:
 * - The lookup and the delete are both scoped to `account_id`, so an id from
 *   another account can never be deleted (the route answers 404 instead).
 * - Only rows that belong to the copy are removed. Content-addressed attachment
 *   blobs are **not** deleted here: the storage layer dedupes them across
 *   messages and owns their lifetime.
 * - Side tables are created lazily by other subsystems (IMAP, drafts, storage),
 *   so every side delete is best effort: a missing table must not resurrect a
 *   message row that is already gone, and must not fail the request.
 *
 * Node-only (node:sqlite via the shared store).
 */

import {db} from '../mail/db.js';

/** True when a message of this account exists (used before the side deletes). */
function messageExists(accountId: string, id: string): boolean {
  const row = db
    .prepare('SELECT 1 AS hit FROM messages WHERE id = ? AND account_id = ?')
    .get(id, accountId) as unknown as {hit: number} | undefined;
  return row !== undefined;
}

/** Runs one cleanup statement, ignoring a missing table/column. */
function bestEffort(sql: string, id: string): void {
  try {
    db.prepare(sql).run(id);
  } catch {
    // Table/column absent in this install (imap, drafts, storage not loaded).
  }
}

/**
 * Permanently deletes one message of one account. Returns false when the id is
 * unknown or belongs to another account (the caller turns that into 404).
 *
 * Removes, in order, the rows that describe this copy:
 *   message_tags          plus-addressing categories of the copy
 *   imap_message_flags    IMAP \Deleted/\Draft/\Answered + keywords
 *   imap_message_modseq   CONDSTORE per-message mod-sequence
 *   draft_meta            composer draft state (drafts only)
 *   message_attachments   attachment links added by the storage layer
 *   messages              the copy itself
 */
export function permanentDeleteMessage(accountId: string, id: string): boolean {
  if (!messageExists(accountId, id)) return false;

  bestEffort('DELETE FROM message_tags WHERE message_id = ?', id);
  bestEffort('DELETE FROM imap_message_flags WHERE message_id = ?', id);
  bestEffort('DELETE FROM imap_message_modseq WHERE message_id = ?', id);
  bestEffort('DELETE FROM draft_meta WHERE message_id = ?', id);
  bestEffort('DELETE FROM message_attachments WHERE message_id = ?', id);

  const result = db.prepare('DELETE FROM messages WHERE id = ? AND account_id = ?').run(id, accountId);
  return Number(result.changes) > 0;
}
