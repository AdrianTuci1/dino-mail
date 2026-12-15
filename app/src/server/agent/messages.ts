/**
 * Mail reads for the agent API.
 *
 * These are read-only queries over the same SQLite store the web app uses
 * (mail/api.ts). They are duplicated (not re-implemented differently) only where
 * the agent contract needs something the UI helpers do not expose: stable
 * `from`/`to` objects, `offset` + `total` pagination and the reply headers.
 * Every query is scoped to one account, which is always the token owner, so the
 * shared-mailbox permission matrix of the web app does not apply here.
 */

import PostalMime, {type Attachment as MimeAttachment} from 'postal-mime';
import {db} from '../mail/db.js';
import {
  countsByFolder,
  folderDisplayKey,
  FOLDER_ROLES,
  tagsForMessages,
  type FolderKey,
  type RealFolderKey,
} from '../mail/api.js';
import {MAX_PARSE_BYTES, sanitizeFilename} from '../mail/attachments.js';
import {bodyHtmlValue} from '../mail/html.js';

/** Default and maximum page size of GET /api/agent/messages. */
export const DEFAULT_MESSAGE_LIMIT = 25;
export const MAX_MESSAGE_LIMIT = 100;

/** Upper bound on the free-text query, so one request cannot stuff SQLite. */
export const MAX_QUERY_LENGTH = 500;

/** One list row of the agent API. */
export interface AgentMailItem {
  id: string;
  threadId: string;
  from: {name: string | null; email: string};
  to: string[];
  subject: string;
  preview: string;
  /** Epoch milliseconds (UTC). */
  receivedAt: number;
  unread: boolean;
  flagged: boolean;
  /** Canonical folder key of this copy (inbox | sent | drafts | archive | spam | trash). */
  folder: string;
  /** Plus-addressing categories of this copy (`you+news@host` -> `news`). */
  tags: string[];
}

/** One attachment descriptor of a message. */
export interface AgentAttachment {
  index: number;
  filename: string;
  mimeType: string;
  size: number;
}

/** Full message of GET /api/agent/messages/:id. */
export interface AgentMailMessage extends AgentMailItem {
  cc: string[];
  bodyText: string;
  bodyHtml: string | null;
  headers: {
    /** RFC 5322 Message-ID, including angle brackets. */
    messageId: string | null;
    /** Message-ID this message replies to, including angle brackets. */
    inReplyTo: string | null;
    /** Message-ID chain from the References header, in order. */
    references: string[];
  };
  attachments: AgentAttachment[];
}

/** A folder row of GET /api/agent/folders. */
export interface AgentFolder {
  key: string;
  name: string;
  count: number;
  unread: number;
}

/** Resolved query of GET /api/agent/messages. */
export interface AgentMessagePage {
  items: AgentMailItem[];
  total: number;
}

/** A thread of GET /api/agent/threads/:threadId. */
export interface AgentThread {
  threadId: string;
  count: number;
  messages: AgentMailItem[];
}

/** Raw columns a reply needs from the original message. */
export interface ReplySource {
  id: string;
  fromEmail: string;
  fromName: string | null;
  subject: string;
  messageId: string | null;
  inReplyTo: string | null;
  threadId: string | null;
  references: string[];
}

interface MessageRow {
  id: string;
  thread_id: string | null;
  from_name: string | null;
  from_email: string | null;
  to_json: string | null;
  subject: string | null;
  preview: string | null;
  body_text: string | null;
  body_html?: string | null;
  raw: string | null;
  message_id: string | null;
  in_reply_to: string | null;
  received_at: number;
  seen: number;
  flagged: number;
  mailbox_role: string | null;
}

const LIST_COLUMNS = `m.id, m.thread_id, m.from_name, m.from_email, m.to_json, m.subject,
  m.preview, m.body_text, m.raw, m.message_id, m.in_reply_to, m.received_at, m.seen,
  m.flagged, mb.role AS mailbox_role`;

/** Detail adds the stored HTML body so a populated row needs no raw-MIME parse. */
const DETAIL_COLUMNS = `${LIST_COLUMNS}, m.body_html`;

/** Roles that identify one API folder (`drafts` accepts the legacy role too). */
function rolesForFolder(folder: RealFolderKey): readonly string[] {
  if (folder === 'drafts') return ['draft', 'drafts'];
  return [FOLDER_ROLES[folder]];
}

/** Escapes the LIKE wildcards so a query like "50%" is matched literally. */
function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, match => `\\${match}`);
}

function parseAddressList(json: string | null): string[] {
  if (!json) return [];
  try {
    const parsed: unknown = JSON.parse(json);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item): item is string => typeof item === 'string' && item.length > 0);
  } catch {
    return [];
  }
}

function parseMessageIds(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw.match(/<[^>]+>/g) ?? [];
}

function fromOf(row: MessageRow): {name: string | null; email: string} {
  const name = row.from_name && row.from_name.trim().length > 0 ? row.from_name.trim() : null;
  return {name, email: row.from_email ?? ''};
}

function toItem(row: MessageRow): AgentMailItem {
  return {
    id: row.id,
    threadId: row.thread_id ?? row.id,
    from: fromOf(row),
    to: parseAddressList(row.to_json),
    subject: row.subject ?? '(no subject)',
    preview: row.preview ?? '',
    receivedAt: Number(row.received_at),
    unread: row.seen === 0,
    flagged: row.flagged === 1,
    folder: folderDisplayKey(row.mailbox_role) ?? 'inbox',
    tags: [],
  };
}

/** Fills `tags` for one page with a single query. */
function attachTags(accountId: string, items: AgentMailItem[]): AgentMailItem[] {
  if (items.length === 0) return items;
  const byMessage = tagsForMessages(
    accountId,
    items.map(item => item.id),
  );
  for (const item of items) item.tags = byMessage.get(item.id) ?? [];
  return items;
}

/**
 * Paginated folder listing. `folder=starred` is the cross-folder flagged view, so
 * items keep their real folder in `folder`; every other folder is matched by its
 * storage role. `total` is the number of messages matching the same filters,
 * before limit/offset.
 */
export function listMessages(
  accountId: string,
  input: {folder: FolderKey; q: string; tag: string | null; limit: number; offset: number},
): AgentMessagePage {
  const params: Array<string | number> = [accountId];
  let where = 'm.account_id = ?';

  if (input.folder === 'starred') {
    where += ' AND m.flagged = 1';
  } else {
    const roles = rolesForFolder(input.folder);
    where += ` AND mb.role IN (${roles.map(() => '?').join(',')})`;
    params.push(...roles);
  }

  if (input.tag) {
    where +=
      ' AND EXISTS (SELECT 1 FROM message_tags mt WHERE mt.message_id = m.id AND mt.tag = ?)';
    params.push(input.tag);
  }

  if (input.q.length > 0) {
    const term = `%${escapeLike(input.q)}%`;
    where += ` AND (
      COALESCE(m.from_name, '') LIKE ? ESCAPE '\\'
      OR COALESCE(m.from_email, '') LIKE ? ESCAPE '\\'
      OR COALESCE(m.subject, '') LIKE ? ESCAPE '\\'
      OR COALESCE(m.preview, '') LIKE ? ESCAPE '\\'
      OR COALESCE(m.body_text, '') LIKE ? ESCAPE '\\'
    )`;
    params.push(term, term, term, term, term);
  }

  const totalRow = db
    .prepare(
      `SELECT COUNT(*) AS total FROM messages m JOIN mailboxes mb ON mb.id = m.mailbox_id
        WHERE ${where}`,
    )
    .get(...params) as unknown as {total: number} | undefined;

  const rows = db
    .prepare(
      `SELECT ${LIST_COLUMNS}
         FROM messages m JOIN mailboxes mb ON mb.id = m.mailbox_id
        WHERE ${where}
        ORDER BY m.received_at DESC, m.uid DESC
        LIMIT ? OFFSET ?`,
    )
    .all(...params, input.limit, input.offset) as unknown as MessageRow[];

  return {
    items: attachTags(accountId, rows.map(toItem)),
    total: Number(totalRow?.total ?? 0),
  };
}

/** Every folder of the account with its message/unread counts, plus Starred. */
export function listFolders(accountId: string): AgentFolder[] {
  const counts = countsByFolder(accountId);
  const folders: AgentFolder[] = counts.items.map(item => ({
    key: item.key,
    name: item.name,
    count: Number(item.count),
    unread: Number(item.unread),
  }));
  const starredUnread = db
    .prepare('SELECT COUNT(*) AS unread FROM messages WHERE account_id = ? AND flagged = 1 AND seen = 0')
    .get(accountId) as unknown as {unread: number} | undefined;
  folders.push({
    key: 'starred',
    name: 'Starred',
    count: Number(counts.starred),
    unread: Number(starredUnread?.unread ?? 0),
  });
  return folders;
}

interface ParsedRaw {
  html: string | null;
  references: string[];
  messageId: string | null;
  inReplyTo: string | null;
  cc: string[];
  attachments: AgentAttachment[];
}

const EMPTY_RAW: ParsedRaw = {
  html: null,
  references: [],
  messageId: null,
  inReplyTo: null,
  cc: [],
  attachments: [],
};

function attachmentSize(attachment: MimeAttachment): number {
  const {content} = attachment;
  if (typeof content === 'string') {
    return Buffer.byteLength(content, attachment.encoding === 'base64' ? 'base64' : 'utf8');
  }
  return content.byteLength;
}

/**
 * One bounded parse of the stored raw MIME: HTML body, threading headers, Cc and
 * attachment descriptors. Bounded like mail/attachments.ts, because `raw` is
 * untrusted input from the internet; a parse failure degrades to empty fields
 * instead of failing the read.
 */
async function parseRaw(raw: string | null): Promise<ParsedRaw> {
  if (!raw) return EMPTY_RAW;
  if (Buffer.byteLength(raw, 'utf8') > MAX_PARSE_BYTES) return EMPTY_RAW;
  let email;
  try {
    email = await PostalMime.parse(raw, {
      attachmentEncoding: 'arraybuffer',
      maxNestingDepth: 64,
      maxPartCount: 2000,
      maxHeadersSize: 1024 * 1024,
    });
  } catch (error) {
    console.error('[agent] could not parse stored message', error);
    return EMPTY_RAW;
  }

  const cc: string[] = [];
  for (const address of email.cc ?? []) {
    if ('address' in address && address.address) cc.push(address.address);
  }
  const attachments: AgentAttachment[] = email.attachments.map((attachment, index) => {
    const mimeType = attachment.mimeType || 'application/octet-stream';
    return {
      index,
      filename: sanitizeFilename(attachment.filename, mimeType, index),
      mimeType,
      size: attachmentSize(attachment),
    };
  });

  return {
    html: email.html && email.html.length > 0 ? email.html : null,
    references: parseMessageIds(email.references),
    messageId: email.messageId ?? null,
    inReplyTo: email.inReplyTo ?? null,
    cc,
    attachments,
  };
}

function rowById(accountId: string, id: string): MessageRow | undefined {
  return db
    .prepare(
      `SELECT ${DETAIL_COLUMNS}
         FROM messages m JOIN mailboxes mb ON mb.id = m.mailbox_id
        WHERE m.id = ? AND m.account_id = ?`,
    )
    .get(id, accountId) as unknown as MessageRow | undefined;
}

/** One full message of the account, or null when unknown/foreign. */
export async function getMessageDetail(
  accountId: string,
  id: string,
): Promise<AgentMailMessage | null> {
  const row = rowById(accountId, id);
  if (!row) return null;
  const parsed = await parseRaw(row.raw);
  // The stored column (populated on ingest/send) wins; a legacy NULL row falls
  // back to the raw-MIME parse above and caches the result for the reader too.
  const stored = row.body_html !== null && row.body_html !== undefined;
  const bodyHtml = stored ? bodyHtmlValue(row.body_html) : parsed.html;
  if (!stored && bodyHtml !== null) {
    try {
      db.prepare('UPDATE messages SET body_html = ? WHERE id = ? AND account_id = ?').run(
        bodyHtml,
        row.id,
        accountId,
      );
    } catch (error) {
      console.error('[agent] could not cache the HTML body', error);
    }
  }
  const item = toItem(row);
  return {
    ...item,
    cc: parsed.cc,
    bodyText: row.body_text ?? '',
    bodyHtml,
    headers: {
      messageId: row.message_id ?? parsed.messageId,
      inReplyTo: row.in_reply_to && row.in_reply_to.length > 0 ? row.in_reply_to : parsed.inReplyTo,
      references: parsed.references,
    },
    attachments: parsed.attachments,
  };
}

/** Raw reply metadata of one message of the account, or null. */
export async function replySource(accountId: string, id: string): Promise<ReplySource | null> {
  const row = rowById(accountId, id);
  if (!row) return null;
  const parsed = await parseRaw(row.raw);
  const from = fromOf(row);
  const messageId = row.message_id ?? parsed.messageId;
  return {
    id: row.id,
    fromEmail: from.email,
    fromName: from.name,
    subject: row.subject ?? '',
    messageId,
    inReplyTo: row.in_reply_to && row.in_reply_to.length > 0 ? row.in_reply_to : parsed.inReplyTo,
    threadId: row.thread_id,
    references: parsed.references,
  };
}

/**
 * Resolves a requested thread reference to the canonical `thread_id`, accepting
 * the stored thread id, any message id, or any Message-ID header (the same
 * behaviour as GET /api/mail/thread/:threadId).
 */
function resolveThreadId(requested: string, accountId: string): string | null {
  const byThread = db
    .prepare('SELECT 1 AS hit FROM messages WHERE account_id = ? AND thread_id = ? LIMIT 1')
    .get(accountId, requested) as unknown as {hit: number} | undefined;
  if (byThread) return requested;

  const byId = db
    .prepare('SELECT COALESCE(thread_id, id) AS tid FROM messages WHERE account_id = ? AND id = ?')
    .get(accountId, requested) as unknown as {tid: string} | undefined;
  if (byId) return byId.tid;

  const byMessageId = db
    .prepare(
      `SELECT COALESCE(thread_id, id) AS tid FROM messages
        WHERE account_id = ? AND message_id = ?
        ORDER BY received_at ASC LIMIT 1`,
    )
    .get(accountId, requested) as unknown as {tid: string} | undefined;
  return byMessageId?.tid ?? null;
}

/** Ordered (oldest first) messages of one thread, or null when unknown. */
export function getThread(accountId: string, requested: string): AgentThread | null {
  const threadId = resolveThreadId(requested, accountId);
  if (!threadId) return null;
  const rows = db
    .prepare(
      `SELECT ${LIST_COLUMNS}
         FROM messages m JOIN mailboxes mb ON mb.id = m.mailbox_id
        WHERE m.account_id = ? AND (m.thread_id = ? OR m.id = ?)
        ORDER BY m.received_at ASC, m.uid ASC`,
    )
    .all(accountId, threadId, threadId) as unknown as MessageRow[];
  if (rows.length === 0) return null;
  const messages = attachTags(accountId, rows.map(toItem));
  return {threadId, count: messages.length, messages};
}
