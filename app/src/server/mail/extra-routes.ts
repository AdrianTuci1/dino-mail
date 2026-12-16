/**
 * Reader extras and drafts.
 *
 * Kept in a separate router so `mail/routes.ts` (owned by the store/sending work)
 * does not grow attachment/thread/draft code. Mounted from `server/app.ts`; the
 * session guard below is the same `requireRole('mailboxes.read')` the mail routes
 * use, so the data is never public (AUTH_DISABLED=1 resolves as owner).
 *
 * Shared mailboxes are folder-scoped: thread, attachment and draft reads only
 * include messages in folders the session may read (an ungranted message/folder
 * answers 404, exactly like `GET /api/mail/message/:id`), and draft writes need
 * write access on the Drafts folder (owner/admin and account-wide grants still
 * cover every folder).
 *
 * Reader endpoints (mounted under /api):
 *   GET /api/mail/message/:id/attachments             metadata list
 *   GET /api/mail/message/:id/attachments/:index      JSON base64, or raw bytes with ?download=1
 *                                                     (?inline=1 serves raster images inline for cid:)
 *   GET /api/mail/thread/:threadId                    ordered messages + flattened attachments
 *   GET /api/mail/sender-avatar?email=                resolved avatar bytes for a sender (404 when none)
 *
 * Drafts (stored as regular messages in the account's Drafts mailbox, role
 * `draft`, so the folder list / IMAP see them):
 *   POST /api/mail/drafts                             create, returns {id, draft}
 *   PUT  /api/mail/drafts/:id                         update the same row (autosave)
 *   GET  /api/mail/drafts/:id                         {to, cc, bcc, subject, text, html, id}
 *   DELETE /api/mail/drafts/:id                       hard delete (a draft is not mail)
 */

import {randomUUID} from 'node:crypto';
import {Hono, type Context} from 'hono';
import {HTTPException} from 'hono/http-exception';
import type {AppEnv} from '../env.js';
import {requireRole} from '../roles.js';
import type {AppVariables} from '../roles.js';
import {db, ensureMailbox, nextUid} from './db.js';
import {
  actingMailContext,
  folderAccess,
  folderPermissionOn,
  mailAccess,
  messageAccess,
} from './routes.js';
import {buildRawMessage} from './send/mime.js';
import {bodyHtmlForRow, normalizeHtml} from './html.js';
import {normalizeAddress} from './aliases.js';
import {resolveSenderAvatar} from './sender-avatar.js';
import {
  MAX_JSON_ATTACHMENT_BYTES,
  attachmentInfosFor,
  canServeAttachmentInline,
  contentDisposition,
  listAttachments,
  readAttachment,
  readAttachmentChunks,
  toBase64,
  type AttachmentInfo,
} from './attachments.js';
import {byteStream} from '../storage/streams.js';

type ExtraEnv = {Bindings: AppEnv; Variables: AppVariables};

export const extraRoutes = new Hono<ExtraEnv>();

// Same guard as mail/routes.ts, applied per route: a router-wide `use('*')`
// would also intercept every other /api route mounted after this one.
/** API folder key for a `mailboxes.role` value (mirrors mail/api.ts). */
const ROLE_TO_FOLDER: Record<string, string> = {
  inbox: 'inbox',
  sent: 'sent',
  draft: 'drafts',
  drafts: 'drafts',
  archive: 'archive',
  spam: 'spam',
  trash: 'trash',
};

/** Short relative time, matching the list endpoint's formatting. */
function shortTime(timestamp: number): string {
  const date = new Date(timestamp);
  const today = new Date();
  if (date.toDateString() === today.toDateString()) {
    return date.toLocaleTimeString('ro-RO', {hour: '2-digit', minute: '2-digit'});
  }
  return date.toLocaleDateString('ro-RO', {day: 'numeric', month: 'short'});
}

function parseRecipients(toJson: string | null): string[] {
  if (!toJson) return [];
  try {
    const parsed: unknown = JSON.parse(toJson);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item): item is string => typeof item === 'string');
  } catch {
    return [];
  }
}

// ---------------------------------------------------------------------------
// GET /api/mail/message/:id/attachments
// ---------------------------------------------------------------------------

/** Metadata for every attachment of one message (empty list when there are none). */
extraRoutes.get('/mail/message/:id/attachments', requireRole('mailboxes.read'), async c => {
  try {
    const context = actingMailContext(c);
    const messageId = c.req.param('id');
    // Attachments belong to a message in a folder: a folder-scoped grantee may
    // only list attachments of messages in folders they can read.
    const access = messageAccess(c, context, messageId, 'read');
    if (!access.ok) return access.response;
    const attachments = await listAttachments(messageId, context.account.id, c.env);
    if (!attachments) return c.json({error: 'not_found'}, 404);
    return c.json({messageId, attachments, count: attachments.length});
  } catch (error) {
    if (error instanceof HTTPException) return error.getResponse();
    console.error('[mail] attachment list failed', error);
    return c.json({error: 'mail_store_error', message: 'Could not read attachments.'}, 500);
  }
});

/** The same JSON error shapes the attachment routes always returned. */
function attachmentFailure(
  c: Context<ExtraEnv>,
  error: 'not_found' | 'invalid_index' | 'parse_failed',
): Response {
  if (error === 'not_found') return c.json({error: 'not_found'}, 404);
  if (error === 'invalid_index') {
    return c.json(
      {error: 'attachment_not_found', message: 'This message has no attachment at that index.'},
      404,
    );
  }
  return c.json(
    {error: 'attachment_parse_failed', message: 'The stored MIME could not be parsed.'},
    422,
  );
}

// ---------------------------------------------------------------------------
// GET /api/mail/message/:id/attachments/:index
// JSON by default ({filename, type, size, contentBase64}); ?download=1 returns the
// decoded bytes with a Content-Disposition so the browser/curl saves the file.
// Add &stream=1 (or format=raw&stream=1) to stream the payload: stored blobs are
// read in bounded chunks without buffering the whole attachment in the route.
// ---------------------------------------------------------------------------

extraRoutes.get('/mail/message/:id/attachments/:index', requireRole('mailboxes.read'), async c => {
  const messageId = c.req.param('id');
  // Check the message's folder before touching its bytes: JSON, inline, raw and
  // streamed downloads all share this one authorization point.
  const context = actingMailContext(c);
  const access = messageAccess(c, context, messageId, 'read');
  if (!access.ok) return access.response;

  const rawIndex = c.req.param('index');
  if (!/^\d{1,6}$/.test(rawIndex)) {
    return c.json({error: 'attachment_not_found', message: 'index must be a non-negative integer.'}, 404);
  }
  const index = Number(rawIndex);
  const accountId = context.account.id;
  // `?inline=1` renders a raster image in the reader (cid: parts of the HTML
  // body): same bytes as a download, but `Content-Disposition: inline` with a
  // short private cache so the browser can show it in the sandboxed frame.
  const wantsInline = ['1', 'true', 'yes'].includes((c.req.query('inline') ?? '').toLowerCase());
  const wantsRaw =
    ['1', 'true', 'raw'].includes((c.req.query('download') ?? '').toLowerCase()) ||
    c.req.query('format') === 'raw';
  const wantsStream =
    wantsRaw && ['1', 'true', 'yes'].includes((c.req.query('stream') ?? '').toLowerCase());

  if (wantsStream) {
    let streamed;
    try {
      streamed = await readAttachmentChunks(messageId, index, accountId, c.env);
    } catch (error) {
      if (error instanceof HTTPException) return error.getResponse();
      console.error('[mail] attachment stream failed', error);
      return c.json({error: 'mail_store_error', message: 'Could not read the attachment.'}, 500);
    }
    if (!streamed.ok) return attachmentFailure(c, streamed.error);
    const {info, chunks} = streamed;
    return c.body(byteStream(chunks), 200, {
      'content-type': info.mimeType,
      'content-length': String(info.size),
      'content-disposition': contentDisposition(info.filename),
      'cache-control': 'private, no-store',
    });
  }

  let result;
  try {
    result = await readAttachment(messageId, index, accountId, c.env);
  } catch (error) {
    if (error instanceof HTTPException) return error.getResponse();
    console.error('[mail] attachment read failed', error);
    return c.json({error: 'mail_store_error', message: 'Could not read the attachment.'}, 500);
  }

  if (!result.ok) return attachmentFailure(c, result.error);

  const {info, bytes} = result.attachment;

  if (wantsRaw || wantsInline) {
    // A download always wins; otherwise only raster images may be inline.
    const inline = !wantsRaw && wantsInline;
    if (inline && !canServeAttachmentInline(info.mimeType)) {
      return c.json(
        {
          error: 'inline_not_allowed',
          message: 'Only raster images can be served inline; download this attachment instead.',
        },
        415,
      );
    }
    return c.body(new Uint8Array(bytes), 200, {
      'content-type': info.mimeType,
      'content-length': String(info.size),
      'content-disposition': contentDisposition(info.filename, inline ? 'inline' : 'attachment'),
      'cache-control': inline ? 'private, max-age=300' : 'private, no-store',
      ...(inline ? {'x-content-type-options': 'nosniff'} : {}),
    });
  }

  if (info.size > MAX_JSON_ATTACHMENT_BYTES) {
    return c.json(
      {
        error: 'attachment_too_large',
        message: 'This attachment is too large for the JSON response; use ?download=1.',
        filename: info.filename,
        size: info.size,
        maxSize: MAX_JSON_ATTACHMENT_BYTES,
      },
      413,
    );
  }

  return c.json({
    messageId: c.req.param('id'),
    index: info.index,
    filename: info.filename,
    type: info.mimeType,
    size: info.size,
    contentBase64: toBase64(bytes),
  });
});

// ---------------------------------------------------------------------------
// GET /api/mail/sender-avatar?email= — resolved sender image (see sender-avatar.ts)
//
// Session-guarded like every other mail route: the response is a sender's
// avatar, not public data. 200 returns raw image bytes (raster only) with a
// private cache policy; 404 means "no avatar known" (the client shows initials);
// 400 is a malformed address. Internal account images are read fresh and
// cached briefly; external Gravatar/favicon lookups have a server-side TTL.
// ---------------------------------------------------------------------------

extraRoutes.on(
  ['GET', 'HEAD'],
  '/mail/sender-avatar',
  requireRole('mailboxes.read'),
  async c => {
    const rawEmail = c.req.query('email') ?? '';
    if (rawEmail.length === 0 || rawEmail.length > 320 || normalizeAddress(rawEmail) === null) {
      return c.json(
        {error: 'invalid_email', message: 'email must be a valid sender address.'},
        400,
      );
    }
    const internalOnly = c.req.query('internal') === '1' || c.req.query('internal') === 'true';
    let resolved;
    try {
      resolved = await resolveSenderAvatar(rawEmail, c.env, {internalOnly});
    } catch (error) {
      console.error('[mail] sender-avatar lookup failed', error);
      resolved = null;
    }
    if (!resolved) {
      return c.json({error: 'not_found', message: 'No avatar is known for this sender.'}, 404, {
        // Misses are not browser-cached: uploading a logo or the sender getting
        // a Gravatar should show on the next load; the server caches misses.
        'cache-control': 'no-store',
      });
    }
    const headers: Record<string, string> = {
      'content-type': resolved.mime,
      'content-length': String(resolved.bytes.byteLength),
      // The endpoint is session-guarded, so never public; external results can
      // be cached longer than a fresh per-account identity image.
      'cache-control': resolved.cacheable ? 'private, max-age=86400' : 'private, max-age=60',
      'x-content-type-options': 'nosniff',
    };
    if (c.req.method === 'HEAD') return c.body(null, 200, headers);
    return c.body(new Uint8Array(resolved.bytes), 200, headers);
  },
);

// ---------------------------------------------------------------------------
// GET /api/mail/thread/:threadId
// ---------------------------------------------------------------------------

interface ThreadRow {
  id: string;
  thread_id: string | null;
  mailbox_id: string;
  from_name: string | null;
  from_email: string | null;
  to_json: string | null;
  subject: string | null;
  preview: string | null;
  body_text: string | null;
  body_html: string | null;
  raw: string | null;
  received_at: number;
  seen: number;
  flagged: number;
  mailbox_role: string | null;
}

interface ThreadMessage {
  id: string;
  threadId: string;
  sender: string;
  email: string;
  to: string[];
  subject: string;
  preview: string;
  body: string;
  /** HTML body of the message, or null when it has none (see mail/html.ts). */
  bodyHtml: string | null;
  time: string;
  receivedAt: number;
  unread: boolean;
  flagged: boolean;
  folder: string;
  attachments: AttachmentInfo[];
  /** Plus-address categories stored for this message. */
  tags: string[];
}

interface ThreadAttachment extends AttachmentInfo {
  messageId: string;
  subject: string;
  sender: string;
}

/**
 * Resolves a requested thread id to the canonical `thread_id` value, accepting:
 * the stored thread id, any message id, or any Message-ID header (root of the
 * conversation). Returns null when nothing in the account matches.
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
  if (byMessageId) return byMessageId.tid;

  return null;
}

extraRoutes.get('/mail/thread/:threadId', requireRole('mailboxes.read'), async c => {
  const requested = c.req.param('threadId');
  if (!requested || requested.length > 998) {
    return c.json({error: 'invalid_thread', message: 'threadId is required.'}, 400);
  }

  try {
    const context = actingMailContext(c);
    const accountId = context.account.id;
    const threadId = resolveThreadId(requested, accountId);
    if (!threadId) return c.json({error: 'not_found'}, 404);

    const rows = db
      .prepare(
        `SELECT m.id, m.thread_id, m.mailbox_id, m.from_name, m.from_email, m.to_json, m.subject,
                m.preview, m.body_text, m.body_html, m.raw, m.received_at, m.seen, m.flagged,
                mb.role AS mailbox_role
           FROM messages m
           JOIN mailboxes mb ON mb.id = m.mailbox_id
          WHERE m.account_id = ? AND (m.thread_id = ? OR m.id = ?)
          ORDER BY m.received_at ASC, m.uid ASC`,
      )
      .all(accountId, threadId, threadId) as unknown as ThreadRow[];

    // A thread can span folders. A folder-scoped grantee only gets the copies
    // in folders they may read; if none is readable the thread answers 404, so
    // mail outside the grant is never revealed (same rule as single messages).
    const readableRows = rows.filter(row => folderPermissionOn(context, row.mailbox_id) !== null);
    if (readableRows.length === 0) return c.json({error: 'not_found'}, 404);

    // Flattened attachments: one download descriptor per part, across messages.
    const flattened: ThreadAttachment[] = [];
    const messages: ThreadMessage[] = [];
    const tagsByMessage = new Map<string, string[]>();
    if (readableRows.length > 0) {
      const placeholders = readableRows.map(() => '?').join(',');
      const tagRows = db
        .prepare(
          `SELECT message_id, tag FROM message_tags WHERE message_id IN (${placeholders}) ORDER BY tag ASC`,
        )
        .all(...readableRows.map(row => row.id)) as unknown as Array<{message_id: string; tag: string}>;
      for (const tagRow of tagRows) {
        const list = tagsByMessage.get(tagRow.message_id) ?? [];
        list.push(tagRow.tag);
        tagsByMessage.set(tagRow.message_id, list);
      }
    }
    for (const row of readableRows) {
      const attachments = await attachmentInfosFor(row.id, row.raw);
      const bodyHtml = await bodyHtmlForRow(accountId, row);
      const sender = row.from_name || row.from_email || 'Unknown';
      const subject = row.subject ?? '(no subject)';
      messages.push({
        id: row.id,
        threadId: row.thread_id ?? row.id,
        sender,
        email: row.from_email ?? '',
        to: parseRecipients(row.to_json),
        subject,
        preview: row.preview ?? '',
        body: row.body_text ?? '',
        bodyHtml,
        time: shortTime(row.received_at),
        receivedAt: row.received_at,
        unread: row.seen === 0,
        flagged: row.flagged === 1,
        folder: ROLE_TO_FOLDER[row.mailbox_role ?? ''] ?? 'inbox',
        attachments,
        tags: tagsByMessage.get(row.id) ?? [],
      });
      for (const attachment of attachments) {
        flattened.push({...attachment, messageId: row.id, subject, sender});
      }
    }

    return c.json({
      requested,
      threadId,
      count: messages.length,
      messages,
      attachments: flattened,
    });
  } catch (error) {
    if (error instanceof HTTPException) return error.getResponse();
    console.error('[mail] thread failed', error);
    return c.json({error: 'mail_store_error', message: 'Could not read the thread.'}, 500);
  }
});

// ---------------------------------------------------------------------------
// Drafts: save, reopen, update and delete composer drafts
//
// A draft is a normal `messages` row in the account's Drafts mailbox (role
// `draft`), with a real MIME body in `raw` so it lists in the Drafts folder,
// survives a restart and is visible to IMAP clients. The columns `messages` has
// no place for (Cc, Bcc, HTML body) live in `draft_meta`, keyed by message id;
// `to_json` keeps the To addresses exactly like every other message row.
// ---------------------------------------------------------------------------

/** Bound on stored draft fields: generous for a person, finite for the store. */
const MAX_DRAFT_RECIPIENTS = 4_000;
const MAX_DRAFT_SUBJECT = 998;
const MAX_DRAFT_TEXT = 1_000_000;

/** Side table for the fields the shared `messages` schema does not model. */
db.exec(`
  CREATE TABLE IF NOT EXISTS draft_meta (
    message_id TEXT PRIMARY KEY,
    cc_json TEXT NOT NULL DEFAULT '[]',
    bcc_json TEXT NOT NULL DEFAULT '[]',
    html TEXT,
    updated_at INTEGER NOT NULL
  );
`);

interface DraftFields {
  to: string[];
  cc: string[];
  bcc: string[];
  subject: string;
  text: string;
  html: string | null;
}

interface DraftFailure {
  ok: false;
  error: string;
  message: string;
}

type ParsedDraft = {ok: true; fields: DraftFields} | DraftFailure;

interface DraftRow {
  id: string;
  message_id: string | null;
  to_json: string | null;
  subject: string | null;
  body_text: string | null;
  raw: string | null;
}

interface DraftMetaRow {
  cc_json: string | null;
  bcc_json: string | null;
  html: string | null;
}

/** The JSON shape the composer reopens. To/Cc/Bcc are the comma-joined strings it edits. */
interface DraftApiPayload {
  id: string;
  to: string;
  cc: string;
  bcc: string;
  subject: string;
  text: string;
  html: string | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function draftStringField(
  record: Record<string, unknown>,
  field: string,
  max: number,
): {ok: true; value: string} | DraftFailure {
  const raw = record[field];
  if (raw === undefined || raw === null) return {ok: true, value: ''};
  if (typeof raw !== 'string') {
    return {ok: false, error: 'invalid_request', message: `"${field}" must be a string.`};
  }
  const value = raw.replace(/\r\n/g, '\n');
  if (value.length > max) {
    return {
      ok: false,
      error: 'draft_too_large',
      message: `"${field}" is too long (max ${max} characters).`,
    };
  }
  return {ok: true, value};
}

/** Splits a To/Cc/Bcc string the way the composer and the sender do. */
function splitRecipientDraft(value: string): string[] {
  return value
    .split(/[,;]/)
    .map(part => part.trim())
    .filter(part => part.length > 0);
}

/**
 * Validates the compose body. Drafts are autosaved while typing, so recipients
 * are NOT validated as addresses (a half-typed "name@" has to survive): only
 * the JSON types and the size caps are enforced.
 */
function readDraftFields(body: unknown): ParsedDraft {
  if (!isRecord(body)) {
    return {ok: false, error: 'invalid_request', message: 'The request body must be a JSON object.'};
  }

  const to = draftStringField(body, 'to', MAX_DRAFT_RECIPIENTS);
  if (!to.ok) return to;
  const cc = draftStringField(body, 'cc', MAX_DRAFT_RECIPIENTS);
  if (!cc.ok) return cc;
  const bcc = draftStringField(body, 'bcc', MAX_DRAFT_RECIPIENTS);
  if (!bcc.ok) return bcc;
  const subject = draftStringField(body, 'subject', MAX_DRAFT_SUBJECT);
  if (!subject.ok) return subject;
  const text = draftStringField(body, 'text', MAX_DRAFT_TEXT);
  if (!text.ok) return text;

  const rawHtml = body.html;
  let html: string | null = null;
  if (rawHtml !== undefined && rawHtml !== null) {
    if (typeof rawHtml !== 'string') {
      return {ok: false, error: 'invalid_request', message: '"html" must be a string when present.'};
    }
    if (rawHtml.length > MAX_DRAFT_TEXT) {
      return {ok: false, error: 'draft_too_large', message: '"html" is too long.'};
    }
    html = rawHtml.length > 0 ? rawHtml.replace(/\r\n/g, '\n') : null;
  }

  return {
    ok: true,
    fields: {
      to: splitRecipientDraft(to.value),
      cc: splitRecipientDraft(cc.value),
      bcc: splitRecipientDraft(bcc.value),
      subject: subject.value,
      text: text.value,
      html,
    },
  };
}

/** The acting account's Drafts mailbox, created on first save. */
function draftsMailboxId(accountId: string): string {
  const row = db
    .prepare(
      "SELECT id FROM mailboxes WHERE account_id = ? AND role IN ('draft', 'drafts') ORDER BY role LIMIT 1",
    )
    .get(accountId) as unknown as {id: string} | undefined;
  if (row) return row.id;
  return ensureMailbox(accountId, 'Drafts', 'draft');
}

function previewOf(text: string): string {
  return text.replace(/\s+/g, ' ').trim().slice(0, 160);
}

/** messageId `<uuid@domain>`: stable across autosave updates of the same draft. */
function draftMessageId(id: string, fromAddress: string): string {
  const domain = fromAddress.split('@')[1]?.trim() || 'localhost';
  return `<${id}@${domain}>`;
}

function readMeta(messageId: string): DraftMetaRow | null {
  const row = db
    .prepare('SELECT cc_json, bcc_json, html FROM draft_meta WHERE message_id = ?')
    .get(messageId) as unknown as DraftMetaRow | undefined;
  return row ?? null;
}

function writeMeta(messageId: string, fields: DraftFields): void {
  db.prepare(
    `INSERT INTO draft_meta (message_id, cc_json, bcc_json, html, updated_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(message_id) DO UPDATE SET
       cc_json = excluded.cc_json,
       bcc_json = excluded.bcc_json,
       html = excluded.html,
       updated_at = excluded.updated_at`,
  ).run(messageId, JSON.stringify(fields.cc), JSON.stringify(fields.bcc), fields.html, Date.now());
}

/** Header fallback for drafts written by IMAP (no draft_meta row). */
function rawHeaderRecipients(raw: string | null, header: string): string[] {
  if (!raw) return [];
  const headerBlock = raw.split(/\r?\n\r?\n/, 1)[0] ?? '';
  const wanted = header.toLowerCase();
  const values: string[] = [];
  let current: string | null = null;
  for (const line of headerBlock.split(/\r?\n/)) {
    if (/^[ \t]/.test(line) && current !== null) {
      current += ` ${line.trim()}`;
      continue;
    }
    if (current !== null) values.push(current);
    current = null;
    const colon = line.indexOf(':');
    if (colon <= 0) continue;
    if (line.slice(0, colon).trim().toLowerCase() === wanted) current = line.slice(colon + 1).trim();
  }
  if (current !== null) values.push(current);
  return values.flatMap(splitRecipientDraft);
}

/** The stored row, but only while it still lives in a Drafts mailbox of this account. */
function findDraftRow(accountId: string, id: string): DraftRow | null {
  const row = db
    .prepare(
      `SELECT m.id, m.message_id, m.to_json, m.subject, m.body_text, m.raw
         FROM messages m
         JOIN mailboxes mb ON mb.id = m.mailbox_id
        WHERE m.id = ? AND m.account_id = ? AND mb.role IN ('draft', 'drafts')`,
    )
    .get(id, accountId) as unknown as DraftRow | undefined;
  return row ?? null;
}

function draftPayload(row: DraftRow): DraftApiPayload {
  const meta = readMeta(row.id);
  const cc = meta ? parseRecipients(meta.cc_json) : rawHeaderRecipients(row.raw, 'Cc');
  const bcc = meta ? parseRecipients(meta.bcc_json) : rawHeaderRecipients(row.raw, 'Bcc');
  return {
    id: row.id,
    to: parseRecipients(row.to_json).join(', '),
    cc: cc.join(', '),
    bcc: bcc.join(', '),
    subject: row.subject ?? '',
    text: row.body_text ?? '',
    html: meta?.html ?? null,
  };
}

/**
 * Marks the row as a draft for IMAP clients. Best-effort: the table belongs to
 * the IMAP layer, which a process that only serves the HTTP API may not load.
 */
function markImapDraft(messageId: string): void {
  try {
    db.prepare(
      `INSERT INTO imap_message_flags (message_id, deleted, draft, answered)
       VALUES (?, 0, 1, 0)
       ON CONFLICT(message_id) DO UPDATE SET draft = 1`,
    ).run(messageId);
  } catch {
    // IMAP schema not loaded in this process; the app still lists the draft.
  }
}

/** Removes IMAP side rows for a draft that is going away (tables may be absent). */
function dropImapState(messageId: string): void {
  for (const sql of [
    'DELETE FROM imap_message_flags WHERE message_id = ?',
    'DELETE FROM imap_message_modseq WHERE message_id = ?',
  ]) {
    try {
      db.prepare(sql).run(messageId);
    } catch {
      // Table absent: nothing to clean.
    }
  }
}

function renderDraftRaw(fromAddress: string, id: string, fields: DraftFields): string {
  return buildRawMessage({
    from: fromAddress,
    to: fields.to,
    cc: fields.cc,
    subject: fields.subject,
    text: fields.text,
    ...(fields.html ? {html: fields.html} : {}),
    attachments: [],
    messageId: draftMessageId(id, fromAddress),
  });
}

function createDraft(accountId: string, fromAddress: string, fields: DraftFields): string {
  const id = randomUUID();
  const mailboxId = draftsMailboxId(accountId);
  const uid = nextUid(mailboxId);
  const messageId = draftMessageId(id, fromAddress);
  const raw = renderDraftRaw(fromAddress, id, fields);
  db.prepare(
    `INSERT INTO messages (
       id, account_id, mailbox_id, uid, message_id, thread_id, in_reply_to,
       from_name, from_email, to_json, subject, preview, body_text, body_html, raw, size,
       received_at, seen, flagged
     ) VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 0)`,
  ).run(
    id,
    accountId,
    mailboxId,
    uid,
    messageId,
    messageId,
    'Me',
    fromAddress,
    JSON.stringify(fields.to),
    fields.subject,
    previewOf(fields.text),
    fields.text,
    normalizeHtml(fields.html),
    raw,
    Buffer.byteLength(raw),
    Date.now(),
  );
  writeMeta(id, fields);
  markImapDraft(id);
  return id;
}

function updateDraft(
  accountId: string,
  fromAddress: string,
  row: DraftRow,
  fields: DraftFields,
): void {
  const raw = renderDraftRaw(fromAddress, row.id, fields);
  db.prepare(
    `UPDATE messages
        SET to_json = ?, subject = ?, preview = ?, body_text = ?, body_html = ?, raw = ?, size = ?,
            received_at = ?
      WHERE id = ? AND account_id = ?`,
  ).run(
    JSON.stringify(fields.to),
    fields.subject,
    previewOf(fields.text),
    fields.text,
    normalizeHtml(fields.html),
    raw,
    Buffer.byteLength(raw),
    Date.now(),
    row.id,
    accountId,
  );
  writeMeta(row.id, fields);
}

/** Reads and validates the JSON body for a create/update. */
async function draftBody(c: Context<ExtraEnv>): Promise<ParsedDraft> {
  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    return {ok: false, error: 'invalid_json', message: 'The request body must be JSON.'};
  }
  return readDraftFields(body);
}

function draftFailure(c: Context<ExtraEnv>, failure: DraftFailure): Response {
  return c.json({error: failure.error, message: failure.message}, 400);
}

// ---------------------------------------------------------------------------
// POST /api/mail/drafts — create one draft, returns {id, draft}
// ---------------------------------------------------------------------------

extraRoutes.post('/mail/drafts', requireRole('mailboxes.read'), async c => {
  const parsed = await draftBody(c);
  if (!parsed.ok) return draftFailure(c, parsed);
  try {
    // A draft is a message in the Drafts mailbox, so saving one needs
    // read_write on that folder (owner/admin, own account and account-wide
    // grants cover it; a folder grant only covers Drafts when it says so).
    const context = mailAccess(c);
    const access = folderAccess(c, context, 'drafts', 'read_write');
    if (!access.ok) return access.response;
    const account = context.account;
    const id = createDraft(account.id, account.email, parsed.fields);
    const row = findDraftRow(account.id, id);
    if (!row) return c.json({error: 'mail_store_error', message: 'The draft could not be read back.'}, 500);
    return c.json({ok: true, id, draft: draftPayload(row)}, 201);
  } catch (error) {
    if (error instanceof HTTPException) return error.getResponse();
    console.error('[mail] draft create failed', error);
    return c.json({error: 'mail_store_error', message: 'Could not save the draft.'}, 500);
  }
});

// ---------------------------------------------------------------------------
// PUT /api/mail/drafts/:id — update the same row (autosave; no duplicates)
// ---------------------------------------------------------------------------

extraRoutes.put('/mail/drafts/:id', requireRole('mailboxes.read'), async c => {
  const parsed = await draftBody(c);
  if (!parsed.ok) return draftFailure(c, parsed);
  try {
    const context = mailAccess(c);
    const account = context.account;
    const row = findDraftRow(account.id, c.req.param('id'));
    if (!row) return c.json({error: 'not_found', message: 'This draft no longer exists.'}, 404);
    // Reopening/editing a draft is a read_write on the folder it lives in; an
    // ungranted Drafts folder answers 404 just like an unknown draft.
    const access = messageAccess(c, context, row.id, 'read_write');
    if (!access.ok) return access.response;
    updateDraft(account.id, account.email, row, parsed.fields);
    const updated = findDraftRow(account.id, row.id);
    if (!updated) return c.json({error: 'mail_store_error', message: 'The draft could not be read back.'}, 500);
    return c.json({ok: true, id: updated.id, draft: draftPayload(updated)});
  } catch (error) {
    if (error instanceof HTTPException) return error.getResponse();
    console.error('[mail] draft update failed', error);
    return c.json({error: 'mail_store_error', message: 'Could not update the draft.'}, 500);
  }
});

// ---------------------------------------------------------------------------
// GET /api/mail/drafts/:id — reopen payload for the composer
// ---------------------------------------------------------------------------

extraRoutes.get('/mail/drafts/:id', requireRole('mailboxes.read'), c => {
  try {
    const context = actingMailContext(c);
    const row = findDraftRow(context.account.id, c.req.param('id'));
    if (!row) return c.json({error: 'not_found', message: 'This draft no longer exists.'}, 404);
    // Folder-scoped grantees can only reopen drafts in a folder they may read;
    // an ungranted Drafts folder is reported as an unknown draft (404).
    const access = messageAccess(c, context, row.id, 'read');
    if (!access.ok) return access.response;
    return c.json(draftPayload(row));
  } catch (error) {
    if (error instanceof HTTPException) return error.getResponse();
    console.error('[mail] draft read failed', error);
    return c.json({error: 'mail_store_error', message: 'Could not read the draft.'}, 500);
  }
});

// ---------------------------------------------------------------------------
// DELETE /api/mail/drafts/:id — drop the draft row (not moved to Trash)
// ---------------------------------------------------------------------------

extraRoutes.delete('/mail/drafts/:id', requireRole('mailboxes.read'), c => {
  try {
    const context = mailAccess(c);
    const account = context.account;
    const row = findDraftRow(account.id, c.req.param('id'));
    if (!row) return c.json({error: 'not_found', message: 'This draft no longer exists.'}, 404);
    // Deleting is a write on the draft's folder; outside the grant it is 404,
    // inside a read-only folder it is 403 folder_read_only.
    const access = messageAccess(c, context, row.id, 'read_write');
    if (!access.ok) return access.response;
    db.prepare('DELETE FROM draft_meta WHERE message_id = ?').run(row.id);
    db.prepare('DELETE FROM messages WHERE id = ? AND account_id = ?').run(row.id, account.id);
    // IMAP side tables key on the message row id (not the Message-ID header).
    dropImapState(row.id);
    return c.json({ok: true, deleted: row.id});
  } catch (error) {
    if (error instanceof HTTPException) return error.getResponse();
    console.error('[mail] draft delete failed', error);
    return c.json({error: 'mail_store_error', message: 'Could not delete the draft.'}, 500);
  }
});
