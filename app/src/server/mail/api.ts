/**
 * Queries over the local mail store, used by the app (and only the app).
 *
 * Every read/write takes the acting `accountId`: the mail routes resolve it from
 * the signed session plus the account-switch cookie (see `mail/routes.ts`), and
 * IMAP resolves it from the connection's LOGIN. Folders are rows of `mailboxes`;
 * a message belongs to exactly one folder (`messages.mailbox_id`) and moving it
 * gives it a fresh UID, because UIDs are per-mailbox (the IMAP invariant in
 * `db.ts`).
 *
 * Writes never delete mail: "delete" moves a message to Trash, and deleting a
 * mailbox only disables it. The one hard delete is `emptyTrash`, requested
 * explicitly by owner/admin.
 */

import {randomUUID} from 'node:crypto';
import {db, defaultAccount, ensureMailbox, nextUid} from './db.js';
import {normalizeTag} from './routing.js';
import {findDomainByHostname} from '../domains/schema.js';
import {bodyHtmlValue} from './html.js';

/** Canonical folder keys used by the API and the client. */
export const FOLDER_KEYS = ['inbox', 'sent', 'drafts', 'archive', 'spam', 'trash', 'starred'] as const;
export type FolderKey = (typeof FOLDER_KEYS)[number];

/** A real folder (starred is a cross-folder flag view, not a row in `mailboxes`). */
export type RealFolderKey = Exclude<FolderKey, 'starred'>;

/** API folder key -> role stored in `mailboxes.role`. */
export const FOLDER_ROLES: Record<RealFolderKey, string> = {
  inbox: 'inbox',
  sent: 'sent',
  drafts: 'draft',
  archive: 'archive',
  spam: 'spam',
  trash: 'trash',
};

/** API folder key -> display name used when a folder has to be created. */
const FOLDER_NAMES: Record<RealFolderKey, string> = {
  inbox: 'Inbox',
  sent: 'Sent',
  drafts: 'Drafts',
  archive: 'Archive',
  spam: 'Spam',
  trash: 'Trash',
};

/** role stored in the store -> API folder key. */
const ROLE_TO_KEY: Record<string, RealFolderKey> = {
  inbox: 'inbox',
  sent: 'sent',
  draft: 'drafts',
  drafts: 'drafts',
  archive: 'archive',
  spam: 'spam',
  trash: 'trash',
};

export function isFolderKey(value: unknown): value is FolderKey {
  return typeof value === 'string' && (FOLDER_KEYS as readonly string[]).includes(value);
}

/** Accepts store roles (`draft`) as well as API keys (`drafts`). */
export function normalizeFolder(value: unknown): FolderKey | null {
  if (typeof value !== 'string') return null;
  const key = value.trim().toLowerCase();
  if (key === 'starred') return 'starred';
  const canonical = ROLE_TO_KEY[key];
  if (!canonical) return null;
  return canonical;
}

function folderKeyForRole(role: string | null): RealFolderKey {
  if (!role) return 'inbox';
  return ROLE_TO_KEY[role] ?? 'inbox';
}

/** Canonical API folder key for a stored role, or the raw role for custom folders. */
export function folderDisplayKey(role: string | null): string | null {
  if (!role) return null;
  return ROLE_TO_KEY[role] ?? role;
}

/** A folder row of one account, in the shape the ACL/admin UI needs. */
export interface MailboxFolderRef {
  id: string;
  role: string;
  name: string;
  /** Canonical API folder key (`inbox`, `sent`, ...) or the raw role for custom folders. */
  key: string;
}

/** Roles that identify the Drafts folder (`mailboxes.role` is `draft`, legacy `drafts`). */
const DRAFT_ROLES = ['draft', 'drafts'] as const;

/** SQL `mb.role IN (...)` clause matching the storage roles of one API folder key. */
function rolesForFolder(folder: RealFolderKey): readonly string[] {
  return folder === 'drafts' ? DRAFT_ROLES : [FOLDER_ROLES[folder]];
}

function toFolderRef(row: {id: string; role: string | null; name: string}): MailboxFolderRef {
  const role = row.role ?? 'inbox';
  return {id: row.id, role, name: row.name, key: folderDisplayKey(role) ?? role};
}

/** One folder row by id, scoped to the account; null when unknown/foreign. */
export function findMailbox(accountId: string, mailboxId: string): MailboxFolderRef | null {
  const row = db
    .prepare('SELECT id, role, name FROM mailboxes WHERE id = ? AND account_id = ?')
    .get(mailboxId, accountId) as unknown as {id: string; role: string | null; name: string} | undefined;
  return row ? toFolderRef(row) : null;
}

/** Mailbox id of one API folder key (`drafts` accepts `draft`/`drafts`). */
export function mailboxIdForFolder(accountId: string, folder: RealFolderKey): string | null {
  const roles = rolesForFolder(folder);
  const placeholders = roles.map(() => '?').join(',');
  const row = db
    .prepare(
      `SELECT id FROM mailboxes WHERE account_id = ? AND role IN (${placeholders})
        ORDER BY role LIMIT 1`,
    )
    .get(accountId, ...roles) as unknown as {id: string} | undefined;
  return row?.id ?? null;
}

/** Mailbox id for a stored role (used by the grant API for custom folders too). */
export function mailboxIdForRole(accountId: string, role: string): string | null {
  const row = db
    .prepare('SELECT id FROM mailboxes WHERE account_id = ? AND role = ? LIMIT 1')
    .get(accountId, role) as unknown as {id: string} | undefined;
  return row?.id ?? null;
}

/** Every folder row of one account, canonical order first, then custom by name. */
export function listAccountFolders(accountId: string): MailboxFolderRef[] {
  const rows = db
    .prepare('SELECT id, role, name FROM mailboxes WHERE account_id = ? ')
    .all(accountId) as unknown as Array<{id: string; role: string | null; name: string}>;
  const order = (key: string): number => {
    const index = (FOLDER_KEYS as readonly string[]).indexOf(key);
    return index === -1 ? FOLDER_KEYS.length : index;
  };
  return rows
    .map(toFolderRef)
    .sort((left, right) => order(left.key) - order(right.key) || left.name.localeCompare(right.name));
}

/** Mailbox a message currently lives in, or null when the message is unknown. */
export function messageMailboxId(accountId: string, messageId: string): string | null {
  const row = db
    .prepare('SELECT mailbox_id FROM messages WHERE id = ? AND account_id = ?')
    .get(messageId, accountId) as unknown as {mailbox_id: string} | undefined;
  return row?.mailbox_id ?? null;
}

/**
 * Actions accepted by `POST /api/mail/batch` (see `mail/routes.ts`).
 *
 * `read`/`unread` and `star`/`unstar` set one flag on every selected message;
 * `move` moves to `folder`; `archive`, `spam` and `trash` are shorthand moves to
 * those folders; `delete` is the same as `trash` (mail is never dropped by a
 * batch — the only hard delete stays `emptyTrash`).
 */
export const BATCH_ACTIONS = [
  'read',
  'unread',
  'star',
  'unstar',
  'move',
  'delete',
  'archive',
  'spam',
  'trash',
] as const;
export type BatchAction = (typeof BATCH_ACTIONS)[number];

export function isBatchAction(value: unknown): value is BatchAction {
  return typeof value === 'string' && (BATCH_ACTIONS as readonly string[]).includes(value);
}

/** Maximum ids accepted by one `POST /api/mail/batch` request. */
export const BATCH_MAX_IDS = 200;

/** One message as the batch endpoint needs it: folder + current flags. */
export interface BatchMessageState {
  id: string;
  mailboxId: string;
  /** Current IMAP UID inside `mailboxId` (needed to record a QRESYNC expunge on move). */
  uid: number;
  /** Canonical folder key (or the raw role for custom folders). */
  folder: string;
  unread: boolean;
  flagged: boolean;
}

/**
 * Resolves batch message ids to the acting account's messages, in request
 * order. Ids that do not belong to the account (unknown, or another account's)
 * are omitted: the route counts them as ignored, so a cross-account id can
 * never be touched. Callers cap the list at `BATCH_MAX_IDS` before calling.
 */
export function batchMessageStates(
  accountId: string,
  ids: readonly string[],
): BatchMessageState[] {
  if (ids.length === 0) return [];
  const placeholders = ids.map(() => '?').join(',');
  const rows = db
    .prepare(
      `SELECT m.id AS id, m.mailbox_id AS mailbox_id, m.uid AS uid, mb.role AS mailbox_role,
              m.seen AS seen, m.flagged AS flagged
         FROM messages m
         JOIN mailboxes mb ON mb.id = m.mailbox_id
        WHERE m.account_id = ? AND m.id IN (${placeholders})`,
    )
    .all(accountId, ...ids) as unknown as Array<{
    id: string;
    mailbox_id: string;
    uid: number;
    mailbox_role: string | null;
    seen: number;
    flagged: number;
  }>;
  const byId = new Map(rows.map(row => [row.id, row]));
  const states: BatchMessageState[] = [];
  for (const id of ids) {
    const row = byId.get(id);
    if (!row) continue;
    states.push({
      id: row.id,
      mailboxId: row.mailbox_id,
      uid: Number(row.uid),
      folder: folderDisplayKey(row.mailbox_role) ?? 'inbox',
      unread: row.seen === 0,
      flagged: row.flagged === 1,
    });
  }
  return states;
}

/** One entry of the Admin folder selector. */
export interface FolderOption {
  /** `mailboxes.id`, or null for a canonical folder never used yet (created on grant). */
  id: string | null;
  role: string;
  name: string;
  key: string;
}

/**
 * Every folder the Admin ACL drawer can offer for one account: the real
 * `mailboxes` rows plus the canonical folders that were never materialized (they
 * are created when the grant is saved). Custom folders come last.
 */
export function folderOptions(accountId: string): FolderOption[] {
  const real = listAccountFolders(accountId);
  const byKey = new Map(real.map(folder => [folder.key, folder] as const));
  const options: FolderOption[] = (Object.keys(FOLDER_ROLES) as RealFolderKey[]).map(key => {
    const found = byKey.get(key);
    return found
      ? {id: found.id, role: found.role, name: found.name, key: found.key}
      : {id: null, role: FOLDER_ROLES[key], name: FOLDER_NAMES[key], key};
  });
  for (const folder of real) {
    if (!options.some(option => option.key === folder.key)) {
      options.push({id: folder.id, role: folder.role, name: folder.name, key: folder.key});
    }
  }
  return options;
}

export interface MailListItem {
  id: string;
  threadId: string;
  sender: string;
  email: string;
  subject: string;
  preview: string;
  time: string;
  receivedAt: number;
  unread: boolean;
  flagged: boolean;
  /** Canonical folder key: inbox | sent | drafts | archive | spam | trash. */
  folder: RealFolderKey;
  /** Plus-addressing categories of this copy (`you+news@host` -> `news`), sorted. */
  tags: string[];
  /**
   * True when the stored MIME carries a non-inline attachment part (Gmail-style
   * paperclip in the list). Derived cheaply from the raw MIME
   * (`Content-Disposition: attachment`), so it also covers legacy/Sent copies
   * that never entered the attachment catalog.
   */
  hasAttachments: boolean;
  /** True when the stored MIME carries a calendar part (`text/calendar` / VCALENDAR). */
  hasCalendar: boolean;
}

export interface MailDetail extends MailListItem {
  to: string[];
  /** Plain-text body (what reply/forward/quote use). */
  body: string;
  /**
   * HTML body of the message, or null when it has none. Populated on ingest/send;
   * legacy rows are extracted from the stored raw MIME by the detail route and
   * cached back into `messages.body_html` (see mail/html.ts).
   */
  bodyHtml: string | null;
}

export interface FolderCount {
  key: RealFolderKey;
  role: string;
  name: string;
  count: number;
  unread: number;
}

export interface FolderCounts {
  items: FolderCount[];
  starred: number;
}

/** One plus-addressing category of the acting account (`GET /api/mail/tags`). */
export interface TagCount {
  tag: string;
  /** Messages carrying this tag in the scoped view. */
  count: number;
  /** Of those, how many are unread. */
  unread: number;
}

/** The category list plus the number of distinct messages carrying any tag. */
export interface TagSummary {
  items: TagCount[];
  total: number;
}

interface MessageRow {
  id: string;
  thread_id: string | null;
  from_name: string | null;
  from_email: string | null;
  subject: string | null;
  preview: string | null;
  received_at: number;
  seen: number;
  flagged: number;
  mailbox_role?: string | null;
  /** SQL CASE flags, see SELECT_LIST. */
  has_attachments?: number | null;
  has_calendar?: number | null;
}

interface MessageDetailRow extends MessageRow {
  to_json: string;
  body_text: string | null;
  body_html: string | null;
}

function shortTime(timestamp: number): string {
  const date = new Date(timestamp);
  const today = new Date();
  if (date.toDateString() === today.toDateString()) {
    return date.toLocaleTimeString('ro-RO', {hour: '2-digit', minute: '2-digit'});
  }
  return date.toLocaleDateString('ro-RO', {day: 'numeric', month: 'short'});
}

function toItem(row: MessageRow): MailListItem {
  return {
    id: row.id,
    threadId: row.thread_id ?? row.id,
    sender: row.from_name || row.from_email || 'Unknown',
    email: row.from_email ?? '',
    subject: row.subject ?? '(no subject)',
    preview: row.preview ?? '',
    time: shortTime(row.received_at),
    receivedAt: row.received_at,
    unread: row.seen === 0,
    flagged: row.flagged === 1,
    folder: folderKeyForRole(row.mailbox_role ?? null),
    // Filled by attachTags()/getMessage(); [] keeps every payload self-describing.
    tags: [],
    hasAttachments: row.has_attachments === 1,
    hasCalendar: row.has_calendar === 1,
  };
}

/**
 * List-row projection. The two CASE columns are a deliberately cheap heuristic
 * over the stored raw MIME (no MIME parse per row): a `Content-Disposition:
 * attachment` header means the row gets the paperclip, and a calendar content
 * type/VCALENDAR payload means the row gets the calendar marker. Inline
 * `Content-Disposition: inline` parts (signature logos, cid images) do not
 * count as attachments, matching the reader's chip filter.
 */
const SELECT_LIST = `
  SELECT m.id, m.thread_id, m.from_name, m.from_email, m.subject, m.preview,
         m.received_at, m.seen, m.flagged, mb.role AS mailbox_role,
         CASE WHEN m.raw LIKE '%content-disposition: attachment%'
                OR m.raw LIKE '%content-disposition:attachment%'
              THEN 1 ELSE 0 END AS has_attachments,
         CASE WHEN m.raw LIKE '%text/calendar%'
                OR m.raw LIKE '%begin:vcalendar%'
              THEN 1 ELSE 0 END AS has_calendar
    FROM messages m
    JOIN mailboxes mb ON mb.id = m.mailbox_id
`;

/**
 * Restricts a query to a set of mailbox ids. `null` means "no restriction" (an
 * account-wide grant or the owner); an empty array means "nothing visible".
 */
type MailboxScope = readonly string[] | null;

function mailboxScope(column: string, allowed: MailboxScope): {sql: string; params: string[]} {
  if (allowed === null) return {sql: '', params: []};
  if (allowed.length === 0) return {sql: ' AND 0', params: []};
  return {
    sql: ` AND ${column} IN (${allowed.map(() => '?').join(',')})`,
    params: [...allowed],
  };
}

// ---------------------------------------------------------------------------
// Categories (message_tags)
//
// One row per tag of one stored copy. A tag arrives two ways: `routing.ts`
// parses it out of the recipient plus address (`you+news@` -> `news`) and
// `ingest.ts` writes the rows at delivery, or the reader adds/removes one by
// hand through `addMessageTag`/`removeMessageTag` (same table, same normaliser,
// exposed to IMAP clients as keywords). The helpers here are the read/write side
// the API and the IMAP layer use: tags of a message list, the category list, the
// bulk "drop this category" delete, and the per-message manual edits.
// ---------------------------------------------------------------------------

/** SQL predicate narrowing a message row (`m`) to one plus tag. */
function tagScope(tag: string | null): {sql: string; params: string[]} {
  if (!tag) return {sql: '', params: []};
  return {
    sql: ' AND EXISTS (SELECT 1 FROM message_tags mt WHERE mt.message_id = m.id AND mt.tag = ?)',
    params: [tag],
  };
}

/** Tags of the given messages of one account, keyed by message id, sorted per message. */
export function tagsForMessages(
  accountId: string,
  messageIds: readonly string[],
): Map<string, string[]> {
  const byMessage = new Map<string, string[]>();
  if (messageIds.length === 0) return byMessage;
  const placeholders = messageIds.map(() => '?').join(',');
  const rows = db
    .prepare(
      `SELECT message_id, tag FROM message_tags
        WHERE account_id = ? AND message_id IN (${placeholders})
        ORDER BY tag ASC`,
    )
    .all(accountId, ...messageIds) as unknown as Array<{message_id: string; tag: string}>;
  for (const row of rows) {
    const tags = byMessage.get(row.message_id);
    if (tags) tags.push(row.tag);
    else byMessage.set(row.message_id, [row.tag]);
  }
  return byMessage;
}

/** Fills `tags` on list items in one query (no N+1 per row). */
function attachTags(accountId: string, items: MailListItem[]): MailListItem[] {
  if (items.length === 0) return items;
  const byMessage = tagsForMessages(
    accountId,
    items.map(item => item.id),
  );
  for (const item of items) item.tags = byMessage.get(item.id) ?? [];
  return items;
}

/**
 * Category list of one account: every tag with its message/unread counts, sorted
 * by count desc then tag asc. `allowedMailboxIds` scopes a folder-only grantee to
 * the folders they can read (null = every folder). `total` counts the distinct
 * messages carrying at least one tag in the same scope.
 */
export function listTags(accountId: string, allowedMailboxIds: MailboxScope = null): TagSummary {
  const scope = mailboxScope('m.mailbox_id', allowedMailboxIds);
  const rows = db
    .prepare(
      `SELECT mt.tag AS tag,
              COUNT(*) AS count,
              COALESCE(SUM(CASE WHEN m.seen = 0 THEN 1 ELSE 0 END), 0) AS unread
         FROM message_tags mt
         JOIN messages m ON m.id = mt.message_id
        WHERE mt.account_id = ? AND m.account_id = ? AND mt.tag <> ''${scope.sql}
        GROUP BY mt.tag
        ORDER BY count DESC, mt.tag ASC`,
    )
    .all(accountId, accountId, ...scope.params) as unknown as Array<{
    tag: string;
    count: number;
    unread: number;
  }>;
  const items: TagCount[] = rows.map(row => ({
    tag: row.tag,
    count: Number(row.count),
    unread: Number(row.unread),
  }));

  const totalRow = db
    .prepare(
      `SELECT COUNT(DISTINCT mt.message_id) AS total
         FROM message_tags mt
         JOIN messages m ON m.id = mt.message_id
        WHERE mt.account_id = ? AND m.account_id = ? AND mt.tag <> ''${scope.sql}`,
    )
    .get(accountId, accountId, ...scope.params) as unknown as {total: number} | undefined;

  return {items, total: Number(totalRow?.total ?? 0)};
}

/** Removes one tag from every message of an account. Returns the rows removed. */
export function removeTag(accountId: string, tag: string): number {
  const result = db
    .prepare('DELETE FROM message_tags WHERE account_id = ? AND tag = ?')
    .run(accountId, tag);
  return Number(result.changes);
}

/**
 * Every tag of every message in one mailbox, keyed by message id and sorted per
 * message. IMAP renders these rows as keywords (`FETCH FLAGS` / `SELECT FLAGS`);
 * it reads a whole mailbox at a time, so one query is enough.
 */
export function tagsByMailbox(mailboxId: string): Map<string, string[]> {
  const rows = db
    .prepare(
      `SELECT mt.message_id AS message_id, mt.tag AS tag
         FROM message_tags mt
         JOIN messages m ON m.id = mt.message_id
        WHERE m.mailbox_id = ?
        ORDER BY mt.tag ASC`,
    )
    .all(mailboxId) as unknown as Array<{message_id: string; tag: string}>;
  const byMessage = new Map<string, string[]>();
  for (const row of rows) {
    const tags = byMessage.get(row.message_id);
    if (tags) tags.push(row.tag);
    else byMessage.set(row.message_id, [row.tag]);
  }
  return byMessage;
}

/** One message copy carrying a tag, plus its folder (CONDSTORE modseq bumping). */
export interface TaggedMessageRef {
  id: string;
  mailboxId: string;
}

/** Messages of one account carrying one tag, with their current folder. */
export function taggedMessageRefs(accountId: string, tag: string): TaggedMessageRef[] {
  return db
    .prepare(
      `SELECT m.id AS id, m.mailbox_id AS mailboxId
         FROM message_tags mt
         JOIN messages m ON m.id = mt.message_id
        WHERE mt.account_id = ? AND m.account_id = ? AND mt.tag = ?
        ORDER BY m.received_at ASC`,
    )
    .all(accountId, accountId, tag) as unknown as TaggedMessageRef[];
}

/**
 * Inserts one tag row. Returns false when the message already carried the tag
 * (the table's PRIMARY KEY (message_id, tag) makes this idempotent). The tag must
 * already be normalised: callers go through `normalizeTag` first.
 */
export function addTagRow(messageId: string, accountId: string, tag: string): boolean {
  const result = db
    .prepare(
      `INSERT OR IGNORE INTO message_tags (message_id, tag, account_id, created_at)
       VALUES (?, ?, ?, ?)`,
    )
    .run(messageId, tag, accountId, Date.now());
  return Number(result.changes) > 0;
}

/** Deletes one tag row of one message. Returns false when it was not there. */
export function removeTagRow(messageId: string, tag: string): boolean {
  const result = db
    .prepare('DELETE FROM message_tags WHERE message_id = ? AND tag = ?')
    .run(messageId, tag);
  return Number(result.changes) > 0;
}

/** Drops every tag row of one message (hard delete, IMAP expunge/move source). */
export function removeTagsForMessage(messageId: string): void {
  db.prepare('DELETE FROM message_tags WHERE message_id = ?').run(messageId);
}

/** Copies the tags of one stored copy onto another (IMAP COPY/MOVE destination). */
export function copyTagsForMessage(sourceMessageId: string, targetMessageId: string): void {
  db.prepare(
    `INSERT OR IGNORE INTO message_tags (message_id, tag, account_id, created_at)
     SELECT ?, tag, account_id, created_at FROM message_tags WHERE message_id = ?`,
  ).run(targetMessageId, sourceMessageId);
}

/** Fresh message + the "did anything change" bit of a manual category write. */
export interface ManualTagWrite {
  /** True when the tag row was created/removed by this call. */
  changed: boolean;
  /** The updated message, or null when it is not part of this account. */
  item: MailDetail | null;
}

/**
 * Adds one manual category to one stored copy: the same `message_tags` rows a
 * plus address (`you+news@`) writes, normalised the same way. Returns
 * `changed: false` when the message already carried the tag.
 */
export function addMessageTag(accountId: string, messageId: string, tag: string): ManualTagWrite {
  const normalized = normalizeTag(tag);
  const existing = normalized === null ? null : getMessage(accountId, messageId);
  if (!existing || normalized === null) return {changed: false, item: existing};
  const changed = addTagRow(messageId, accountId, normalized);
  return {changed, item: changed ? getMessage(accountId, messageId) : existing};
}

/** Removes one manual category from one stored copy (idempotent). */
export function removeMessageTag(accountId: string, messageId: string, tag: string): ManualTagWrite {
  const normalized = normalizeTag(tag);
  const existing = normalized === null ? null : getMessage(accountId, messageId);
  if (!existing || normalized === null) return {changed: false, item: existing};
  const changed = removeTagRow(messageId, normalized);
  return {changed, item: changed ? getMessage(accountId, messageId) : existing};
}

/**
 * One page of messages of one folder (newest first), optionally narrowed to one
 * plus tag. `allowedMailboxIds` scopes the result to the folders a folder-only
 * grantee may read (null = all folders). The tag predicate is part of the WHERE
 * clause, so it applies before LIMIT/OFFSET and the counts in `listTags` match.
 *
 * Ordering is `received_at DESC, id DESC`: received_at alone can tie (two mails
 * delivered in the same millisecond), and a stable tiebreaker is what keeps
 * `offset` pages from duplicating or skipping a row. `offset` defaults to 0 and
 * `limit` to 100, so the original `/api/mail/list` contract is unchanged.
 */
export function listByFolder(
  accountId: string,
  folder: FolderKey,
  limit = 100,
  allowedMailboxIds: MailboxScope = null,
  tag: string | null = null,
  offset = 0,
): MailListItem[] {
  const safeLimit = Math.max(0, Math.trunc(limit));
  const safeOffset = Math.max(0, Math.trunc(offset));
  const scope = mailboxScope('m.mailbox_id', allowedMailboxIds);
  const tagFilter = tagScope(tag);
  if (folder === 'starred') {
    const rows = db
      .prepare(
        `${SELECT_LIST}
          WHERE m.account_id = ? AND m.flagged = 1${scope.sql}${tagFilter.sql}
          ORDER BY m.received_at DESC, m.id DESC LIMIT ? OFFSET ?`,
      )
      .all(accountId, ...scope.params, ...tagFilter.params, safeLimit, safeOffset) as unknown as MessageRow[];
    return attachTags(accountId, rows.map(toItem));
  }
  const roles = rolesForFolder(folder);
  const placeholders = roles.map(() => '?').join(',');
  const rows = db
    .prepare(
      `${SELECT_LIST}
        WHERE m.account_id = ? AND mb.role IN (${placeholders})${scope.sql}${tagFilter.sql}
        ORDER BY m.received_at DESC, m.id DESC LIMIT ? OFFSET ?`,
    )
    .all(accountId, ...roles, ...scope.params, ...tagFilter.params, safeLimit, safeOffset) as unknown as MessageRow[];
  return attachTags(accountId, rows.map(toItem));
}

/**
 * Total messages matching one folder view (same WHERE scope as `listByFolder`,
 * so `hasMore = offset + items.length < total` is exact for folder-only grantees
 * and tag filters too). Used for the list's `{total, limit, offset, hasMore}`
 * pagination fields; one COUNT query, no rows loaded.
 */
export function countByFolder(
  accountId: string,
  folder: FolderKey,
  allowedMailboxIds: MailboxScope = null,
  tag: string | null = null,
): number {
  const scope = mailboxScope('m.mailbox_id', allowedMailboxIds);
  const tagFilter = tagScope(tag);
  if (folder === 'starred') {
    const row = db
      .prepare(
        `SELECT COUNT(*) AS count FROM messages m
          WHERE m.account_id = ? AND m.flagged = 1${scope.sql}${tagFilter.sql}`,
      )
      .get(accountId, ...scope.params, ...tagFilter.params) as unknown as {count: number} | undefined;
    return Number(row?.count ?? 0);
  }
  const roles = rolesForFolder(folder);
  const placeholders = roles.map(() => '?').join(',');
  const row = db
    .prepare(
      `SELECT COUNT(*) AS count FROM messages m
         JOIN mailboxes mb ON mb.id = m.mailbox_id
        WHERE m.account_id = ? AND mb.role IN (${placeholders})${scope.sql}${tagFilter.sql}`,
    )
    .get(accountId, ...roles, ...scope.params, ...tagFilter.params) as unknown as
    | {count: number}
    | undefined;
  return Number(row?.count ?? 0);
}

/** Kept for the original `/api/mail/list` contract used by older clients. */
export function listInbox(accountId: string, limit = 100): MailListItem[] {
  return listByFolder(accountId, 'inbox', limit);
}

/**
 * Per-folder totals + unread counts, plus the cross-folder starred count.
 * `allowedMailboxIds` hides folders a folder-only grantee cannot read.
 */
export function countsByFolder(accountId: string, allowedMailboxIds: MailboxScope = null): FolderCounts {
  const rows = db
    .prepare(
      `SELECT mb.id AS id,
              mb.role AS role,
              COUNT(m.id) AS count,
              COALESCE(SUM(CASE WHEN m.seen = 0 THEN 1 ELSE 0 END), 0) AS unread
         FROM mailboxes mb
         LEFT JOIN messages m ON m.mailbox_id = mb.id
        WHERE mb.account_id = ?
        GROUP BY mb.id`,
    )
    .all(accountId) as unknown as Array<{id: string; role: string; count: number; unread: number}>;

  const allowed = allowedMailboxIds === null ? null : new Set(allowedMailboxIds);
  const byRole = new Map<string, {id: string; count: number; unread: number}>();
  for (const row of rows) {
    byRole.set(row.role, {id: row.id, count: Number(row.count), unread: Number(row.unread)});
  }
  const findRow = (roles: readonly string[]) => {
    for (const role of roles) {
      const found = byRole.get(role);
      if (found) return found;
    }
    return null;
  };

  const items: FolderCount[] = (Object.keys(FOLDER_ROLES) as RealFolderKey[]).map(key => {
    const role = FOLDER_ROLES[key];
    const found = findRow(rolesForFolder(key));
    // With a folder scope, only real granted folders are advertised; an
    // account-wide grante keeps the original "every canonical folder" view.
    if (allowed !== null && (!found || !allowed.has(found.id))) return null;
    return {
      key,
      role,
      name: FOLDER_NAMES[key],
      count: found?.count ?? 0,
      unread: found?.unread ?? 0,
    };
  }).filter((item): item is FolderCount => item !== null);

  const scope = mailboxScope('mailbox_id', allowedMailboxIds);
  const starredRow = db
    .prepare(`SELECT COUNT(*) AS count FROM messages WHERE account_id = ? AND flagged = 1${scope.sql}`)
    .get(accountId, ...scope.params) as unknown as {count: number};

  return {items, starred: Number(starredRow?.count ?? 0)};
}

/**
 * One message with its plain-text and HTML bodies.
 *
 * Synchronous for the store's callers: `bodyHtml` comes from the stored column
 * (null for a legacy row that has not been extracted yet). The detail route
 * calls `bodyHtmlForMessage()` afterwards to parse+cache the raw MIME fallback
 * and returns the enriched payload.
 */
export function getMessage(accountId: string, id: string): MailDetail | null {
  const row = db
    .prepare(
      `SELECT m.id, m.thread_id, m.from_name, m.from_email, m.to_json, m.subject,
              m.preview, m.body_text, m.body_html, m.received_at, m.seen, m.flagged,
              mb.role AS mailbox_role,
              CASE WHEN m.raw LIKE '%content-disposition: attachment%'
                     OR m.raw LIKE '%content-disposition:attachment%'
                   THEN 1 ELSE 0 END AS has_attachments,
              CASE WHEN m.raw LIKE '%text/calendar%'
                     OR m.raw LIKE '%begin:vcalendar%'
                   THEN 1 ELSE 0 END AS has_calendar
         FROM messages m
         JOIN mailboxes mb ON mb.id = m.mailbox_id
        WHERE m.id = ? AND m.account_id = ?`,
    )
    .get(id, accountId) as unknown as MessageDetailRow | undefined;
  if (!row) return null;

  let to: string[] = [];
  try {
    const parsed: unknown = JSON.parse(row.to_json);
    if (Array.isArray(parsed)) to = parsed.filter((item): item is string => typeof item === 'string');
  } catch {
    to = [];
  }

  return {
    ...toItem(row),
    to,
    body: row.body_text ?? '',
    bodyHtml: bodyHtmlValue(row.body_html),
    tags: tagsForMessages(accountId, [row.id]).get(row.id) ?? [],
  };
}

/** Back-compat helper; prefer `setFlags`. */
export function markSeen(accountId: string, id: string, seen = true): void {
  db.prepare('UPDATE messages SET seen = ? WHERE id = ? AND account_id = ?').run(
    seen ? 1 : 0,
    id,
    accountId,
  );
}

/** Sets the seen flag only (mark read / mark unread). */
export function setSeen(accountId: string, id: string, seen = true): MailDetail | null {
  if (!getMessage(accountId, id)) return null;
  markSeen(accountId, id, seen);
  return getMessage(accountId, id);
}

/** Sets the starred flag only. */
export function setFlagged(accountId: string, id: string, flagged: boolean): MailDetail | null {
  if (!getMessage(accountId, id)) return null;
  db.prepare('UPDATE messages SET flagged = ? WHERE id = ? AND account_id = ?').run(
    flagged ? 1 : 0,
    id,
    accountId,
  );
  return getMessage(accountId, id);
}

/** Updates the read/starred flags; returns the fresh detail or null if unknown. */
export function setFlags(
  accountId: string,
  id: string,
  flags: {seen?: boolean; flagged?: boolean},
): MailDetail | null {
  if (typeof flags.seen === 'boolean') {
    const updated = setSeen(accountId, id, flags.seen);
    if (!updated) return null;
    if (typeof flags.flagged !== 'boolean') return updated;
  }
  if (typeof flags.flagged === 'boolean') return setFlagged(accountId, id, flags.flagged);
  return getMessage(accountId, id);
}

/**
 * Moves a message to another folder, creating that folder if it does not exist.
 * The target mailbox gets a fresh, monotonic UID: UIDs are per mailbox and must
 * never be reused (the IMAP server relies on that).
 */
export function moveToFolder(accountId: string, id: string, folder: FolderKey): MailDetail | null {
  if (folder === 'starred') return null;
  const existing = getMessage(accountId, id);
  if (!existing) return null;

  const role = FOLDER_ROLES[folder];
  const targetId = ensureMailbox(accountId, FOLDER_NAMES[folder], role);
  const current = db
    .prepare('SELECT mailbox_id FROM messages WHERE id = ? AND account_id = ?')
    .get(id, accountId) as unknown as {mailbox_id: string} | undefined;
  if (!current) return null;

  if (current.mailbox_id !== targetId) {
    const uid = nextUid(targetId);
    db.prepare('UPDATE messages SET mailbox_id = ?, uid = ? WHERE id = ? AND account_id = ?').run(
      targetId,
      uid,
      id,
      accountId,
    );
  }
  return getMessage(accountId, id);
}

/** Deletes to Trash (never drops the row). Idempotent when already in Trash. */
export function deleteToTrash(accountId: string, id: string): MailDetail | null {
  return moveToFolder(accountId, id, 'trash');
}

/** Escapes the LIKE wildcards so a query like "50%" is matched literally. */
function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, match => `\\${match}`);
}

/**
 * Full-text-ish search over sender, subject and body using LIKE. Scoped to the
 * account; results carry their folder so the UI can show where each hit lives.
 * `allowedMailboxIds` keeps folder-only grantees inside their granted folders.
 */
export function searchMessages(
  accountId: string,
  query: string,
  limit = 100,
  allowedMailboxIds: MailboxScope = null,
): MailListItem[] {
  const term = `%${escapeLike(query.trim())}%`;
  if (term === '%%') return [];
  const scope = mailboxScope('m.mailbox_id', allowedMailboxIds);
  const rows = db
    .prepare(
      `${SELECT_LIST}
        WHERE m.account_id = ?
          AND (
            COALESCE(m.from_name, '') LIKE ? ESCAPE '\\'
            OR COALESCE(m.from_email, '') LIKE ? ESCAPE '\\'
            OR COALESCE(m.subject, '') LIKE ? ESCAPE '\\'
            OR COALESCE(m.preview, '') LIKE ? ESCAPE '\\'
            OR COALESCE(m.body_text, '') LIKE ? ESCAPE '\\'
          )${scope.sql}
        ORDER BY m.received_at DESC, m.id DESC LIMIT ?`,
    )
    .all(
      accountId,
      term,
      term,
      term,
      term,
      term,
      ...scope.params,
      limit,
    ) as unknown as MessageRow[];
  return attachTags(accountId, rows.map(toItem));
}

// ---------------------------------------------------------------------------
// Admin: mailboxes (addresses) of the installation
//
// The `mailboxes` table holds folders (Inbox, Sent, ...) of an account. An admin
// "mailbox" is an address of the installation, which is an `accounts` row: the
// seeded account plus any address created here. A message is tied to its
// account (`messages.account_id`), so disabling an address never touches mail.
// ---------------------------------------------------------------------------

export type MailboxRoleType = 'personal' | 'shared';

const MAILBOX_ROLE_TYPES: readonly MailboxRoleType[] = ['personal', 'shared'];

export function isMailboxRoleType(value: unknown): value is MailboxRoleType {
  return typeof value === 'string' && (MAILBOX_ROLE_TYPES as readonly string[]).includes(value);
}

export interface AdminMailbox {
  id: string;
  address: string;
  localPart: string;
  name: string;
  roleType: MailboxRoleType;
  /** App role of the account behind the address (owner/admin/member/viewer). */
  role: string;
  disabled: boolean;
  createdAt: number;
  counts: {messages: number; unread: number};
}

interface AccountMailboxRow {
  id: string;
  email: string;
  name: string | null;
  created_at: number;
  role: string | null;
  disabled: number | null;
  mailbox_type: string | null;
}

/**
 * Columns owned by this module. The auth module adds `role`/`disabled` when it
 * loads; the guards cover a process that imports this module without auth (tests,
 * scripts) so the admin queries can never reference a missing column.
 */
let adminSchemaReady = false;

function ensureAdminSchema(): void {
  if (adminSchemaReady) return;
  const columns = new Set(
    (db.prepare('PRAGMA table_info(accounts)').all() as unknown as Array<{name: string}>).map(
      row => row.name,
    ),
  );
  if (!columns.has('role')) {
    db.exec("ALTER TABLE accounts ADD COLUMN role TEXT DEFAULT 'member'");
    columns.add('role');
  }
  if (!columns.has('disabled')) {
    db.exec('ALTER TABLE accounts ADD COLUMN disabled INTEGER DEFAULT 0');
    columns.add('disabled');
  }
  if (!columns.has('mailbox_type')) {
    db.exec("ALTER TABLE accounts ADD COLUMN mailbox_type TEXT DEFAULT 'personal'");
    columns.add('mailbox_type');
  }
  adminSchemaReady = true;
}

function addressLocalPart(address: string): string {
  const at = address.lastIndexOf('@');
  return at > 0 ? address.slice(0, at) : address;
}

function toAdminMailbox(row: AccountMailboxRow, counts: Map<string, {messages: number; unread: number}>): AdminMailbox {
  const found = counts.get(row.id);
  return {
    id: row.id,
    address: row.email,
    localPart: addressLocalPart(row.email),
    name: row.name ?? addressLocalPart(row.email),
    roleType: row.mailbox_type === 'shared' ? 'shared' : 'personal',
    role: row.role ?? 'member',
    disabled: row.disabled === 1,
    createdAt: row.created_at,
    counts: {messages: found?.messages ?? 0, unread: found?.unread ?? 0},
  };
}

function readAdminMailbox(id: string): AdminMailbox | null {
  ensureAdminSchema();
  const row = db
    .prepare(
      `SELECT id, email, name, created_at, role, disabled, mailbox_type
         FROM accounts WHERE id = ?`,
    )
    .get(id) as unknown as AccountMailboxRow | undefined;
  if (!row) return null;
  const counts = db
    .prepare(
      `SELECT COUNT(*) AS messages,
              COALESCE(SUM(CASE WHEN seen = 0 THEN 1 ELSE 0 END), 0) AS unread
         FROM messages WHERE account_id = ?`,
    )
    .get(id) as unknown as {messages: number; unread: number};
  return toAdminMailbox(row, new Map([[id, {messages: Number(counts.messages), unread: Number(counts.unread)}]]));
}

/** Real rows from the store, newest last, with message + unread counts. */
export function listAdminMailboxes(): AdminMailbox[] {
  ensureAdminSchema();
  const rows = db
    .prepare(
      `SELECT id, email, name, created_at, role, disabled, mailbox_type
         FROM accounts ORDER BY created_at ASC`,
    )
    .all() as unknown as AccountMailboxRow[];

  const countRows = db
    .prepare(
      `SELECT account_id,
              COUNT(*) AS messages,
              COALESCE(SUM(CASE WHEN seen = 0 THEN 1 ELSE 0 END), 0) AS unread
         FROM messages GROUP BY account_id`,
    )
    .all() as unknown as Array<{account_id: string; messages: number; unread: number}>;

  const counts = new Map<string, {messages: number; unread: number}>();
  for (const row of countRows) {
    counts.set(row.account_id, {messages: Number(row.messages), unread: Number(row.unread)});
  }
  return rows.map(row => toAdminMailbox(row, counts));
}

export type CreateMailboxResult =
  | {ok: true; mailbox: AdminMailbox}
  | {ok: false; status: 400 | 409; error: string; message: string};

const LOCAL_PART = /^[a-z0-9](?:[a-z0-9._-]{0,62}[a-z0-9])?$/;

/** Domain new addresses are created under: the seeded account's domain. */
function mailboxDomain(): string {
  const at = defaultAccount.email.lastIndexOf('@');
  const domain = at > 0 ? defaultAccount.email.slice(at + 1).trim().toLowerCase() : '';
  return domain.length > 0 ? domain : 'localhost';
}

/**
 * Creates a mailbox address. It also gets an Inbox folder so it behaves like a
 * real mailbox in the store (IMAP LIST, folder counts). The address lives on the
 * primary domain unless an explicit `domain` is given; that domain must already
 * exist in Admin → Domains (so inbound routing and DNS records exist for it).
 */
export function createAdminMailbox(input: {
  localPart: unknown;
  name?: unknown;
  roleType?: unknown;
  domain?: unknown;
}): CreateMailboxResult {
  ensureAdminSchema();
  if (typeof input.localPart !== 'string') {
    return {ok: false, status: 400, error: 'invalid_local_part', message: 'localPart is required.'};
  }
  const localPart = input.localPart.trim().toLowerCase();
  if (!LOCAL_PART.test(localPart)) {
    return {
      ok: false,
      status: 400,
      error: 'invalid_local_part',
      message: 'localPart must be 1-64 characters: a-z, 0-9, dot, dash or underscore (no leading/trailing punctuation).',
    };
  }
  if (input.roleType !== undefined && !isMailboxRoleType(input.roleType)) {
    return {
      ok: false,
      status: 400,
      error: 'invalid_role_type',
      message: 'roleType must be personal or shared.',
    };
  }
  const roleType: MailboxRoleType = input.roleType === 'shared' ? 'shared' : 'personal';
  const primaryDomain = mailboxDomain();
  let domain = primaryDomain;
  if (input.domain !== undefined && input.domain !== null && input.domain !== '') {
    if (typeof input.domain !== 'string') {
      return {ok: false, status: 400, error: 'invalid_domain', message: 'domain must be a hostname like example.com.'};
    }
    const wanted = input.domain.trim().toLowerCase().replace(/\.$/, '');
    const validHostname = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/.test(wanted);
    if (!validHostname) {
      return {ok: false, status: 400, error: 'invalid_domain', message: 'domain must be a hostname like example.com.'};
    }
    if (wanted !== primaryDomain && !findDomainByHostname(wanted)) {
      return {
        ok: false,
        status: 400,
        error: 'unknown_domain',
        message: `${wanted} is not a domain of this installation. Add it under Admin → Domains first.`,
      };
    }
    domain = wanted;
  }
  const address = `${localPart}@${domain}`;

  const duplicate = db
    .prepare('SELECT id FROM accounts WHERE lower(email) = lower(?)')
    .get(address) as unknown as {id: string} | undefined;
  if (duplicate) {
    return {ok: false, status: 409, error: 'already_exists', message: `${address} already exists.`};
  }

  const name =
    typeof input.name === 'string' && input.name.trim().length > 0
      ? input.name.trim().slice(0, 120)
      : localPart.charAt(0).toUpperCase() + localPart.slice(1);

  const id = randomUUID();
  db.prepare(
    `INSERT INTO accounts (id, email, name, created_at, role, disabled, mailbox_type)
     VALUES (?, ?, ?, ?, 'member', 0, ?)`,
  ).run(id, address, name, Date.now(), roleType);

  // A real mailbox needs at least an Inbox folder; other folders appear on use.
  ensureMailbox(id, 'Inbox', 'inbox');

  const created = readAdminMailbox(id);
  if (!created) {
    return {ok: false, status: 400, error: 'create_failed', message: 'Mailbox could not be read back.'};
  }
  return {ok: true, mailbox: created};
}

/** Enables/disables a mailbox address. Messages and folders are left alone. */
export function setAdminMailboxDisabled(id: string, disabled: boolean): AdminMailbox | null {
  ensureAdminSchema();
  const existing = readAdminMailbox(id);
  if (!existing) return null;
  db.prepare('UPDATE accounts SET disabled = ? WHERE id = ?').run(disabled ? 1 : 0, id);
  return readAdminMailbox(id);
}

/**
 * Soft delete: disables the address and keeps every message. The store has no
 * hard-delete path for messages, deliberately.
 */
export function deleteAdminMailbox(id: string): AdminMailbox | null {
  return setAdminMailboxDisabled(id, true);
}

// ---------------------------------------------------------------------------
// Accounts: login targets and the mail-account switcher
//
// An `accounts` row is both an app account (role, password) and a mailbox
// address. Mail routes resolve the acting account from the session + the
// account-switch cookie; these helpers are the single read path for that.
// ---------------------------------------------------------------------------

/** One account as mail routing/UI needs it (no password, no hash). */
export interface MailAccountRef {
  id: string;
  email: string;
  name: string | null;
  /** App role: owner/admin/member/viewer. */
  role: string;
  roleType: MailboxRoleType;
  disabled: boolean;
}

/** Account + rollup counts, shown in the topbar switcher / admin. */
export interface MailAccountSummary extends MailAccountRef {
  createdAt: number;
  counts: {messages: number; unread: number};
}

interface MailAccountRow {
  id: string;
  email: string;
  name: string | null;
  role: string | null;
  disabled: number | null;
  mailbox_type: string | null;
}

function toMailAccountRef(row: MailAccountRow): MailAccountRef {
  return {
    id: row.id,
    email: row.email,
    name: row.name,
    role: row.role ?? 'member',
    roleType: row.mailbox_type === 'shared' ? 'shared' : 'personal',
    disabled: row.disabled === 1,
  };
}

/** One account by id, or null when it does not exist. */
export function findMailAccount(id: string): MailAccountRef | null {
  ensureAdminSchema();
  const row = db
    .prepare(
      `SELECT id, email, name, role, disabled, mailbox_type
         FROM accounts WHERE id = ?`,
    )
    .get(id) as unknown as MailAccountRow | undefined;
  return row ? toMailAccountRef(row) : null;
}

/** Every account of the installation with message counts, oldest first. */
export function listMailAccountSummaries(): MailAccountSummary[] {
  return listAdminMailboxes().map(mailbox => ({
    id: mailbox.id,
    email: mailbox.address,
    name: mailbox.name,
    role: mailbox.role,
    roleType: mailbox.roleType,
    disabled: mailbox.disabled,
    createdAt: mailbox.createdAt,
    counts: mailbox.counts,
  }));
}

// ---------------------------------------------------------------------------
// Mailbox sharing (ACL)
//
// Sharing a mailbox means granting another app account a permission on it:
//
//   read        -> browse/read mail only
//   read_write  -> read + compose/send + flags/move/delete
//   manage      -> everything a read_write grantee can do, plus managing this
//                  mailbox's access list
//
// Owner/admin sessions keep implicit full access and do not need rows here. The
// acting-account resolution in `mail/routes.ts` is the single enforcement point;
// the store helpers below only persist/read the grants. Rows are created lazily
// because a mail-only process (tests, scripts) may never call them.
// ---------------------------------------------------------------------------

/** Grant permissions, weakest to strongest. */
export const MAILBOX_PERMISSIONS = ['read', 'read_write', 'manage'] as const;

export type MailboxPermission = (typeof MAILBOX_PERMISSIONS)[number];

const PERMISSION_RANK: Record<MailboxPermission, number> = {
  read: 1,
  read_write: 2,
  manage: 3,
};

export function isMailboxPermission(value: unknown): value is MailboxPermission {
  return typeof value === 'string' && (MAILBOX_PERMISSIONS as readonly string[]).includes(value);
}

/** Least privilege for an unknown/corrupt stored value. */
function normalizeMailboxPermission(value: unknown): MailboxPermission {
  return isMailboxPermission(value) ? value : 'read';
}

/** True when `permission` covers at least everything `required` covers. */
export function permissionAllows(permission: MailboxPermission, required: MailboxPermission): boolean {
  return PERMISSION_RANK[permission] >= PERMISSION_RANK[required];
}

/** One grant, joined with the user account it belongs to and its folder. */
export interface MailboxAccessGrant {
  id: string;
  accountId: string;
  userId: string;
  /** Folder the grant covers; null means the whole account. */
  mailboxId: string | null;
  /** Canonical folder key (`inbox`, `sent`, ...), raw role for custom folders; null = account-wide. */
  folder: string | null;
  /** Display name of the folder; null for account-wide grants. */
  folderName: string | null;
  /** Email/name/role of the granted account, from `accounts`. */
  email: string;
  name: string | null;
  role: string;
  permission: MailboxPermission;
  createdAt: number;
}

interface MailboxAccessRow {
  id: string;
  account_id: string;
  user_id: string;
  mailbox_id: string | null;
  permission: string | null;
  created_at: number;
  email: string | null;
  name: string | null;
  role: string | null;
  mailbox_role: string | null;
  mailbox_name: string | null;
}

let accessSchemaReady = false;

const CREATE_ACCESS_TABLE = `
  CREATE TABLE IF NOT EXISTS mailbox_access (
    id TEXT PRIMARY KEY,
    account_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    -- NULL = the whole account; otherwise one folder row of "mailboxes".
    mailbox_id TEXT,
    permission TEXT NOT NULL DEFAULT 'read',
    created_at INTEGER NOT NULL
  );
`;

/**
 * Rebuilds the account-wide version of the table. SQLite cannot drop the old
 * table-level UNIQUE(account_id, user_id) constraint in place, and the folder
 * grants need it gone so one user can hold several folder rows.
 */
function migrateAccessTable(): void {
  db.exec('DROP TABLE IF EXISTS mailbox_access_legacy');
  db.exec('ALTER TABLE mailbox_access RENAME TO mailbox_access_legacy');
  db.exec(CREATE_ACCESS_TABLE);
  db.exec(`
    INSERT INTO mailbox_access (id, account_id, user_id, mailbox_id, permission, created_at)
    SELECT id, account_id, user_id, NULL, permission, created_at FROM mailbox_access_legacy;
  `);
  db.exec('DROP TABLE mailbox_access_legacy');
}

/**
 * Creates/migrates the sharing table. Idempotent; runs lazily on first use so a
 * process that never touches sharing pays nothing. Rows written by the
 * account-wide version are kept as `mailbox_id = NULL` (whole-account) grants.
 */
function ensureAccessSchema(): void {
  if (accessSchemaReady) return;
  const exists =
    db
      .prepare("SELECT 1 AS hit FROM sqlite_master WHERE type = 'table' AND name = 'mailbox_access'")
      .get() !== undefined;
  if (!exists) {
    db.exec(CREATE_ACCESS_TABLE);
  } else {
    const columns = new Set(
      (db.prepare('PRAGMA table_info(mailbox_access)').all() as unknown as Array<{name: string}>).map(
        row => row.name,
      ),
    );
    if (!columns.has('mailbox_id')) {
      db.exec('BEGIN IMMEDIATE');
      try {
        migrateAccessTable();
        db.exec('COMMIT');
      } catch (error) {
        try {
          db.exec('ROLLBACK');
        } catch {
          // No transaction to roll back.
        }
        throw error;
      }
    }
  }
  db.exec(`
    -- NULL-safe uniqueness: one account-wide grant plus one grant per folder.
    CREATE UNIQUE INDEX IF NOT EXISTS mailbox_access_account_wide
      ON mailbox_access(account_id, user_id) WHERE mailbox_id IS NULL;
    CREATE UNIQUE INDEX IF NOT EXISTS mailbox_access_folder
      ON mailbox_access(account_id, user_id, mailbox_id) WHERE mailbox_id IS NOT NULL;
    CREATE INDEX IF NOT EXISTS mailbox_access_user ON mailbox_access(user_id);
    CREATE INDEX IF NOT EXISTS mailbox_access_mailbox ON mailbox_access(mailbox_id);
  `);
  accessSchemaReady = true;
}

function toAccessGrant(row: MailboxAccessRow): MailboxAccessGrant {
  const folder = row.mailbox_id ? folderDisplayKey(row.mailbox_role) : null;
  return {
    id: row.id,
    accountId: row.account_id,
    userId: row.user_id,
    mailboxId: row.mailbox_id ?? null,
    folder,
    folderName: row.mailbox_id ? (row.mailbox_name ?? folder) : null,
    email: row.email ?? '',
    name: row.name,
    role: row.role ?? 'member',
    permission: normalizeMailboxPermission(row.permission),
    createdAt: Number(row.created_at),
  };
}

const SELECT_ACCESS = `
  SELECT ma.id, ma.account_id, ma.user_id, ma.mailbox_id, ma.permission, ma.created_at,
         a.email, a.name, a.role, mb.role AS mailbox_role, mb.name AS mailbox_name
    FROM mailbox_access ma
    LEFT JOIN accounts a ON a.id = ma.user_id
    LEFT JOIN mailboxes mb ON mb.id = ma.mailbox_id
`;

/** Every grant on one mailbox, oldest first (folder grants and account-wide rows). */
export function listMailboxAccess(accountId: string): MailboxAccessGrant[] {
  ensureAccessSchema();
  const rows = db
    .prepare(`${SELECT_ACCESS} WHERE ma.account_id = ? ORDER BY ma.created_at ASC`)
    .all(accountId) as unknown as MailboxAccessRow[];
  return rows.map(toAccessGrant);
}

/** A grant held by one user account. */
export interface UserMailboxGrant {
  accountId: string;
  /** null = the whole account. */
  mailboxId: string | null;
  permission: MailboxPermission;
}

/** Grants held by one user account (the member's shared mailboxes and folders). */
export function mailboxAccessForUser(userId: string): UserMailboxGrant[] {
  ensureAccessSchema();
  const rows = db
    .prepare('SELECT account_id, mailbox_id, permission FROM mailbox_access WHERE user_id = ?')
    .all(userId) as unknown as Array<{
    account_id: string;
    mailbox_id: string | null;
    permission: string | null;
  }>;
  return rows.map(row => ({
    accountId: row.account_id,
    mailboxId: row.mailbox_id ?? null,
    permission: normalizeMailboxPermission(row.permission),
  }));
}

/** One grant by its row id, scoped to the account; null when unknown. */
export function findMailboxAccessGrant(accountId: string, grantId: string): MailboxAccessGrant | null {
  ensureAccessSchema();
  const row = db
    .prepare(`${SELECT_ACCESS} WHERE ma.id = ? AND ma.account_id = ?`)
    .get(grantId, accountId) as unknown as MailboxAccessRow | undefined;
  return row ? toAccessGrant(row) : null;
}

export type SetMailboxAccessResult =
  | {ok: true; grant: MailboxAccessGrant; created: boolean}
  | {ok: false; error: 'account_not_found' | 'user_not_found' | 'folder_not_found'};

/**
 * Grants or updates one user's permission on one folder (or the whole account
 * when `mailboxId` is null/omitted). Idempotent per (account, user, folder):
 * an existing row has its permission replaced instead of duplicated. Validates
 * that both accounts and the folder exist; permission validation is the
 * caller's job (see `isMailboxPermission`) so the route can return a precise 400.
 */
export function setMailboxAccess(input: {
  accountId: string;
  userId: string;
  permission: MailboxPermission;
  mailboxId?: string | null;
}): SetMailboxAccessResult {
  ensureAccessSchema();
  if (!findMailAccount(input.accountId)) return {ok: false, error: 'account_not_found'};
  if (!findMailAccount(input.userId)) return {ok: false, error: 'user_not_found'};

  const mailboxId = input.mailboxId ?? null;
  if (mailboxId !== null && !findMailbox(input.accountId, mailboxId)) {
    return {ok: false, error: 'folder_not_found'};
  }

  const existing =
    mailboxId === null
      ? (db
          .prepare(
            'SELECT id FROM mailbox_access WHERE account_id = ? AND user_id = ? AND mailbox_id IS NULL',
          )
          .get(input.accountId, input.userId) as unknown as {id: string} | undefined)
      : (db
          .prepare(
            'SELECT id FROM mailbox_access WHERE account_id = ? AND user_id = ? AND mailbox_id = ?',
          )
          .get(input.accountId, input.userId, mailboxId) as unknown as {id: string} | undefined);

  const created = existing === undefined;
  const id = existing?.id ?? randomUUID();
  if (created) {
    db.prepare(
      `INSERT INTO mailbox_access (id, account_id, user_id, mailbox_id, permission, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run(id, input.accountId, input.userId, mailboxId, input.permission, Date.now());
  } else {
    db.prepare('UPDATE mailbox_access SET permission = ? WHERE id = ?').run(input.permission, id);
  }

  const row = db.prepare(`${SELECT_ACCESS} WHERE ma.id = ?`).get(id) as unknown as
    | MailboxAccessRow
    | undefined;
  if (!row) return {ok: false, error: 'user_not_found'};
  return {ok: true, grant: toAccessGrant(row), created};
}

/**
 * Revokes grants for one user. `mailboxId` undefined removes every grant of that
 * user on the account (back-compat); null removes only the account-wide grant;
 * a string removes only that folder grant. Returns how many rows were removed.
 */
export function removeMailboxAccess(accountId: string, userId: string, mailboxId?: string | null): number {
  ensureAccessSchema();
  const result =
    mailboxId === undefined
      ? db.prepare('DELETE FROM mailbox_access WHERE account_id = ? AND user_id = ?').run(accountId, userId)
      : mailboxId === null
        ? db
            .prepare(
              'DELETE FROM mailbox_access WHERE account_id = ? AND user_id = ? AND mailbox_id IS NULL',
            )
            .run(accountId, userId)
        : db
            .prepare(
              'DELETE FROM mailbox_access WHERE account_id = ? AND user_id = ? AND mailbox_id = ?',
            )
            .run(accountId, userId, mailboxId);
  return Number(result.changes);
}

/** Revokes one grant by its row id, scoped to the account. */
export function removeMailboxAccessById(accountId: string, grantId: string): boolean {
  ensureAccessSchema();
  const result = db
    .prepare('DELETE FROM mailbox_access WHERE id = ? AND account_id = ?')
    .run(grantId, accountId);
  return Number(result.changes) > 0;
}

export type ResolveAccessFolderResult =
  | {ok: true; mailboxId: string | null; folder: MailboxFolderRef | null}
  | {ok: false; error: 'invalid_folder' | 'folder_not_found'; message: string};

/** Values of the `folder` field that mean "the whole account". */
const ACCOUNT_WIDE_FOLDERS = new Set(['', 'all', 'account', 'whole', '*', 'all folders']);

function invalidFolder(message: string): ResolveAccessFolderResult {
  return {ok: false, error: 'invalid_folder', message};
}

/**
 * Resolves the optional folder of a grant request.
 *
 * - no folder / `all` / `account` -> whole-account grant (`mailboxId: null`)
 * - `mailboxId` -> that folder row (must belong to the account)
 * - canonical key (`inbox`, `sent`, `drafts`, ...) -> the account's folder; the
 *   row is created when the folder has never been used, so the grant is valid
 *   even before any message arrives
 * - any other string -> an existing custom folder role
 */
export function resolveAccessFolder(
  accountId: string,
  input: {folder?: unknown; mailboxId?: unknown},
): ResolveAccessFolderResult {
  const requestedMailboxId = input.mailboxId;
  if (requestedMailboxId !== undefined && requestedMailboxId !== null && requestedMailboxId !== '') {
    if (typeof requestedMailboxId !== 'string') {
      return invalidFolder('mailboxId must be a folder id.');
    }
    const found = findMailbox(accountId, requestedMailboxId.trim());
    if (!found) {
      return {ok: false, error: 'folder_not_found', message: 'That folder does not exist in this mailbox.'};
    }
    if (input.folder !== undefined && input.folder !== null) {
      const byFolder = resolveAccessFolder(accountId, {folder: input.folder});
      if (!byFolder.ok) return byFolder;
      if (byFolder.mailboxId !== found.id) {
        return invalidFolder('folder and mailboxId point at different folders.');
      }
    }
    return {ok: true, mailboxId: found.id, folder: found};
  }

  const requestedFolder = input.folder;
  if (requestedFolder === undefined || requestedFolder === null) {
    return {ok: true, mailboxId: null, folder: null};
  }
  if (typeof requestedFolder !== 'string') {
    return invalidFolder('folder must be a folder key, a folder id, or "all".');
  }
  const raw = requestedFolder.trim().toLowerCase();
  if (ACCOUNT_WIDE_FOLDERS.has(raw)) return {ok: true, mailboxId: null, folder: null};

  const canonical = normalizeFolder(raw);
  if (canonical !== null && canonical !== 'starred') {
    const roles = rolesForFolder(canonical);
    const placeholders = roles.map(() => '?').join(',');
    const row = db
      .prepare(
        `SELECT id, role, name FROM mailboxes
          WHERE account_id = ? AND role IN (${placeholders}) ORDER BY role LIMIT 1`,
      )
      .get(accountId, ...roles) as unknown as
      | {id: string; role: string | null; name: string}
      | undefined;
    if (row) return {ok: true, mailboxId: row.id, folder: toFolderRef(row)};

    const id = randomUUID();
    const role = FOLDER_ROLES[canonical];
    const name = FOLDER_NAMES[canonical];
    db.prepare('INSERT INTO mailboxes (id, account_id, name, role) VALUES (?, ?, ?, ?)').run(
      id,
      accountId,
      name,
      role,
    );
    return {ok: true, mailboxId: id, folder: {id, role, name, key: canonical}};
  }

  const customId = mailboxIdForRole(accountId, raw);
  const found = customId ? findMailbox(accountId, customId) : null;
  if (!found) return invalidFolder(`Unknown folder "${requestedFolder.trim()}".`);
  return {ok: true, mailboxId: found.id, folder: found};
}

/**
 * Permanently deletes every message in an account's Trash folder. This is the
 * only hard delete in the store and it is reachable only through the explicit
 * owner/admin "empty trash" route. Returns how many messages were dropped.
 *
 * IMAP side tables (deleted/draft/answered flags and CONDSTORE mod-seqs) are
 * cleaned up best-effort: they are created by the IMAP layer, which a mail-only
 * process (tests, scripts) may never have loaded.
 */
export function emptyTrash(accountId: string): number {
  const rows = db
    .prepare(
      `SELECT m.id AS id
         FROM messages m
         JOIN mailboxes mb ON mb.id = m.mailbox_id
        WHERE m.account_id = ? AND mb.role = 'trash'`,
    )
    .all(accountId) as unknown as Array<{id: string}>;
  if (rows.length === 0) return 0;

  const dropMessage = db.prepare('DELETE FROM messages WHERE id = ? AND account_id = ?');
  let dropFlags: ReturnType<typeof db.prepare> | null = null;
  let dropModseq: ReturnType<typeof db.prepare> | null = null;
  try {
    dropFlags = db.prepare('DELETE FROM imap_message_flags WHERE message_id = ?');
  } catch {
    dropFlags = null;
  }
  try {
    dropModseq = db.prepare('DELETE FROM imap_message_modseq WHERE message_id = ?');
  } catch {
    dropModseq = null;
  }
  // Tags belong to the stored copy: a hard-deleted message must not leave
  // category rows behind (listTags joins messages, but the rows would be dead).
  const dropTags = db.prepare('DELETE FROM message_tags WHERE message_id = ?');

  for (const row of rows) {
    try {
      dropFlags?.run(row.id);
    } catch {
      // Table absent: nothing to clean.
    }
    try {
      dropModseq?.run(row.id);
    } catch {
      // Table absent: nothing to clean.
    }
    dropTags.run(row.id);
    dropMessage.run(row.id, accountId);
  }
  return rows.length;
}
