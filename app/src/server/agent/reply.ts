/**
 * Reply delivery for the agent API.
 *
 * `sendMail` (mail/send/index.ts) is the composer pipeline and is reused by
 * POST /api/agent/send. It deliberately does not accept custom headers, and the
 * agent task scope is read-only for mail/**, so a reply builds its own outbound
 * call here — same provider/config resolution (`resolveSendConfig`: db → env →
 * local), same DKIM signing and the same Sent copy shape — with the two headers
 * that make a reply thread on the receiving side:
 *
 *   In-Reply-To: <message-id of the original>
 *   References:  <...original references...> <message-id of the original>
 *
 * The Sent copy is stored exactly like the composer's (real RFC 5322 MIME in
 * `messages.raw`, a fresh UID in Sent, a Sent copy readable over IMAP and the
 * reader), with the same headers written into `messages.raw` and the
 * `in_reply_to`/`thread_id` columns so the web app groups it in the thread.
 */

import {randomUUID} from 'node:crypto';
import nodemailer from 'nodemailer';
import {dkimTransportOptions} from '../mail/dkim.js';
import {db, ensureMailbox, nextUid} from '../mail/db.js';
import {resolveSendConfig, type SendProvider} from '../mail/send/config-store.js';
import {assertAttachmentLimits, type OutgoingAttachment} from '../mail/send/attachments.js';
import {SendApiError} from '../mail/send/errors.js';
import {prepareOutgoing, resolveIdentityForSend} from '../mail/send/identity.js';
import {buildRawMessage} from '../mail/send/mime.js';
import {normalizeHtml} from '../mail/html.js';
import type {ReplySource} from './messages.js';

/** Result of POST /api/agent/reply. */
export interface ReplyResult {
  /** `messages.id` of the stored Sent copy. */
  id: string;
  /** RFC 5322 Message-ID of the reply (including angle brackets). */
  messageId: string;
}

/** What a reply carries on the wire and into the Sent copy. */
interface Threading {
  inReplyTo: string;
  references: string[];
}

/** Normalizes a Message-ID value so it is always wrapped in angle brackets. */
function normalizeMessageId(value: string | null | undefined): string | null {
  if (!value) return null;
  const trimmed = value.trim();
  if (trimmed.length === 0) return null;
  if (/^<[^>]+>$/.test(trimmed)) return trimmed;
  return `<${trimmed.replace(/^<|>$/g, '')}>`;
}

/**
 * Computes the threading headers of a reply:
 * References = original references + original Message-ID (no duplicates),
 * In-Reply-To = original Message-ID.
 */
function threadingFor(source: ReplySource): Threading | null {
  const original = normalizeMessageId(source.messageId);
  if (!original) return null;
  const references: string[] = [];
  for (const reference of source.references) {
    const normalized = normalizeMessageId(reference);
    if (normalized && !references.includes(normalized)) references.push(normalized);
  }
  const parent = normalizeMessageId(source.inReplyTo);
  if (references.length === 0 && parent && parent !== original) references.push(parent);
  if (!references.includes(original)) references.push(original);
  return {inReplyTo: original, references};
}

/** `Re: subject`, never `Re: Re: subject` (case-insensitive). */
export function replySubject(subject: string): string {
  const trimmed = subject.trim();
  if (trimmed.length === 0) return 'Re: (no subject)';
  return /^re\s*:/i.test(trimmed) ? trimmed : `Re: ${trimmed}`;
}

/** Inserts extra headers at the end of an already-built MIME header block. */
function withThreadingHeaders(raw: string, threading: Threading): string {
  const separator = raw.indexOf('\r\n\r\n');
  if (separator < 0) return raw;
  const head = raw.slice(0, separator);
  const rest = raw.slice(separator);
  const extra = [
    `In-Reply-To: ${threading.inReplyTo}`,
    `References: ${threading.references.join(' ')}`,
  ].join('\r\n');
  return `${head}\r\n${extra}${rest}`;
}

function splitRecipients(value: string): string[] {
  return value
    .split(/[,;]/)
    .map(part => part.trim())
    .filter(part => part.length > 0);
}

/** Stores the Sent copy of the reply. Mirrors mail/send/index.ts storeSentCopy. */
function storeReplyCopy(input: {
  accountId: string;
  from: string;
  /** From display name applied by the sender identity ('' when none). */
  fromName?: string;
  to: string;
  subject: string;
  text: string;
  html?: string;
  attachments?: readonly OutgoingAttachment[];
  messageId: string;
  threading: Threading;
  threadId: string;
}): string {
  const mailboxId = ensureMailbox(input.accountId, 'Sent', 'sent');
  const id = randomUUID();
  const to = splitRecipients(input.to);
  const html = normalizeHtml(input.html);
  const raw = withThreadingHeaders(
    buildRawMessage({
      from: input.from,
      ...(input.fromName ? {fromName: input.fromName} : {}),
      to,
      subject: input.subject,
      text: input.text,
      ...(input.html ? {html: input.html} : {}),
      attachments: input.attachments ?? [],
      messageId: input.messageId,
    }),
    input.threading,
  );
  const uid = nextUid(mailboxId);

  db.prepare(
    `INSERT INTO messages (
       id, account_id, mailbox_id, uid, message_id, thread_id, in_reply_to,
       from_name, from_email, to_json, subject, preview, body_text, body_html, raw, size,
       received_at, seen, flagged
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 0)`,
  ).run(
    id,
    input.accountId,
    mailboxId,
    uid,
    input.messageId,
    input.threadId,
    input.threading.inReplyTo,
    input.fromName || 'Me',
    input.from,
    JSON.stringify(to),
    input.subject,
    input.text.replace(/\s+/g, ' ').trim().slice(0, 160),
    input.text,
    html,
    raw,
    Buffer.byteLength(raw),
    Date.now(),
  );

  return id;
}

interface ResendReplyPayload {
  from: string;
  to: string[];
  subject: string;
  text: string;
  html?: string;
  /** Same inline shape the composer sends to Resend (`content` is base64). */
  attachments?: Array<{filename: string; content: string}>;
  headers: Record<string, string>;
}

/**
 * POST /emails on the Resend HTTP API. The composer's minimal client
 * (mail/send/resend.ts) has no headers field, so the reply call is made here;
 * the payload shape and key handling are the same.
 */
async function sendResend(key: string, payload: ResendReplyPayload): Promise<string | null> {
  let response: Response;
  try {
    response = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${key}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify(payload),
    });
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new SendApiError(502, 'send_failed', `Could not reach Resend: ${detail}`);
  }

  const text = await response.text();
  if (!response.ok) {
    let detail = '';
    try {
      const body = JSON.parse(text) as {message?: unknown; error?: unknown};
      if (typeof body.message === 'string') detail = body.message;
      else if (typeof body.error === 'string') detail = body.error;
    } catch {
      detail = '';
    }
    throw new SendApiError(
      502,
      'send_failed',
      detail.length > 0
        ? `The provider rejected the message: ${detail}`
        : `Resend returned HTTP ${response.status}.`,
    );
  }
  try {
    const body = JSON.parse(text) as {id?: string};
    return body.id ?? null;
  } catch {
    return null;
  }
}

/** Delivers the reply through the configured provider (local stores only). */
async function deliver(
  provider: SendProvider,
  config: ReturnType<typeof resolveSendConfig>,
  input: {
    from: string;
    to: string;
    subject: string;
    text: string;
    html?: string;
    attachments?: readonly OutgoingAttachment[];
  },
  threading: Threading,
): Promise<void> {
  const headers = {
    'In-Reply-To': threading.inReplyTo,
    References: threading.references.join(' '),
  };
  const to = splitRecipients(input.to);

  if (provider === 'resend') {
    if (!config.resend_api_key) {
      throw new SendApiError(
        400,
        'not_configured',
        'Resend is selected but no API key is configured. Add one under Admin → Sending.',
      );
    }
    await sendResend(config.resend_api_key, {
      from: input.from,
      to,
      subject: input.subject,
      text: input.text,
      ...(input.html ? {html: input.html} : {}),
      ...(input.attachments && input.attachments.length > 0
        ? {
            attachments: input.attachments.map(attachment => ({
              filename: attachment.filename,
              content: attachment.contentBase64,
            })),
          }
        : {}),
      headers,
    });
    return;
  }

  if (provider === 'smtp') {
    if (!config.smtp_url) {
      throw new SendApiError(
        400,
        'not_configured',
        'SMTP is selected but no relay URL is configured. Add one under Admin → Sending.',
      );
    }
    const transport = nodemailer.createTransport(config.smtp_url);
    const dkim = dkimTransportOptions();
    await transport.sendMail({
      from: input.from,
      to,
      subject: input.subject,
      text: input.text,
      ...(input.html ? {html: input.html} : {}),
      ...(input.attachments && input.attachments.length > 0
        ? {
            attachments: input.attachments.map(attachment => ({
              filename: attachment.filename,
              content: Buffer.from(attachment.contentBase64, 'base64'),
              contentType: attachment.mimeType,
            })),
          }
        : {}),
      headers,
      ...(dkim ? {dkim} : {}),
    });
    return;
  }

  // local: nothing leaves the machine; the Sent copy below is the whole result.
}

/**
 * Sends a reply to the original sender and stores the Sent copy.
 *
 * Throws SendApiError for a non-repliable original (no sender / no Message-ID)
 * and for provider failures, which the route renders as JSON.
 */
export async function sendReply(input: {
  accountId: string;
  fromAddress: string;
  source: ReplySource;
  text: string;
  html?: string;
  /** Composer-shape attachments; stored/limited exactly like POST /send. */
  attachments?: readonly OutgoingAttachment[];
}): Promise<ReplyResult> {
  const attachments = input.attachments ?? [];
  // Defence in depth: the route normalizes first, every caller gets the same caps.
  assertAttachmentLimits(attachments);
  const threading = threadingFor(input.source);
  if (!threading) {
    throw new SendApiError(
      400,
      'not_repliable',
      'The original message has no Message-ID header, so a threaded reply cannot be built.',
    );
  }
  if (!input.source.fromEmail || !input.source.fromEmail.includes('@')) {
    throw new SendApiError(
      400,
      'not_repliable',
      'The original message has no usable sender address to reply to.',
    );
  }

  const subject = replySubject(input.source.subject);
  const base = resolveSendConfig();
  // Reply as the token's account, like the composer sends as the acting account.
  const config = {...base, from_address: input.fromAddress};
  // Same sender identity as sendMail(): From display name + signature/footer,
  // resolved for the token's account. The agent reply builds its own provider
  // call (threading headers), so it applies the shared helpers explicitly.
  const branding = resolveIdentityForSend(input.accountId, config.from_address);
  const prepared = prepareOutgoing(
    {
      to: input.source.fromEmail,
      subject,
      text: input.text,
      ...(input.html ? {html: input.html} : {}),
      ...(attachments.length > 0 ? {attachments} : {}),
    },
    branding,
  );

  await deliver(
    config.provider,
    config,
    {
      from: prepared.from,
      to: input.source.fromEmail,
      subject,
      text: prepared.message.text,
      ...(prepared.message.html ? {html: prepared.message.html} : {}),
      ...(attachments.length > 0 ? {attachments} : {}),
    },
    threading,
  );

  const id = randomUUID();
  const domain = prepared.fromAddress.split('@')[1] ?? 'localhost';
  const messageId = `<${id}@${domain}>`;
  const storedId = storeReplyCopy({
    accountId: input.accountId,
    from: prepared.fromAddress,
    fromName: prepared.fromName,
    to: input.source.fromEmail,
    subject,
    text: prepared.message.text,
    ...(prepared.message.html ? {html: prepared.message.html} : {}),
    ...(attachments.length > 0 ? {attachments} : {}),
    messageId,
    threading,
    threadId: input.source.threadId ?? threading.inReplyTo,
  });

  return {id: storedId, messageId};
}
