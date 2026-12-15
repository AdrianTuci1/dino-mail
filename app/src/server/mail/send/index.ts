/**
 * Outbound mail through a provider the operator picks.
 *
 * - `resend`: Resend HTTP API (no SMTP, works from anywhere).
 * - `smtp`:   any SMTP relay (Postmark, SES, Mailgun, local Postfix...).
 * - `local`:  dev only — save the message in the Sent mailbox, no network.
 *
 * Settings come from the SQLite `send_config` row first (see config-store.ts),
 * then from the environment (SEND_PROVIDER / RESEND_API_KEY / SMTP_URL /
 * MAIL_FROM), then from the seeded account. A Sent copy is always stored so
 * the app and IMAP see what was sent.
 *
 * Attachments travel inline as base64 ({filename, mimeType, contentBase64}):
 * Resend and nodemailer understand that shape directly, and the local/Sent copy
 * is serialized as real multipart MIME by mime.ts so IMAP clients can read the
 * attachment back from BODY[]. Caps: 10 files, 5 MB decoded total.
 *
 * Sender identity (From display name + signature/footer) is resolved per sending
 * account by `resolveIdentityForSend()` and applied by `prepareOutgoing()` before
 * any provider call or Sent copy — see identity.ts and docs/send.md. With no
 * identity configured the message is byte-for-byte what it was before.
 *
 * `replyTo` is additive and off by default: when set, it becomes Resend's
 * `reply_to`, nodemailer's `replyTo` and a `Reply-To` header in the stored raw
 * MIME. Existing callers that omit it are unchanged (forms use it so replying to
 * the notification reaches the visitor; see server/forms/ and docs/forms.md).
 *
 * `headers` is the second additive extension: an optional map of custom headers
 * (forms set `X-DinoMail-Form-Tag` / `X-DinoMail-Form` / `X-DinoMail-Form-Group`
 * so ingest can file notifications under Mail → Categories). It becomes
 * Resend's `headers`, nodemailer's `headers`, and real headers in the stored
 * Sent raw MIME. Sanitised by `sanitizeCustomHeaders` (RFC 5322 names,
 * reserved routing headers refused, CR/LF flattened); omitted/empty = byte-for-
 * byte unchanged.
 */

import nodemailer from 'nodemailer';
import {dkimTransportOptions} from '../dkim.js';
import {db, defaultAccount, ensureMailbox, nextUid} from '../db.js';
import {randomUUID} from 'node:crypto';
import {SendApiError} from './errors.js';
import {
  assertAttachmentLimits,
  type OutgoingAttachment,
} from './attachments.js';
import {
  maskSecret,
  maskUrlCredentials,
  providerConfigured,
  resolveSendConfig,
  type ResolvedSendConfig,
  type SendProvider,
} from './config-store.js';
import {buildRawMessage, customHeadersObject} from './mime.js';
import {sendResendEmail} from './resend.js';
import {normalizeHtml} from '../html.js';
import {
  prepareOutgoing,
  resolveIdentityForSend,
  type PreparedOutgoing,
} from './identity.js';

export type {OutgoingAttachment} from './attachments.js';

export interface Outgoing {
  to: string;
  cc?: string;
  bcc?: string;
  /**
   * Optional Reply-To address (e.g. the visitor of a form submission). When
   * omitted, no Reply-To is sent and the message is exactly as before.
   */
  replyTo?: string;
  /**
   * Optional custom headers (e.g. form notification tags). Omitted/empty means
   * no custom header is sent anywhere; reserved headers (From/To/Subject/...)
   * are dropped by the sanitiser.
   */
  headers?: Record<string, string>;
  subject: string;
  text: string;
  html?: string;
  attachments?: OutgoingAttachment[];
}

export interface SendResult {
  provider: SendProvider;
  id: string;
  messageId?: string;
}

/** Splits a comma/semicolon separated address list, dropping empty entries. */
function splitRecipients(value: string): string[] {
  return value
    .split(/[,;]/)
    .map(part => part.trim())
    .filter(part => part.length > 0);
}

/** Practical address check: one @, no whitespace, no list separators. */
const ADDRESS = /^[^\s@,;]+@[^\s@,;]+$/;

/**
 * Validates a To/Cc/Bcc field submitted by the compose UI.
 *
 * Returns the individual addresses (providers want a list), or throws a 400
 * naming the offending field/address. Used by send-routes.ts before any work.
 */
export function parseRecipients(value: string, field: 'to' | 'cc' | 'bcc'): string[] {
  const addresses = splitRecipients(value);
  if (addresses.length === 0) {
    throw new SendApiError(
      400,
      'invalid_recipient',
      `"${field}" must contain at least one email address.`,
    );
  }
  for (const address of addresses) {
    if (address.length > 320 || !ADDRESS.test(address)) {
      throw new SendApiError(
        400,
        'invalid_recipient',
        `"${address}" in "${field}" is not a valid email address.`,
      );
    }
  }
  return addresses;
}

/**
 * Stores a copy in the Sent mailbox so the app and IMAP see it.
 *
 * The stored raw is a complete MIME message (see mime.ts), which is what makes
 * attachments readable back through IMAP BODY[] and the reader's attachment API.
 */
function storeSentCopy(
  prepared: PreparedOutgoing<Outgoing>,
  accountId = defaultAccount.id,
): {id: string; messageId: string} {
  const message = prepared.message;
  const from = prepared.fromAddress;
  const mailboxId = ensureMailbox(accountId, 'Sent', 'sent');
  const id = randomUUID();
  const domain = from.split('@')[1] ?? 'localhost';
  const messageId = `<${id}@${domain}>`;
  const to = splitRecipients(message.to);
  const cc = message.cc ? splitRecipients(message.cc) : [];
  // The HTML part after branding (signature/logo footer included) is what the
  // reader renders for this Sent copy; plain-text sends store the '' sentinel.
  const html = normalizeHtml(message.html);

  const raw = buildRawMessage({
    from,
    ...(prepared.fromName ? {fromName: prepared.fromName} : {}),
    to,
    cc,
    ...(message.replyTo ? {replyTo: message.replyTo} : {}),
    ...(message.headers ? {headers: message.headers} : {}),
    subject: message.subject,
    text: message.text,
    ...(message.html ? {html: message.html} : {}),
    attachments: message.attachments ?? [],
    messageId,
  });

  const uid = nextUid(mailboxId);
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
    prepared.fromName || 'Me',
    from,
    JSON.stringify([...to, ...cc]),
    message.subject,
    message.text.replace(/\s+/g, ' ').slice(0, 160),
    message.text,
    html,
    raw,
    Buffer.byteLength(raw),
    Date.now(),
  );

  return {id, messageId};
}

function missingCredentials(config: ResolvedSendConfig): string | null {
  if (config.provider === 'resend' && !config.resend_api_key) {
    return 'Resend is selected but no API key is configured. Add one under Admin → Sending.';
  }
  if (config.provider === 'smtp' && !config.smtp_url) {
    return 'SMTP is selected but no relay URL is configured. Add one under Admin → Sending.';
  }
  return null;
}

async function sendViaResend(
  prepared: PreparedOutgoing<Outgoing>,
  config: ResolvedSendConfig,
  accountId?: string,
): Promise<SendResult> {
  if (!config.resend_api_key) throw new Error(missingCredentials(config) ?? 'Resend API key missing');
  const message = prepared.message;
  const customHeaders = customHeadersObject(message.headers);

  const data = await sendResendEmail(config.resend_api_key, {
    from: prepared.from,
    to: splitRecipients(message.to),
    ...(message.cc ? {cc: splitRecipients(message.cc)} : {}),
    ...(message.bcc ? {bcc: splitRecipients(message.bcc)} : {}),
    subject: message.subject,
    text: message.text,
    ...(message.html ? {html: message.html} : {}),
    ...(message.replyTo ? {reply_to: message.replyTo} : {}),
    ...(Object.keys(customHeaders).length > 0 ? {headers: customHeaders} : {}),
    ...(message.attachments && message.attachments.length > 0
      ? {
          attachments: message.attachments.map(attachment => ({
            filename: attachment.filename,
            content: attachment.contentBase64,
            // Resend derives the type from the filename when omitted; send the
            // normalized type so an invite.ics goes out as text/calendar, not a
            // guess. The SMTP/local paths already carry mimeType (mime.ts).
            content_type: attachment.mimeType,
          })),
        }
      : {}),
  });

  const stored = storeSentCopy(prepared, accountId);
  return {provider: 'resend', id: stored.id, ...(data.id ? {messageId: data.id} : {})};
}

async function sendViaSmtp(
  prepared: PreparedOutgoing<Outgoing>,
  config: ResolvedSendConfig,
  accountId?: string,
): Promise<SendResult> {
  if (!config.smtp_url) throw new Error(missingCredentials(config) ?? 'SMTP_URL is not set');
  const message = prepared.message;
  const customHeaders = customHeadersObject(message.headers);

  const transport = nodemailer.createTransport(config.smtp_url);
  const dkim = dkimTransportOptions();
  const info = await transport.sendMail({
    from: prepared.from,
    to: splitRecipients(message.to),
    ...(message.cc ? {cc: splitRecipients(message.cc)} : {}),
    ...(message.bcc ? {bcc: splitRecipients(message.bcc)} : {}),
    subject: message.subject,
    text: message.text,
    ...(message.html ? {html: message.html} : {}),
    ...(message.replyTo ? {replyTo: message.replyTo} : {}),
    ...(Object.keys(customHeaders).length > 0 ? {headers: customHeaders} : {}),
    ...(message.attachments && message.attachments.length > 0
      ? {
          attachments: message.attachments.map(attachment => ({
            filename: attachment.filename,
            content: Buffer.from(attachment.contentBase64, 'base64'),
            contentType: attachment.mimeType,
          })),
        }
      : {}),
    ...(dkim ? {dkim} : {}),
  });

  const stored = storeSentCopy(prepared, accountId);
  return {provider: 'smtp', id: stored.id, ...(info.messageId ? {messageId: info.messageId} : {})};
}

function sendLocal(
  prepared: PreparedOutgoing<Outgoing>,
  config: ResolvedSendConfig,
  accountId?: string,
): SendResult {
  const stored = storeSentCopy(prepared, accountId);
  return {provider: 'local', id: stored.id, messageId: stored.messageId};
}

export interface SendIdentity {
  /** Account that owns the Sent copy and the From address. */
  accountId?: string;
  /** From address override (the acting account's email). */
  fromAddress?: string;
}

export async function sendMail(message: Outgoing, identity: SendIdentity = {}): Promise<SendResult> {
  // Defence in depth: the HTTP route normalizes first, but every caller gets
  // the same 10 files / 5 MB rule here too.
  assertAttachmentLimits(message.attachments ?? []);

  const base = resolveSendConfig();
  const config = identity.fromAddress ? {...base, from_address: identity.fromAddress} : base;
  // The sending account's branding: From display name + signature/footer. Every
  // outbound path that funnels through sendMail gets it, and the Sent copy keeps
  // exactly what was sent (raw MIME + body_text + from_name).
  const branding = resolveIdentityForSend(identity.accountId, config.from_address);
  const prepared = prepareOutgoing(message, branding);
  switch (config.provider) {
    case 'resend':
      return sendViaResend(prepared, config, identity.accountId);
    case 'smtp':
      return sendViaSmtp(prepared, config, identity.accountId);
    default:
      return sendLocal(prepared, config, identity.accountId);
  }
}

export interface SendStatus {
  /** Effective provider: stored value, else env, else `local`. */
  provider: SendProvider;
  /**
   * True only when an external provider has the credentials it needs. `local`
   * always reports `false`: the app can send, but nothing leaves the machine.
   */
  configured: boolean;
  /** True when the chosen provider can hand off a message (local is always ready). */
  ready: boolean;
  from: string;
  domain: string;
  detail: string;
  provider_source: ResolvedSendConfig['provider_source'];
  key: {masked: string; last4: string | null} | null;
  key_source: ResolvedSendConfig['key_source'];
  smtp_url: string;
  smtp_url_source: ResolvedSendConfig['smtp_url_source'];
  verified: boolean;
  verified_at: number | null;
}

const PROVIDER_DETAIL: Record<SendProvider, string> = {
  resend: 'Resend HTTP API',
  smtp: 'SMTP relay',
  local: 'local store (dev only)',
};

export function sendStatus(): SendStatus {
  const config = resolveSendConfig();
  const missing = missingCredentials(config);
  const configured = config.provider !== 'local' && providerConfigured(config);
  let detail = PROVIDER_DETAIL[config.provider];
  if (missing) detail = `${detail} — not configured`;
  else if (config.provider === 'local') detail = `${detail} — no outbound provider configured`;

  return {
    provider: config.provider,
    configured,
    ready: missing === null,
    from: config.from_address,
    domain: config.domain,
    detail,
    provider_source: config.provider_source,
    key:
      config.resend_api_key !== null
        ? {masked: maskSecret(config.resend_api_key), last4: config.resend_api_key.slice(-4)}
        : null,
    key_source: config.key_source,
    smtp_url: maskUrlCredentials(config.smtp_url),
    smtp_url_source: config.smtp_url_source,
    verified: config.verified,
    verified_at: config.verified_at,
  };
}

export interface TestSendResult {
  ok: true;
  provider: SendProvider;
  id: string;
  to: string;
  from: string;
  messageId?: string;
}

/**
 * POST /api/send/test — deliver a one-off message to the account address
 * (or an explicit `to`) with the provider currently selected.
 */
export async function sendTestEmail(to?: string): Promise<TestSendResult> {
  const config = resolveSendConfig();
  const missing = missingCredentials(config);
  if (missing) throw new SendApiError(400, 'not_configured', missing);

  const recipient = (to ?? '').trim() || defaultAccount.email;
  if (!recipient.includes('@')) {
    throw new SendApiError(400, 'invalid_recipient', `"${recipient}" is not a valid email address.`);
  }

  const message: Outgoing = {
    to: recipient,
    subject: 'DinoMail send test',
    text: [
      'This is a test message from DinoMail.',
      '',
      `Provider: ${config.provider}`,
      `From: ${config.from_address}`,
      `Sent at: ${new Date().toISOString()}`,
      '',
      'If you received this, outbound mail is working.',
    ].join('\n'),
  };

  let result: SendResult;
  try {
    result = await sendMail(message);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new SendApiError(502, 'send_failed', `The provider rejected the test message: ${detail}`);
  }

  return {
    ok: true,
    provider: result.provider,
    id: result.id,
    to: recipient,
    from: config.from_address,
    ...(result.messageId ? {messageId: result.messageId} : {}),
  };
}
