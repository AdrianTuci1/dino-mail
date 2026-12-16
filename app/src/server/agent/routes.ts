/**
 * The agent API: /api/agent/*, authenticated with a per-account bearer token.
 *
 * One small, stable JSON surface for MCP servers and other agents. It is
 * read-mostly and deliberately safer than the web API: no aliases, no admin or
 * domain endpoints, no mailbox/account management and no account switching.
 * Reply/send use the same store and the same provider configuration as the
 * composer; calendar writes reuse the web calendar's store.
 *
 * Permanent delete is the one destructive v2 capability: it exists only behind
 * the `delete` scope (`DELETE …?permanent=1`); without `?permanent=1` the same
 * endpoint moves the copy to Trash, exactly like the web app, and needs `send`.
 *
 * Every response is JSON. Errors are always `{error, message}` (403 carries the
 * required scope as well). Paths:
 *
 *   GET    /api/agent/me                          account + token scopes
 *   GET    /api/agent/folders                     folder counts
 *   GET    /api/agent/messages?folder&limit&offset&q&tag
 *   GET    /api/agent/messages/:id                full message + headers
 *   GET    /api/agent/messages/:id/attachments    attachment metadata list
 *   GET    /api/agent/messages/:id/attachments/:index  metadata + base64 payload
 *   GET    /api/agent/threads/:threadId           ordered messages of one thread
 *   POST   /api/agent/reply                       threaded reply, saves Sent
 *   POST   /api/agent/send                        compose, saves Sent
 *   POST   /api/agent/messages/:id/flags          {seen?, flagged?}
 *   POST   /api/agent/messages/:id/move           {folder}
 *   DELETE /api/agent/messages/:id                move to Trash (scope send)
 *   DELETE /api/agent/messages/:id?permanent=1    drop the row (scope delete)
 *   GET    /api/agent/calendar/events?from&to     expanded occurrences
 *   POST   /api/agent/calendar/events             create an event/series
 *   PATCH  /api/agent/calendar/events/:id         partial update
 *   DELETE /api/agent/calendar/events/:id         delete (a series master
 *                                                 deletes the whole series)
 *
 * v3 adds attachments in both directions: metadata + a bounded JSON payload per
 * part (`read` scope) and inline base64 attachments on send/reply (`send` scope,
 * same 10 files / 5 MB limit as the web composer). It also documents the v2
 * calendar-write and permanent-delete endpoints that the MCP server now exposes.
 *
 * Scope enforcement: reads need `read`, reply/send/flags/move/trash need `send`,
 * calendar reads need `calendar`, calendar writes need `calendar.write` and a
 * permanent delete needs `delete`. There is no cookie fallback: a request without
 * a valid bearer token is always 401. Every request is rate limited per token
 * (429 + Retry-After, see rate-limit.ts).
 */

import {Hono} from 'hono';
import type {Context} from 'hono';
import {HTTPException} from 'hono/http-exception';
import {
  clearOverrides,
  createEvent,
  deleteEvent,
  getEvent,
  listOccurrences,
  shiftOverrides,
  toApiEvent,
  toApiOccurrence,
  updateEvent,
} from '../calendar/store.js';
import {deleteToTrash, moveToFolder, normalizeFolder, setFlags, type FolderKey} from '../mail/api.js';
import {persistOutgoingAttachments} from '../mail/attachments.js';
import {normalizeTag} from '../mail/routing.js';
import {normalizeAttachments} from '../mail/send/attachments.js';
import {SendApiError, toApiError} from '../mail/send/errors.js';
import {parseRecipients, sendMail} from '../mail/send/index.js';
import {
  MAX_AGENT_ATTACHMENT_BYTES,
  listAgentAttachments,
  readAgentAttachment,
} from './attachments.js';
import {insufficientScopeResponse, requireAgent, requireScope, type AgentEnv} from './auth.js';
import {parseEventCreate, parseEventPatch} from './calendar.js';
import {permanentDeleteMessage} from './delete.js';
import {
  DEFAULT_MESSAGE_LIMIT,
  MAX_MESSAGE_LIMIT,
  MAX_QUERY_LENGTH,
  getMessageDetail,
  getThread,
  listFolders,
  listMessages,
  replySource,
} from './messages.js';
import {rateLimitAgent} from './rate-limit.js';
import {sendReply} from './reply.js';
import {hasScope} from './tokens.js';

/** Largest JSON body an agent mutation may send (plain text mail only). */
const MAX_BODY_BYTES = 2 * 1024 * 1024;

/**
 * Largest body of a send/reply request.
 *
 * Attachments travel inline as base64; the composer limit is 5 MiB of decoded
 * bytes across at most 10 files, which is ~6.7 MiB of base64 plus the envelope
 * fields. 8 MiB covers that with headroom while keeping a hard ceiling on the
 * parsed JSON; anything above is `413 payload_too_large` before a provider call.
 */
const MAX_MAIL_BODY_BYTES = 8 * 1024 * 1024;

/** Calendar window defaults/bounds, mirroring GET /api/calendar/events. */
const DAY_MS = 24 * 60 * 60 * 1000;
const DEFAULT_PAST_MS = 365 * DAY_MS;
const DEFAULT_FUTURE_MS = 730 * DAY_MS;
const MAX_FEED_SPAN_MS = 10 * 365 * DAY_MS;

export const agentRoutes = new Hono<AgentEnv>();

// Everything below this line is bearer-token authenticated, no cookies.
agentRoutes.use('*', requireAgent);
// Per-token sliding-window limits on every /api/agent/* request (429 + Retry-After).
agentRoutes.use('*', rateLimitAgent);

type AgentErrorStatus = 400 | 401 | 403 | 404 | 409 | 413 | 422 | 500 | 502;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The one error shape of the agent API. */
function fail(c: Context<AgentEnv>, status: AgentErrorStatus, error: string, message: string): Response {
  return c.json({error, message}, status);
}

/** Maps anything thrown by a handler to the consistent agent error JSON. */
function failure(c: Context<AgentEnv>, error: unknown): Response {
  if (error instanceof HTTPException) return error.getResponse();
  if (error instanceof SendApiError) {
    const mapped = toApiError(error);
    return c.json(mapped.body, mapped.status as 400);
  }
  console.error('[agent] request failed', error);
  // Never echo an unexpected exception to an API client: messages can carry
  // paths, SQL or provider internals. The full error is logged server-side; the
  // client gets the stable code and a generic message.
  return c.json(
    {error: 'internal_error', message: 'An internal error occurred while handling the request.'},
    500,
  );
}

type BodyResult = {ok: true; body: Record<string, unknown>} | {ok: false; response: Response};

/**
 * Reads the JSON body of a mutation; on failure returns the error response.
 *
 * `maxBytes` is the route's own ceiling: 2 MB for plain mutations, 8 MB for
 * send/reply (base64 attachments). The `Content-Length` pre-check rejects an
 * oversized request before it is parsed; a chunked body without the header is
 * still bounded by the same limits being enforced on the decoded attachments.
 */
async function readBody(c: Context<AgentEnv>, maxBytes = MAX_BODY_BYTES): Promise<BodyResult> {
  const declared = Number(c.req.header('content-length') ?? 0);
  if (Number.isFinite(declared) && declared > maxBytes) {
    return {
      ok: false,
      response: fail(
        c,
        413,
        'payload_too_large',
        `The request body is larger than ${Math.round(maxBytes / (1024 * 1024))} MB.`,
      ),
    };
  }
  let value: unknown;
  try {
    value = await c.req.json();
  } catch {
    return {
      ok: false,
      response: fail(c, 400, 'invalid_json', 'The request body must be a JSON object.'),
    };
  }
  if (!isRecord(value)) {
    return {
      ok: false,
      response: fail(c, 400, 'invalid_request', 'The request body must be a JSON object.'),
    };
  }
  return {ok: true, body: value};
}

function stringField(body: Record<string, unknown>, field: string): string | null {
  const value = body[field];
  return typeof value === 'string' ? value : null;
}

/** Optional string: `undefined` when absent, `null` when present but not a string. */
function optionalStringField(body: Record<string, unknown>, field: string): string | undefined | null {
  const value = body[field];
  if (value === undefined || value === null) return undefined;
  return typeof value === 'string' ? value : null;
}

// ---------------------------------------------------------------------------
// Account + folders
// ---------------------------------------------------------------------------

agentRoutes.get('/me', requireScope('read'), c => {
  const agent = c.get('agent');
  return c.json({
    account: {
      id: agent.accountId,
      email: agent.email,
      name: agent.name ?? agent.email,
    },
    scopes: agent.scopes,
  });
});

agentRoutes.get('/folders', requireScope('read'), c => {
  try {
    return c.json(listFolders(c.get('agent').accountId));
  } catch (error) {
    return failure(c, error);
  }
});

// ---------------------------------------------------------------------------
// Messages
// ---------------------------------------------------------------------------

agentRoutes.get('/messages', requireScope('read'), c => {
  const folder = normalizeFolder(c.req.query('folder') ?? 'inbox');
  if (!folder) {
    return fail(
      c,
      400,
      'invalid_folder',
      'folder must be one of: inbox, sent, drafts, archive, spam, trash, starred.',
    );
  }

  const rawTag = c.req.query('tag');
  let tag: string | null = null;
  if (typeof rawTag === 'string' && rawTag.trim().length > 0) {
    tag = normalizeTag(rawTag);
    if (tag === null) {
      return fail(c, 400, 'invalid_tag', 'tag must be a plus-addressing category key.');
    }
  }

  let limit = DEFAULT_MESSAGE_LIMIT;
  const rawLimit = c.req.query('limit');
  if (rawLimit !== undefined && rawLimit.length > 0) {
    const parsed = Number(rawLimit);
    if (!Number.isInteger(parsed) || parsed < 1) {
      return fail(
        c,
        400,
        'invalid_limit',
        `limit must be an integer from 1 to ${MAX_MESSAGE_LIMIT}.`,
      );
    }
    limit = Math.min(parsed, MAX_MESSAGE_LIMIT);
  }

  let offset = 0;
  const rawOffset = c.req.query('offset');
  if (rawOffset !== undefined && rawOffset.length > 0) {
    const parsed = Number(rawOffset);
    if (!Number.isInteger(parsed) || parsed < 0) {
      return fail(c, 400, 'invalid_offset', 'offset must be a non-negative integer.');
    }
    offset = parsed;
  }

  try {
    return c.json(
      listMessages(c.get('agent').accountId, {
        folder,
        q: (c.req.query('q') ?? '').trim().slice(0, MAX_QUERY_LENGTH),
        tag,
        limit,
        offset,
      }),
    );
  } catch (error) {
    return failure(c, error);
  }
});

agentRoutes.get('/messages/:id', requireScope('read'), async c => {
  const id = c.req.param('id');
  if (!id) return fail(c, 400, 'invalid_request', 'A message id is required.');
  try {
    const message = await getMessageDetail(c.get('agent').accountId, id);
    if (!message) return fail(c, 404, 'not_found', 'No such message in this account.');
    return c.json(message);
  } catch (error) {
    return failure(c, error);
  }
});

agentRoutes.get('/threads/:threadId', requireScope('read'), c => {
  const requested = c.req.param('threadId');
  if (!requested) return fail(c, 400, 'invalid_request', 'A thread id is required.');
  try {
    const thread = getThread(c.get('agent').accountId, requested);
    if (!thread) return fail(c, 404, 'not_found', 'No such thread in this account.');
    return c.json(thread);
  } catch (error) {
    return failure(c, error);
  }
});

// ---------------------------------------------------------------------------
// Attachments (scope read)
//
// Metadata first, then one payload as JSON base64. The payload cap is the
// reader's 8 MiB decoded limit; above it the answer is `413
// attachment_too_large` (the web app's `?download=1` raw stream is session-only).
// ---------------------------------------------------------------------------

/** Agent API attachment metadata list. */
agentRoutes.get('/messages/:id/attachments', requireScope('read'), async c => {
  const id = c.req.param('id');
  if (!id) return fail(c, 400, 'invalid_request', 'A message id is required.');
  try {
    const result = await listAgentAttachments(id, c.get('agent').accountId);
    if (!result.ok) return fail(c, 404, 'not_found', 'No such message in this account.');
    return c.json({
      messageId: result.messageId,
      items: result.attachments,
      count: result.attachments.length,
    });
  } catch (error) {
    return failure(c, error);
  }
});

/** One attachment: metadata + standard base64 of the decoded bytes. */
agentRoutes.get('/messages/:id/attachments/:index', requireScope('read'), async c => {
  const id = c.req.param('id');
  if (!id) return fail(c, 400, 'invalid_request', 'A message id is required.');
  const rawIndex = c.req.param('index');
  if (!/^\d{1,6}$/.test(rawIndex)) {
    return fail(c, 404, 'attachment_not_found', 'index must be a non-negative integer.');
  }

  try {
    const result = await readAgentAttachment(id, Number(rawIndex), c.get('agent').accountId, c.env);
    if (result.ok) {
      return c.json({
        messageId: result.messageId,
        index: result.attachment.info.index,
        filename: result.attachment.info.filename,
        mimeType: result.attachment.info.mimeType,
        size: result.attachment.info.size,
        sha256: result.attachment.info.sha256,
        disposition: result.attachment.info.disposition,
        contentBase64: result.attachment.contentBase64,
      });
    }
    switch (result.error) {
      case 'not_found':
        return fail(c, 404, 'not_found', 'No such message in this account.');
      case 'attachment_not_found':
        return fail(
          c,
          404,
          'attachment_not_found',
          'This message has no attachment at that index.',
        );
      case 'attachment_too_large':
        return c.json(
          {
            error: 'attachment_too_large',
            message: `This attachment is ${result.size ?? 'larger than the limit of'} bytes; the agent API serves at most ${MAX_AGENT_ATTACHMENT_BYTES} bytes (8 MiB) of decoded content per download.`,
            ...(result.filename ? {filename: result.filename} : {}),
            ...(typeof result.size === 'number' ? {size: result.size} : {}),
            maxSize: MAX_AGENT_ATTACHMENT_BYTES,
          },
          413,
        );
      default:
        return fail(
          c,
          422,
          'attachment_parse_failed',
          'The stored MIME could not be parsed to read this attachment.',
        );
    }
  } catch (error) {
    return failure(c, error);
  }
});


// ---------------------------------------------------------------------------
// Send + reply (scope send)
//
// Both accept the composer's inline attachment shape:
//
//   attachments: [{filename, mimeType, contentBase64}]
//
// with the composer's limits — 10 files, 5 MiB decoded total — enforced by the
// shared `normalizeAttachments()` (400 for a malformed list, 413 above the
// caps). After `sendMail()`/`sendReply()` store the Sent copy, the same
// `persistOutgoingAttachments()` helper the web composer uses writes the blobs
// to the content-addressed store and links them to the Sent row, so the reader
// and `GET /messages/:id/attachments` can serve them without re-parsing MIME.
// ---------------------------------------------------------------------------

agentRoutes.post('/reply', requireScope('send'), async c => {
  const parsed = await readBody(c, MAX_MAIL_BODY_BYTES);
  if (!parsed.ok) return parsed.response;
  const {body} = parsed;

  const messageId = stringField(body, 'messageId');
  if (messageId === null || messageId.trim().length === 0) {
    return fail(c, 400, 'invalid_request', '"messageId" must be a non-empty string.');
  }
  const text = stringField(body, 'text');
  if (text === null || text.trim().length === 0) {
    return fail(c, 400, 'invalid_request', '"text" must be a non-empty string.');
  }
  const html = optionalStringField(body, 'html');
  if (html === null) {
    return fail(c, 400, 'invalid_request', '"html" must be a string when present.');
  }

  const agent = c.get('agent');
  try {
    // Same shape/limits as the web composer; throws 400/413 before any sending.
    const attachments = normalizeAttachments(body.attachments);

    const source = await replySource(agent.accountId, messageId);
    if (!source) return fail(c, 404, 'not_found', 'No such message in this account.');
    const result = await sendReply({
      accountId: agent.accountId,
      fromAddress: agent.email,
      source,
      text,
      ...(html && html.length > 0 ? {html} : {}),
      ...(attachments.length > 0 ? {attachments} : {}),
    });

    // Link the outgoing parts to the stored Sent row (best effort, like the
    // composer: the Sent copy's raw MIME stays canonical if the store fails).
    if (attachments.length > 0) {
      try {
        await persistOutgoingAttachments(result.id, agent.accountId, attachments, c.env);
      } catch (error) {
        console.error('[agent] reply attachments not linked, Sent copy kept as raw MIME:', error);
      }
    }

    return c.json({...result, attachmentCount: attachments.length});
  } catch (error) {
    return failure(c, error);
  }
});

agentRoutes.post('/send', requireScope('send'), async c => {
  const parsed = await readBody(c, MAX_MAIL_BODY_BYTES);
  if (!parsed.ok) return parsed.response;
  const {body} = parsed;

  const to = stringField(body, 'to');
  const subject = stringField(body, 'subject');
  const text = stringField(body, 'text');
  if (to === null || to.trim().length === 0) {
    return fail(c, 400, 'invalid_request', '"to" must be a non-empty string.');
  }
  if (subject === null) {
    return fail(c, 400, 'invalid_request', '"subject" must be a string.');
  }
  if (text === null) {
    return fail(c, 400, 'invalid_request', '"text" must be a string.');
  }
  const cc = optionalStringField(body, 'cc');
  const bcc = optionalStringField(body, 'bcc');
  const html = optionalStringField(body, 'html');
  if (cc === null || bcc === null || html === null) {
    return fail(
      c,
      400,
      'invalid_request',
      '"cc", "bcc" and "html" must be strings when present.',
    );
  }

  try {
    // Same validation the composer's endpoint runs before touching the provider.
    parseRecipients(to, 'to');
    if (cc !== undefined && cc.trim().length > 0) parseRecipients(cc, 'cc');
    if (bcc !== undefined && bcc.trim().length > 0) parseRecipients(bcc, 'bcc');
    // Same attachment shape and limits as the composer (400 malformed / 413 caps).
    const attachments = normalizeAttachments(body.attachments);

    const agent = c.get('agent');
    const result = await sendMail(
      {
        to,
        ...(cc && cc.trim().length > 0 ? {cc} : {}),
        ...(bcc && bcc.trim().length > 0 ? {bcc} : {}),
        subject,
        text,
        ...(html && html.length > 0 ? {html} : {}),
        ...(attachments.length > 0 ? {attachments} : {}),
      },
      {accountId: agent.accountId, fromAddress: agent.email},
    );

    // Store + link the outgoing parts on the Sent copy (best effort, like the
    // composer: the Sent copy's raw MIME stays canonical if the store fails).
    if (attachments.length > 0) {
      try {
        await persistOutgoingAttachments(result.id, agent.accountId, attachments, c.env);
      } catch (error) {
        console.error('[agent] outgoing attachments not linked, Sent copy kept as raw MIME:', error);
      }
    }

    return c.json({
      provider: result.provider,
      id: result.id,
      messageId: result.messageId ?? null,
      attachmentCount: attachments.length,
    });
  } catch (error) {
    return failure(c, error);
  }
});

// ---------------------------------------------------------------------------
// Flags + move
// ---------------------------------------------------------------------------

agentRoutes.post('/messages/:id/flags', requireScope('send'), async c => {
  const parsed = await readBody(c);
  if (!parsed.ok) return parsed.response;
  const {body} = parsed;

  const seen = body.seen;
  const flagged = body.flagged;
  const hasSeen = typeof seen === 'boolean';
  const hasFlagged = typeof flagged === 'boolean';
  if (!hasSeen && !hasFlagged) {
    return fail(c, 400, 'invalid_request', 'Send at least one of "seen" or "flagged" as a boolean.');
  }

  const id = c.req.param('id');
  if (!id) return fail(c, 400, 'invalid_request', 'A message id is required.');
  try {
    // The write helpers are the same ones the web reader uses.
    const updated = setFlags(c.get('agent').accountId, id, {
      ...(hasSeen ? {seen: seen as boolean} : {}),
      ...(hasFlagged ? {flagged: flagged as boolean} : {}),
    });
    if (!updated) return fail(c, 404, 'not_found', 'No such message in this account.');
    return c.json({ok: true, id: updated.id, seen: !updated.unread, flagged: updated.flagged});
  } catch (error) {
    return failure(c, error);
  }
});

agentRoutes.post('/messages/:id/move', requireScope('send'), async c => {
  const parsed = await readBody(c);
  if (!parsed.ok) return parsed.response;
  const {body} = parsed;

  const rawFolder = stringField(body, 'folder');
  if (rawFolder === null || rawFolder.trim().length === 0) {
    return fail(c, 400, 'invalid_request', '"folder" must be a non-empty string.');
  }
  const folder = normalizeFolder(rawFolder);
  if (!folder || folder === 'starred') {
    return fail(
      c,
      400,
      'invalid_folder',
      'folder must be one of: inbox, sent, drafts, archive, spam, trash.',
    );
  }

  const id = c.req.param('id');
  if (!id) return fail(c, 400, 'invalid_request', 'A message id is required.');
  try {
    const moved = moveToFolder(c.get('agent').accountId, id, folder as FolderKey);
    if (!moved) return fail(c, 404, 'not_found', 'No such message in this account.');
    return c.json({ok: true, id: moved.id, folder: moved.folder});
  } catch (error) {
    return failure(c, error);
  }
});

// ---------------------------------------------------------------------------
// Delete (Trash by default, permanent only with scope `delete`)
// ---------------------------------------------------------------------------

/**
 * `?permanent` parser: `1`/`true` drops the row, `0`/`false`/absent keeps the
 * default Trash move, anything else is a 400. Returning `null` means invalid.
 */
function permanentFlag(c: Context<AgentEnv>): boolean | null {
  const raw = c.req.query('permanent');
  if (raw === undefined) return false;
  const value = raw.trim().toLowerCase();
  if (value === '' || value === '0' || value === 'false') return false;
  if (value === '1' || value === 'true') return true;
  return null;
}

agentRoutes.delete('/messages/:id', async c => {
  const id = c.req.param('id');
  if (!id) return fail(c, 400, 'invalid_request', 'A message id is required.');

  const permanent = permanentFlag(c);
  if (permanent === null) {
    return fail(c, 400, 'invalid_permanent', 'permanent must be 1 or 0.');
  }
  const agent = c.get('agent');

  if (permanent) {
    // The destructive path: only a token explicitly granted `delete` may do it.
    if (!hasScope(agent.scopes, 'delete')) return insufficientScopeResponse(c, 'delete');
    try {
      const deleted = permanentDeleteMessage(agent.accountId, id);
      if (!deleted) return fail(c, 404, 'not_found', 'No such message in this account.');
      return c.json({ok: true, id, deleted: true});
    } catch (error) {
      return failure(c, error);
    }
  }

  // Default behaviour stays the web app's: move to Trash, never drop the row.
  if (!hasScope(agent.scopes, 'send')) return insufficientScopeResponse(c, 'send');
  try {
    const trashed = deleteToTrash(agent.accountId, id);
    if (!trashed) return fail(c, 404, 'not_found', 'No such message in this account.');
    return c.json({ok: true, id: trashed.id, folder: trashed.folder, deleted: false});
  } catch (error) {
    return failure(c, error);
  }
});

// ---------------------------------------------------------------------------
// Calendar
// ---------------------------------------------------------------------------

/** Reads an optional ISO-8601 bound; 'invalid' marks a malformed value. */
function instant(value: string | undefined): number | undefined | 'invalid' {
  if (value === undefined || value.length === 0) return undefined;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : 'invalid';
}

agentRoutes.get('/calendar/events', requireScope('calendar'), c => {
  const from = instant(c.req.query('from'));
  const to = instant(c.req.query('to'));
  if (from === 'invalid' || to === 'invalid') {
    return fail(c, 400, 'invalid_range', 'from and to must be ISO-8601 instants.');
  }
  const now = Date.now();
  const start = from ?? now - DEFAULT_PAST_MS;
  const end = to ?? now + DEFAULT_FUTURE_MS;
  if (end <= start) {
    return fail(c, 400, 'invalid_range', 'from must be before to.');
  }
  if (end - start > MAX_FEED_SPAN_MS) {
    return fail(c, 400, 'invalid_range', 'The window is too large (maximum 10 years).');
  }
  try {
    const items = listOccurrences(c.get('agent').accountId, start, end).map(toApiOccurrence);
    return c.json({items});
  } catch (error) {
    return failure(c, error);
  }
});

// ---------------------------------------------------------------------------
// Calendar writes (scope `calendar.write`)
//
// Same store functions and the same validation rules as the session calendar
// API, so an agent-created event is indistinguishable from a UI-created one and
// appears in GET /api/agent/calendar/events, the web calendar and the ICS feed.
// ---------------------------------------------------------------------------

/** POST /api/agent/calendar/events — create an event or a recurring series. */
agentRoutes.post('/calendar/events', requireScope('calendar.write'), async c => {
  const parsed = await readBody(c);
  if (!parsed.ok) return parsed.response;

  const input = parseEventCreate(parsed.body);
  if (!input.ok) return fail(c, 400, input.error, input.message);

  try {
    const row = createEvent(c.get('agent').accountId, input.value);
    return c.json(toApiEvent(row), 201);
  } catch (error) {
    return failure(c, error);
  }
});

/** PATCH /api/agent/calendar/events/:id — partial update of an event/series. */
agentRoutes.patch('/calendar/events/:id', requireScope('calendar.write'), async c => {
  const id = c.req.param('id');
  if (!id) return fail(c, 400, 'invalid_request', 'An event id is required.');
  const accountId = c.get('agent').accountId;

  try {
    const existing = getEvent(accountId, id);
    if (!existing) return fail(c, 404, 'not_found', 'No such event in this account.');

    const parsed = await readBody(c);
    if (!parsed.ok) return parsed.response;
    const validated = parseEventPatch(parsed.body, existing);
    if (!validated.ok) return fail(c, 400, validated.error, validated.message);
    const patch = validated.value;

    const previousStart = existing.starts_at;
    const updated = updateEvent(accountId, id, patch);
    if (!updated) return fail(c, 404, 'not_found', 'No such event in this account.');

    // Keep detached occurrence overrides meaningful after a whole-series edit:
    // shift them with the series start, drop them when the rule changed. Same
    // semantics as PATCH /api/calendar/events/:id.
    if (patch.startsAt !== undefined && patch.startsAt !== previousStart) {
      shiftOverrides(id, patch.startsAt - previousStart);
    }
    if (patch.rrule !== undefined) clearOverrides(id);

    return c.json(toApiEvent(updated));
  } catch (error) {
    return failure(c, error);
  }
});

/** DELETE /api/agent/calendar/events/:id — a master deletes its whole series. */
agentRoutes.delete('/calendar/events/:id', requireScope('calendar.write'), c => {
  const id = c.req.param('id');
  if (!id) return fail(c, 400, 'invalid_request', 'An event id is required.');
  try {
    const deleted = deleteEvent(c.get('agent').accountId, id);
    if (!deleted) return fail(c, 404, 'not_found', 'No such event in this account.');
    return c.json({ok: true, id, deleted: true});
  } catch (error) {
    return failure(c, error);
  }
});
