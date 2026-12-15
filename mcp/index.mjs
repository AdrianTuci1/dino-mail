#!/usr/bin/env node
/**
 * Dino-Mail MCP server (stdio).
 *
 * Exposes the account-level Dino-Mail Agent API (`/api/agent/*`, bearer `mm_…`) as
 * Model Context Protocol tools so an LLM client (Claude Desktop, Cursor, DSH,
 * any MCP host) can read mail and attachments, reply/send with attachments,
 * flag/move/delete messages, and read and write the calendar.
 *
 * Configuration is environment-only:
 *   MORROW_URL    base URL of the Dino-Mail app   (default http://127.0.0.1:3000)
 *   MORROW_TOKEN  agent token from Settings → Agent access (required)
 *
 * This process talks JSON-RPC over stdio: stdout is the protocol channel, so
 * every diagnostic goes to stderr.
 */

import {McpServer} from '@modelcontextprotocol/sdk/server/mcp.js';
import {StdioServerTransport} from '@modelcontextprotocol/sdk/server/stdio.js';
import {z} from 'zod';

const VERSION = '0.3.0';
const DEFAULT_URL = 'http://127.0.0.1:3000';
const DEFAULT_TIMEOUT_MS = 30_000;

/** Composer limits mirrored here so size mistakes fail before an HTTP round trip. */
const MAX_ATTACHMENT_FILES = 10;
const MAX_ATTACHMENT_TOTAL_BYTES = 5 * 1024 * 1024;

/** Agent API JSON download cap (decoded bytes of one attachment). */
const MAX_ATTACHMENT_DOWNLOAD_BYTES = 8 * 1024 * 1024;

const HELP = `dino-mail-mcp ${VERSION} — MCP server for Dino-Mail mail and calendar (stdio)

Usage:
  MORROW_URL=https://mail.example.com MORROW_TOKEN=mm_… node index.mjs

Environment:
  MORROW_URL    Base URL of the Dino-Mail app (default: ${DEFAULT_URL})
  MORROW_TOKEN  Agent token created in Settings → Agent access (required)

The server speaks JSON-RPC 2.0 over stdin/stdout; logs go to stderr.`;

/** Tools are the only output channel the client sees: stdout must stay clean. */
function log(message) {
  console.error(`[dino-mail-mcp] ${message}`);
}

/** A non-2xx answer from the Agent API, carrying its stable error contract. */
class DinoMailApiError extends Error {
  constructor(status, code, message, body) {
    super(message || code || `HTTP ${status}`);
    this.name = 'DinoMailApiError';
    this.status = status;
    this.code = code || 'unknown_error';
    this.required = typeof body?.required === 'string' ? body.required : undefined;
  }
}

function readConfig() {
  const rawUrl = (process.env.MORROW_URL ?? '').trim() || DEFAULT_URL;
  let baseUrl;
  try {
    baseUrl = new URL(rawUrl).toString().replace(/\/+$/, '');
  } catch {
    throw new Error(`MORROW_URL is not a valid URL: ${rawUrl}`);
  }

  const token = (process.env.MORROW_TOKEN ?? '').trim();
  if (!token) {
    throw new Error(
      [
        'MORROW_TOKEN is not set.',
        'Create a token in the Dino-Mail app under Settings → Agent access, then expose it to this server:',
        '  MORROW_TOKEN=mm_… node index.mjs',
        'Set MORROW_URL too when the app is not on http://127.0.0.1:3000.',
      ].join('\n'),
    );
  }
  if (!token.startsWith('mm_')) {
    log('warning: MORROW_TOKEN does not start with "mm_"; Dino-Mail agent tokens do.');
  }

  const timeoutMs = Number(process.env.MORROW_TIMEOUT_MS ?? DEFAULT_TIMEOUT_MS);
  return {
    baseUrl,
    token,
    timeoutMs: Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : DEFAULT_TIMEOUT_MS,
  };
}

const argv = process.argv.slice(2);
if (argv.includes('--help') || argv.includes('-h')) {
  console.log(HELP);
  process.exit(0);
}
if (argv.includes('--version') || argv.includes('-v')) {
  console.log(VERSION);
  process.exit(0);
}

let config;
try {
  config = readConfig();
} catch (error) {
  console.error(`[dino-mail-mcp] ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
}

/** Calls one Agent API endpoint and returns the parsed JSON body. */
async function api(method, path, {query, body} = {}) {
  const url = new URL(config.baseUrl + path);
  for (const [key, value] of Object.entries(query ?? {})) {
    if (value !== undefined && value !== null && value !== '') {
      url.searchParams.set(key, String(value));
    }
  }

  const headers = {
    authorization: `Bearer ${config.token}`,
    accept: 'application/json',
  };
  if (body !== undefined) headers['content-type'] = 'application/json';

  let response;
  try {
    response = await fetch(url, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(config.timeoutMs),
    });
  } catch (error) {
    const reason = error?.name === 'TimeoutError' ? `timed out after ${config.timeoutMs} ms` : error.message;
    throw new Error(`Could not reach Dino-Mail at ${config.baseUrl}: ${reason}`);
  }

  const text = await response.text();
  let parsed;
  try {
    parsed = text.length > 0 ? JSON.parse(text) : null;
  } catch {
    throw new Error(
      `Dino-Mail returned non-JSON (HTTP ${response.status}) from ${method} ${path}: ${text.slice(0, 200)}`,
    );
  }

  if (!response.ok) {
    throw new DinoMailApiError(
      response.status,
      parsed?.error,
      parsed?.message,
      parsed,
    );
  }
  return parsed;
}

/** Compact JSON text result — one line, no whitespace the model has to read. */
function ok(value) {
  return {content: [{type: 'text', text: JSON.stringify(value)}]};
}

/** Maps Agent API and transport failures onto visible MCP tool errors. */
function fail(error) {
  let text;
  if (error instanceof DinoMailApiError) {
    text = `Dino-Mail API error (HTTP ${error.status}, ${error.code}): ${error.message}`;
    if (error.required) text += ` (this token is missing the "${error.required}" scope)`;
    if (error.status === 429) {
      text += ' — the token rate limit was hit; wait and retry (the Agent API sends Retry-After).';
    }
  } else {
    text = `Dino-Mail MCP error: ${error instanceof Error ? error.message : String(error)}`;
  }
  log(text);
  return {content: [{type: 'text', text}], isError: true};
}

/** Wraps a tool body so thrown API errors become MCP `isError` results. */
function tool(handler) {
  return async (args) => {
    try {
      return ok(await handler(args ?? {}));
    } catch (error) {
      return fail(error);
    }
  };
}

/** URL path segment for an id that may be a UUID or an RFC Message-ID. */
function segment(id) {
  return encodeURIComponent(id);
}

/** Drops `undefined` arguments so optional fields are not sent at all. */
function definedFields(fields) {
  const body = {};
  for (const [key, value] of Object.entries(fields)) {
    if (value !== undefined) body[key] = value;
  }
  return body;
}

const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;

/**
 * Validates the inline attachment arguments and mirrors the Agent API limits
 * (10 files, 5 MiB decoded total) so a mistake is a clear tool error instead of
 * a generic HTTP 413 after uploading megabytes.
 */
function normalizeAttachmentArgs(attachments) {
  if (!attachments || attachments.length === 0) return undefined;
  if (attachments.length > MAX_ATTACHMENT_FILES) {
    throw new Error(
      `Up to ${MAX_ATTACHMENT_FILES} files can be attached to one message (got ${attachments.length}).`,
    );
  }
  const normalized = [];
  let total = 0;
  for (const [index, attachment] of attachments.entries()) {
    const contentBase64 = String(attachment.contentBase64 ?? '').replace(/\s+/g, '');
    if (!BASE64.test(contentBase64) || contentBase64.length % 4 !== 0) {
      throw new Error(`Attachment ${index + 1} ("${attachment.filename}") is not valid base64.`);
    }
    total += Buffer.byteLength(contentBase64, 'base64');
    if (total > MAX_ATTACHMENT_TOTAL_BYTES) {
      throw new Error(
        `Attachments are too large: ${(total / (1024 * 1024)).toFixed(1)} MiB decoded, the limit is 5 MiB (up to 10 files).`,
      );
    }
    normalized.push({
      filename: attachment.filename,
      mimeType: attachment.mimeType ?? 'application/octet-stream',
      contentBase64,
    });
  }
  return normalized;
}

const folderKey = z
  .enum(['inbox', 'sent', 'drafts', 'archive', 'spam', 'trash', 'starred'])
  .describe(
    'Folder key. "starred" is the cross-folder flagged view; items still report their real folder.',
  );

const attachmentSchema = z
  .object({
    filename: z.string().min(1).describe('Display filename, e.g. "report.pdf".'),
    mimeType: z
      .string()
      .optional()
      .describe('MIME type, e.g. "application/pdf". Defaults to application/octet-stream.'),
    contentBase64: z
      .string()
      .min(1)
      .describe('Standard base64 of the file bytes (no data: prefix, no line breaks).'),
  })
  .describe('One attached file.');

const attachmentsSchema = z
  .array(attachmentSchema)
  .optional()
  .describe(
    'Optional files to attach: at most 10, at most 5 MiB of decoded bytes in total. The tool validates both limits itself and returns a clear error instead of sending an oversized message.',
  );

const isoInstant = z
  .string()
  .min(1)
  .describe('ISO-8601 instant, e.g. "2026-12-20T10:00:00Z" (epoch milliseconds are also accepted).');

const dateList = z
  .array(z.string())
  .describe('Dates as "YYYY-MM-DD" or zoned ISO-8601 instants, e.g. ["2026-12-24"].');

const server = new McpServer(
  {name: 'dino-mail', version: VERSION},
  {
    instructions:
      'Dino-Mail is a self-hosted mail and calendar app. These tools act as the signed-in account behind MORROW_TOKEN, limited by that token\'s scopes. ' +
      'Scopes: "read" (mail/folder/attachment reads), "send" (reply, send, flags, move, trash), "calendar" (calendar reads), "calendar.write" (create/update/delete calendar events) and "delete" (permanent message delete). ' +
      'Call whoami first to see which account the token belongs to and which scopes it has; a missing scope surfaces as an MCP tool error (HTTP 403 insufficient_scope). ' +
      'Message ids are UUIDs from search_messages/get_thread, not RFC Message-IDs; thread ids may be a Message-ID like <a@b>. ' +
      'reply_to_message threads automatically (server sets In-Reply-To/References and stores a Sent copy) — never build a reply with send_message. ' +
      'Attachments: get_message lists metadata; get_attachment downloads one part as base64 (agent API cap: 8 MiB decoded per attachment). send_message and reply_to_message accept optional inline attachments (max 10 files / 5 MiB decoded total). ' +
      'delete_message moves a message to Trash by default; permanent=true needs the "delete" scope and is irreversible. ' +
      'Every /api/agent call is rate limited per token (default 60/minute, 1000/hour); on HTTP 429 wait and retry.',
  },
);

// ---------------------------------------------------------------------------
// Account + folders
// ---------------------------------------------------------------------------

server.registerTool(
  'whoami',
  {
    title: 'Who am I',
    description:
      'Return the Dino-Mail account this token acts as (id, email, name) and the token scopes (read, send, calendar, calendar.write, delete). ' +
      'Call this first to confirm the connection works and to see which operations the token is allowed to perform.',
    inputSchema: {},
  },
  tool(() => api('GET', '/api/agent/me')),
);

server.registerTool(
  'list_folders',
  {
    title: 'List folders',
    description:
      'List the account folders with total and unread message counts: inbox, sent, drafts, archive, spam, trash and the cross-folder starred view. ' +
      'Use the key for search_messages/folder and move_message. Requires the "read" scope.',
    inputSchema: {},
  },
  tool(() => api('GET', '/api/agent/folders')),
);

// ---------------------------------------------------------------------------
// Mail reads
// ---------------------------------------------------------------------------

server.registerTool(
  'search_messages',
  {
    title: 'Search messages',
    description:
      'List or search the account mail, newest first. Returns message summaries (id, threadId, from, to, subject, preview, receivedAt in epoch ms, unread, flagged, folder, tags) plus the total number of matches. ' +
      'Filter by folder (default inbox), free text q (searches sender, subject, preview and body, max 500 chars) and/or a plus-addressing tag (tag "news" matches mail sent to you+news@…). ' +
      'Use get_message for the full body of one result and get_attachment to download its files. Requires the "read" scope.',
    inputSchema: {
      folder: folderKey.default('inbox'),
      q: z
        .string()
        .max(500)
        .optional()
        .describe('Free-text search over sender, subject, preview and body (max 500 chars).'),
      tag: z
        .string()
        .optional()
        .describe('Plus-addressing category, e.g. "news" for mail addressed to you+news@your-domain.'),
      limit: z
        .number()
        .int()
        .min(1)
        .max(100)
        .default(25)
        .describe('Maximum number of messages to return (1–100, default 25).'),
      offset: z
        .number()
        .int()
        .min(0)
        .default(0)
        .describe('Number of matching messages to skip (pagination, default 0).'),
    },
  },
  tool(({folder, q, tag, limit, offset}) =>
    api('GET', '/api/agent/messages', {query: {folder, q, tag, limit, offset}}),
  ),
);

server.registerTool(
  'get_message',
  {
    title: 'Get message',
    description:
      'Read one full message: envelope fields, body as plain text and HTML (bodyHtml is null for text-only mail), threading headers (messageId, inReplyTo, references) and attachment metadata (index, filename, mimeType, size, sha256, disposition). ' +
      'Use get_attachment to download an attachment\'s bytes. Does not mark the message as read — use set_flags for that. Requires the "read" scope.',
    inputSchema: {
      messageId: z
        .string()
        .min(1)
        .describe('Message id (UUID) from search_messages, get_thread, a reply/send result or another tool.'),
    },
  },
  tool(({messageId}) => api('GET', `/api/agent/messages/${segment(messageId)}`)),
);

server.registerTool(
  'get_attachment',
  {
    title: 'Get attachment',
    description:
      'Download one attachment of a message: returns {messageId, index, filename, mimeType, size, sha256, disposition, contentBase64} where contentBase64 is the standard base64 of the decoded bytes (decode it to get the file). ' +
      `The Agent API serves at most ${MAX_ATTACHMENT_DOWNLOAD_BYTES} decoded bytes (8 MiB) per attachment; above that the call fails with 413 attachment_too_large — do not attempt to fetch oversized files through MCP. ` +
      'Pass metadataOnly=true to fetch just the descriptor (filename/size/sha256) without the payload. Requires the "read" scope.',
    inputSchema: {
      messageId: z.string().min(1).describe('Message id (UUID).'),
      index: z
        .number()
        .int()
        .min(0)
        .describe('0-based attachment index from get_message attachments[].index (or the list endpoint).'),
      metadataOnly: z
        .boolean()
        .default(false)
        .describe('When true, return only the attachment descriptor and skip the base64 payload (cheap for large files).'),
    },
  },
  tool(async ({messageId, index, metadataOnly}) => {
    if (metadataOnly) {
      const list = await api('GET', `/api/agent/messages/${segment(messageId)}/attachments`);
      const item = (list?.items ?? []).find(entry => entry.index === index);
      if (!item) {
        throw new Error(`Message ${messageId} has no attachment at index ${index}.`);
      }
      return item;
    }
    return api('GET', `/api/agent/messages/${segment(messageId)}/attachments/${index}`);
  }),
);

server.registerTool(
  'get_thread',
  {
    title: 'Get thread',
    description:
      'Read a whole conversation as message summaries ordered oldest first (no bodies). ' +
      'Accepts a thread id, a message id, or an RFC Message-ID from headers.messageId (angle brackets are URL-encoded for you). ' +
      'Use the returned ids with get_message when you need bodies. Requires the "read" scope.',
    inputSchema: {
      threadId: z
        .string()
        .min(1)
        .describe(
          'Thread id (Message-ID of the conversation root, e.g. <orig-1@example.com>), any message id (UUID) or any Message-ID header value.',
        ),
    },
  },
  tool(({threadId}) => api('GET', `/api/agent/threads/${segment(threadId)}`)),
);

// ---------------------------------------------------------------------------
// Writing (scope send)
// ---------------------------------------------------------------------------

server.registerTool(
  'reply_to_message',
  {
    title: 'Reply to message',
    description:
      'Reply to the original sender of a message. The server sets In-Reply-To and References from the original, prefixes "Re: " when needed, keeps the conversation thread and stores the reply in Sent — do not pass headers or a thread id yourself. ' +
      'Attachments are optional (filename, mimeType, contentBase64): at most 10 files and 5 MiB decoded in total; they are included in the outgoing MIME and linked to the Sent copy. ' +
      'Requires the "send" scope. Returns the Sent copy id, its RFC Message-ID and attachmentCount.',
    inputSchema: {
      messageId: z
        .string()
        .min(1)
        .describe('Id of the message being replied to (from search_messages/get_message).'),
      text: z.string().min(1).describe('Plain-text body of the reply.'),
      html: z
        .string()
        .optional()
        .describe('Optional HTML alternative of the same body; the text body is always sent too.'),
      attachments: attachmentsSchema,
    },
  },
  tool(({messageId, text, html, attachments}) => {
    const body = {messageId, text};
    if (html !== undefined) body.html = html;
    const normalized = normalizeAttachmentArgs(attachments);
    if (normalized) body.attachments = normalized;
    return api('POST', '/api/agent/reply', {body});
  }),
);

server.registerTool(
  'send_message',
  {
    title: 'Send mail',
    description:
      'Compose and send a new message through the same provider pipeline as the web composer (local/Resend/SMTP) and store a Sent copy. ' +
      'For replying to an existing message use reply_to_message instead, so threading headers are set for you. ' +
      'Attachments are optional (filename, mimeType, contentBase64): at most 10 files and 5 MiB decoded in total; they are included in the outgoing MIME and linked to the Sent copy. ' +
      'Requires the "send" scope. Returns provider, the Sent copy id, its RFC Message-ID and attachmentCount.',
    inputSchema: {
      to: z
        .string()
        .min(1)
        .describe('Primary recipients, comma-separated addresses, e.g. "jane@example.com, joe@example.com".'),
      cc: z.string().optional().describe('Cc recipients, comma-separated addresses.'),
      bcc: z.string().optional().describe('Bcc recipients, comma-separated addresses.'),
      subject: z.string().describe('Subject line.'),
      text: z.string().min(1).describe('Plain-text body.'),
      html: z.string().optional().describe('Optional HTML body; the text body is always sent too.'),
      attachments: attachmentsSchema,
    },
  },
  tool(({to, cc, bcc, subject, text, html, attachments}) => {
    const body = {to, subject, text};
    if (cc !== undefined) body.cc = cc;
    if (bcc !== undefined) body.bcc = bcc;
    if (html !== undefined) body.html = html;
    const normalized = normalizeAttachmentArgs(attachments);
    if (normalized) body.attachments = normalized;
    return api('POST', '/api/agent/send', {body});
  }),
);

server.registerTool(
  'set_flags',
  {
    title: 'Set message flags',
    description:
      'Set the read (seen) and/or flagged state of one message. Pass at least one of seen or flagged. ' +
      'Requires the "send" scope.',
    inputSchema: {
      messageId: z.string().min(1).describe('Message id (UUID).'),
      seen: z.boolean().optional().describe('true marks the message read, false unread.'),
      flagged: z.boolean().optional().describe('true stars the message, false removes the star.'),
    },
  },
  tool(({messageId, seen, flagged}) => {
    if (seen === undefined && flagged === undefined) {
      throw new Error('set_flags needs at least one of "seen" or "flagged".');
    }
    const body = {};
    if (seen !== undefined) body.seen = seen;
    if (flagged !== undefined) body.flagged = flagged;
    return api('POST', `/api/agent/messages/${segment(messageId)}/flags`, {body});
  }),
);

server.registerTool(
  'move_message',
  {
    title: 'Move message',
    description:
      'Move one message copy to another folder: inbox, sent, drafts, archive, spam or trash. The copy gets a fresh per-folder UID, exactly like the web app. ' +
      'Use delete_message for a delete (it moves to Trash, or drops the message permanently with the "delete" scope). Requires the "send" scope.',
    inputSchema: {
      messageId: z.string().min(1).describe('Message id (UUID).'),
      folder: z
        .enum(['inbox', 'sent', 'drafts', 'archive', 'spam', 'trash'])
        .describe('Destination folder. Use "archive" to file, "spam" to report, "trash" to delete.'),
    },
  },
  tool(({messageId, folder}) =>
    api('POST', `/api/agent/messages/${segment(messageId)}/move`, {body: {folder}}),
  ),
);

server.registerTool(
  'delete_message',
  {
    title: 'Delete message',
    description:
      'Delete one message. By default (permanent=false) the copy is moved to Trash, which needs the "send" scope and is reversible. ' +
      'With permanent=true the message row and its side rows are removed irreversibly; that needs a token with the explicit "delete" scope (otherwise the call fails with 403 insufficient_scope). ' +
      'Content-addressed attachment blobs are shared/deduplicated and are not deleted. Treat permanent=true as destructive: confirm with the user first.',
    inputSchema: {
      messageId: z.string().min(1).describe('Message id (UUID).'),
      permanent: z
        .boolean()
        .default(false)
        .describe('false (default) moves the message to Trash; true permanently deletes it and requires the "delete" scope.'),
    },
  },
  tool(({messageId, permanent}) =>
    api('DELETE', `/api/agent/messages/${segment(messageId)}`, {
      query: permanent ? {permanent: 1} : {permanent: 0},
    }),
  ),
);

// ---------------------------------------------------------------------------
// Calendar reads (scope calendar)
// ---------------------------------------------------------------------------

server.registerTool(
  'list_calendar_events',
  {
    title: 'List calendar events',
    description:
      'Read the account calendar. Recurring events are expanded into occurrences and detached occurrence overrides are applied. ' +
      'Each item carries startsAt/endsAt (ISO-8601 UTC), occurrenceStart, allDay, timezone, location, title, description and the rrule. ' +
      'Defaults to the last year and the next two years; the window must be at most 10 years. Requires the "calendar" scope.',
    inputSchema: {
      from: z
        .string()
        .optional()
        .describe('Window start as an ISO-8601 instant, e.g. "2026-12-01T00:00:00Z". Defaults to now − 365 days.'),
      to: z
        .string()
        .optional()
        .describe('Window end as an ISO-8601 instant, e.g. "2027-01-01T00:00:00Z". Defaults to now + 730 days.'),
    },
  },
  tool(({from, to}) => api('GET', '/api/agent/calendar/events', {query: {from, to}})),
);

// ---------------------------------------------------------------------------
// Calendar writes (scope calendar.write)
//
// Events created here are ordinary rows in the same store as the web calendar,
// so they appear in the app, the ICS feed and list_calendar_events.
// ---------------------------------------------------------------------------

server.registerTool(
  'create_event',
  {
    title: 'Create calendar event',
    description:
      'Create a calendar event or a recurring series. Required: title, startsAt, endsAt. Optional: description, location, timezone (IANA, default Europe/Bucharest), allDay, rrule (e.g. "FREQ=WEEKLY;BYDAY=FR;COUNT=4") and exdates/rdates. ' +
      'Times are ISO-8601 instants; all-day events are stored date-only. The event appears in the web calendar and the ICS feed immediately. ' +
      'Requires the "calendar.write" scope. Returns the created event (id, uid, startsAt/endsAt, rrule, …).',
    inputSchema: {
      title: z.string().min(1).max(200).describe('Event title (max 200 chars).'),
      startsAt: isoInstant,
      endsAt: z.string().min(1).describe('End instant; must be after startsAt.'),
      description: z.string().max(4000).optional().describe('Free-text description (max 4000 chars).'),
      location: z.string().max(500).optional().describe('Location text (max 500 chars).'),
      timezone: z.string().optional().describe('IANA timezone id, e.g. "Europe/Bucharest".'),
      allDay: z.boolean().optional().describe('true for an all-day event (stored date-only).'),
      rrule: z
        .string()
        .optional()
        .describe('Recurrence rule for a series, e.g. "FREQ=WEEKLY;BYDAY=FR;COUNT=4"; omit for a one-off event.'),
      exdates: dateList.optional(),
      rdates: dateList.optional(),
    },
  },
  tool(fields =>
    api('POST', '/api/agent/calendar/events', {body: definedFields(fields)}),
  ),
);

server.registerTool(
  'update_event',
  {
    title: 'Update calendar event',
    description:
      'Partially update one calendar event/series by id. Send only the fields to change: title, startsAt, endsAt, description, location, timezone, allDay, rrule and exdates/rdates. ' +
      'Pass null for description/location/rrule to clear them; sending rrule:null also clears exdates/rdates unless new lists are sent in the same call. Moving a series start shifts detached occurrence overrides, changing the rule drops them — same semantics as the web calendar. ' +
      'Requires the "calendar.write" scope. Returns the updated event.',
    inputSchema: {
      eventId: z.string().min(1).describe('Event id (UUID) from list_calendar_events/create_event.'),
      title: z.string().min(1).max(200).optional().describe('New title (max 200 chars).'),
      startsAt: isoInstant.optional(),
      endsAt: z.string().min(1).optional().describe('New end instant; must be after startsAt.'),
      description: z
        .string()
        .max(4000)
        .nullable()
        .optional()
        .describe('New description; null clears it.'),
      location: z.string().max(500).nullable().optional().describe('New location; null clears it.'),
      timezone: z.string().optional().describe('IANA timezone id.'),
      allDay: z.boolean().optional().describe('true for an all-day event.'),
      rrule: z
        .string()
        .nullable()
        .optional()
        .describe('New recurrence rule, or null to make the event a one-off.'),
      exdates: dateList.optional(),
      rdates: dateList.optional(),
    },
  },
  tool(({eventId, ...fields}) =>
    api('PATCH', `/api/agent/calendar/events/${segment(eventId)}`, {body: definedFields(fields)}),
  ),
);

server.registerTool(
  'delete_event',
  {
    title: 'Delete calendar event',
    description:
      'Delete one calendar event. Deleting a recurring series master deletes the whole series (and its detached occurrence overrides); there is no per-occurrence delete in this API. ' +
      'Requires the "calendar.write" scope. Returns {ok:true, id, deleted:true}.',
    inputSchema: {
      eventId: z.string().min(1).describe('Event id (UUID) from list_calendar_events/create_event.'),
    },
  },
  tool(({eventId}) => api('DELETE', `/api/agent/calendar/events/${segment(eventId)}`)),
);

// ---------------------------------------------------------------------------
// Startup
// ---------------------------------------------------------------------------

async function main() {
  log(`v${VERSION} → ${config.baseUrl} (token ${config.token.slice(0, 7)}…)`);
  const transport = new StdioServerTransport();
  await server.connect(transport);
  log('stdio transport ready');
}

main().catch((error) => {
  console.error(`[dino-mail-mcp] fatal: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
});
