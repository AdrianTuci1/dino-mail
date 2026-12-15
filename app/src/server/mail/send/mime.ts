/**
 * MIME builder for outbound mail.
 *
 * The providers (Resend/nodemailer) build their own wire format, but the Sent
 * copy we store in SQLite is ours: it has to be a real RFC 5322 message so the
 * reader and IMAP clients can parse it back (BODY[], BODYSTRUCTURE, attachment
 * download). That is why this module exists instead of the old one-line
 * `From/To/Subject` string.
 *
 * Shape (always CRLF, always base64 or quoted-printable, never raw 8bit):
 *
 *   text only                     text/plain
 *   text + html                   multipart/alternative
 *   text + attachments            multipart/mixed
 *                                    text/plain
 *                                    attachment*
 *   text + html + attachments     multipart/mixed
 *                                    multipart/alternative (text, html)
 *                                    attachment*
 *
 * Bcc is intentionally NOT written into the stored headers: it is envelope
 * information, and a Sent copy that keeps Bcc would leak the blind recipients
 * to anyone reading the message. The provider call still receives `bcc`.
 *
 * Custom headers (`RawMessageInput.headers`, from `Outgoing.headers`) are
 * written after the standard headers for every path that serializes MIME, so
 * the Sent copy keeps them. Names/values are sanitised by
 * `sanitizeCustomHeaders`: header names must be RFC 5322 field names, reserved
 * routing/threading headers are dropped, and CR/LF is flattened so a value can
 * never inject a header.
 */

import {randomUUID} from 'node:crypto';
import type {OutgoingAttachment} from './attachments.js';

const CRLF = '\r\n';
/** Soft line length used by quoted-printable/base64 (RFC 2045 says max 76). */
const MAX_LINE = 76;

/** Everything needed to serialize one message. */
export interface RawMessageInput {
  /** From address, e.g. `you@example.com`; a pre-formatted display name passes through. */
  from: string;
  /**
   * Optional From display name (e.g. `Staticlabs`). When set, the header becomes
   * `Name <from>` with a quoted-string / RFC 2047 encoded name; when absent the
   * `from` value is written exactly as before (plain address stays untouched).
   */
  fromName?: string;
  to: readonly string[];
  cc?: readonly string[];
  /**
   * Optional Reply-To header value (one address or a comma-separated list).
   * Omitted from the MIME entirely when unset.
   */
  replyTo?: string;
  subject: string;
  text: string;
  html?: string;
  attachments?: readonly OutgoingAttachment[];
  /** Message-ID header value, including angle brackets. */
  messageId: string;
  date?: Date;
  /** Optional custom headers (e.g. `X-DinoMail-Form-Tag`); sanitised before use. */
  headers?: Record<string, string>;
}

/** At most this many custom headers travel on one message. */
export const MAX_CUSTOM_HEADERS = 20;
/** Longest custom header value written/sent; longer values are truncated. */
export const MAX_CUSTOM_HEADER_VALUE = 1000;

/** RFC 5322 field-name (one or more printable ASCII chars, no colon/space). */
const CUSTOM_HEADER_NAME = /^[A-Za-z0-9!#$%&'*+\-.^_`{|}~]+$/;

/**
 * Headers the MIME builder / providers already own. A custom header may never
 * override them (a typo or hostile caller cannot rewrite From/To/Reply-To/
 * Subject/threading/DKIM/MIME structure).
 */
const RESERVED_CUSTOM_HEADERS = new Set([
  'from',
  'sender',
  'to',
  'cc',
  'bcc',
  'subject',
  'reply-to',
  'message-id',
  'in-reply-to',
  'references',
  'date',
  'mime-version',
  'content-type',
  'content-transfer-encoding',
  'content-disposition',
  'return-path',
  'received',
  'dkim-signature',
]);

export interface CustomHeader {
  name: string;
  value: string;
}

/**
 * Validates/normalises custom headers for a provider payload or the stored raw
 * MIME. Never throws: invalid names, reserved headers, non-string/empty values
 * and duplicates (first wins, case-insensitive) are dropped, CR/LF/TAB in
 * values is flattened to spaces, values are capped at 1000 chars and at most 20
 * headers are kept. Input order is preserved.
 */
export function sanitizeCustomHeaders(
  input: Record<string, string> | undefined | null,
): CustomHeader[] {
  if (!input || typeof input !== 'object') return [];
  const out: CustomHeader[] = [];
  const seen = new Set<string>();
  for (const [rawName, rawValue] of Object.entries(input)) {
    if (out.length >= MAX_CUSTOM_HEADERS) break;
    if (typeof rawValue !== 'string') continue;
    const name = String(rawName).trim();
    if (name.length === 0 || name.length > 78 || !CUSTOM_HEADER_NAME.test(name)) continue;
    const lower = name.toLowerCase();
    if (RESERVED_CUSTOM_HEADERS.has(lower) || seen.has(lower)) continue;
    const value = rawValue.replace(/[\r\n\t]+/g, ' ').trim().slice(0, MAX_CUSTOM_HEADER_VALUE);
    if (value.length === 0) continue;
    seen.add(lower);
    out.push({name, value});
  }
  return out;
}

/** Custom headers as a plain object for provider payloads (Resend/nodemailer). */
export function customHeadersObject(input: Record<string, string> | undefined | null): Record<string, string> {
  return Object.fromEntries(sanitizeCustomHeaders(input).map(header => [header.name, header.value]));
}

function makeBoundary(kind: string): string {
  return `----=_DinoMail_${kind}_${randomUUID().replace(/-/g, '')}`;
}

/** One header value: newlines are flattened so a subject cannot inject headers. */
function headerValue(value: string): string {
  return value.replace(/[\r\n]+/g, ' ').trim();
}

/** RFC 2047 encoding for a header value that is not plain ASCII. */
export function encodeHeaderValue(value: string): string {
  const clean = headerValue(value);
  if (/^[\x20-\x7e]*$/.test(clean)) return clean;
  // Split on character (not byte) boundaries, because each encoded word must
  // decode to valid UTF-8 on its own — splitting mid-character corrupts it.
  // 33 UTF-8 bytes -> 44 base64 chars, and 10 + 44 + 2 stays under the 75-char
  // encoded-word limit; the linear whitespace between words is ignored.
  const maxBytes = 33;
  const words: string[] = [];
  let current = '';
  for (const char of clean) {
    const candidate = current + char;
    if (Buffer.byteLength(candidate, 'utf8') > maxBytes) {
      if (current.length > 0) words.push(current);
      current = char;
    } else {
      current = candidate;
    }
  }
  if (current.length > 0) words.push(current);
  return words.map(word => `=?UTF-8?B?${Buffer.from(word, 'utf8').toString('base64')}?=`).join(' ');
}

/**
 * RFC 5322 atom characters allowed unquoted in a display name phrase. A name
 * made only of these (plus single spaces between words) can be written bare;
 * anything else — commas, dots, quotes, `@`, `<>`… — must be a quoted-string.
 */
const ATOM = "A-Za-z0-9!#$%&'*+\\-/=?^_`{|}~";
const PHRASE = new RegExp(`^[${ATOM}]+(?: [${ATOM}]+)*$`);

/** Flattens newlines/tabs and trims, so a display name can never inject a header. */
function cleanDisplayName(name: string): string {
  return name.replace(/[\r\n\t]+/g, ' ').replace(/\s{2,}/g, ' ').trim();
}

/** Bare when it is a valid phrase; otherwise a quoted-string with `\` and `"` escaped. */
function quoteDisplayName(name: string): string {
  if (PHRASE.test(name)) return name;
  return `"${name.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

/**
 * From value for JSON provider payloads (Resend / nodemailer).
 *
 * UTF-8 display names are kept as-is — both providers parse the mailbox and
 * encode the name themselves — and specials get a quoted-string so the address
 * still parses. Returns the plain address when no display name is configured.
 */
export function formatFrom(displayName: string | null | undefined, address: string): string {
  const name = cleanDisplayName(displayName ?? '');
  const cleanAddress = headerValue(address);
  if (name.length === 0) return cleanAddress;
  return `${quoteDisplayName(name)} <${cleanAddress}>`;
}

/**
 * From header value for the raw MIME we store (and IMAP serves).
 *
 * ASCII names are written bare or as a quoted-string; non-ASCII names are RFC
 * 2047 encoded-word(s) so the header stays pure ASCII (the stored raw is TEXT).
 * Only the display name is encoded — the `<address>` must stay literal for the
 * address parser to find it.
 */
export function formatFromHeader(displayName: string | null | undefined, address: string): string {
  const name = cleanDisplayName(displayName ?? '');
  const cleanAddress = headerValue(address);
  if (name.length === 0) return encodeHeaderValue(cleanAddress);
  const encoded = /^[\x20-\x7e]*$/.test(name) ? quoteDisplayName(name) : encodeHeaderValue(name);
  return `${encoded} <${cleanAddress}>`;
}

/** ASCII fallback used inside quoted MIME parameters. */
function asciiParam(value: string): string {
  return value.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
}

/** RFC 5987 percent-encoding for `filename*` / `name*`. */
function extendedParam(value: string): string {
  return encodeURIComponent(value).replace(/['()*]/g, ch =>
    `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

/** `filename="ascii"; filename*=UTF-8''…` — used for Content-Disposition. */
function dispositionFilename(filename: string): string {
  return `filename="${asciiParam(filename)}"; filename*=UTF-8''${extendedParam(filename)}`;
}

/** `name="ascii"` plus `name*` when the filename is not ASCII. */
function contentTypeName(filename: string): string {
  const ascii = asciiParam(filename);
  if (/^[\x20-\x7e]*$/.test(filename)) return `name="${ascii}"`;
  return `name="${ascii}"; name*=UTF-8''${extendedParam(filename)}`;
}

/** RFC 5322 date (`Wed, 09 Dec 2026 03:00:00 +0000`), not `toUTCString`'s GMT. */
function rfc5322Date(date: Date): string {
  const days = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const pad = (value: number): string => String(value).padStart(2, '0');
  return `${days[date.getUTCDay()]}, ${pad(date.getUTCDate())} ${months[date.getUTCMonth()]} ${date.getUTCFullYear()} ${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())}:${pad(date.getUTCSeconds())} +0000`;
}

/**
 * `Reply-To` header value: newlines/tabs flattened (never a header injection),
 * RFC 2047 encoded when non-ASCII, and long comma-separated lists folded at
 * commas onto continuation lines (RFC 5322 FWS). A single address stays on one
 * line; addresses are never split mid-token.
 */
export function replyToHeader(value: string): string {
  const clean = headerValue(value);
  if (!/^[\x20-\x7e]*$/.test(clean)) return encodeHeaderValue(clean);
  if (clean.length <= 78 || !clean.includes(',')) return clean;
  return clean
    .split(',')
    .map(part => part.trim())
    .filter(part => part.length > 0)
    .join(',\r\n ');
}

/** Encodes trailing whitespace, which would otherwise be lost/stripped. */
function encodeTrailingWhitespace(line: string): string {
  if (line.endsWith(' ')) return `${line.slice(0, -1)}=20`;
  if (line.endsWith('\t')) return `${line.slice(0, -1)}=09`;
  return line;
}

/**
 * Quoted-printable body encoding (RFC 2045 6.7).
 *
 * - keeps printable ASCII readable, escapes `=`;
 * - encodes everything outside printable ASCII as UTF-8 `=XX` (so the stored
 *   raw string stays pure ASCII, which matters because `messages.raw` is TEXT);
 * - hard-wraps with soft line breaks, never splitting an `=XX` token;
 * - encodes trailing whitespace at the end of each logical line.
 */
export function quotedPrintable(text: string): string {
  const normalized = text.replace(/\r\n?/g, '\n');
  const logicalLines = normalized.split('\n');
  return (
    logicalLines
      .map(line => {
        const tokens: string[] = [];
        for (const char of line) {
          const code = char.codePointAt(0) ?? 0;
          if (char === '=') {
            tokens.push('=3D');
          } else if (char === ' ' || char === '\t') {
            tokens.push(char);
          } else if (code >= 33 && code <= 126) {
            tokens.push(char);
          } else {
            for (const byte of Buffer.from(char, 'utf8')) {
              tokens.push(`=${byte.toString(16).toUpperCase().padStart(2, '0')}`);
            }
          }
        }

        // Wrap into physical lines of at most 75 content chars, joined by `=`.
        const segments: string[] = [];
        let current = '';
        for (const token of tokens) {
          if (current.length + token.length > MAX_LINE - 1) {
            segments.push(encodeTrailingWhitespace(current));
            current = '';
          }
          current += token;
        }
        segments.push(encodeTrailingWhitespace(current));
        return segments.join(`=${CRLF}`);
      })
      .join(CRLF) + CRLF
  );
}

/** Base64 body with 76-char lines. */
function base64Body(contentBase64: string): string {
  const lines: string[] = [];
  for (let index = 0; index < contentBase64.length; index += MAX_LINE) {
    lines.push(contentBase64.slice(index, index + MAX_LINE));
  }
  return lines.join(CRLF) + CRLF;
}

function textPart(text: string): string {
  return [
    'Content-Type: text/plain; charset=utf-8',
    'Content-Transfer-Encoding: quoted-printable',
    '',
    quotedPrintable(text),
  ].join(CRLF);
}

function htmlPart(html: string): string {
  return [
    'Content-Type: text/html; charset=utf-8',
    'Content-Transfer-Encoding: quoted-printable',
    '',
    quotedPrintable(html),
  ].join(CRLF);
}

function attachmentPart(attachment: OutgoingAttachment): string {
  return [
    `Content-Type: ${attachment.mimeType}; ${contentTypeName(attachment.filename)}`,
    'Content-Transfer-Encoding: base64',
    `Content-Disposition: attachment; ${dispositionFilename(attachment.filename)}`,
    '',
    base64Body(attachment.contentBase64),
  ].join(CRLF);
}

/** Joins pre-rendered parts under one boundary, closing with `--boundary--`. */
function multipartBody(boundary: string, parts: readonly string[]): string {
  return parts.map(part => `--${boundary}${CRLF}${part}`).join(CRLF) + CRLF + `--${boundary}--`;
}

function alternativePart(text: string, html: string): string {
  const boundary = makeBoundary('alt');
  return [
    `Content-Type: multipart/alternative; boundary="${boundary}"`,
    '',
    multipartBody(boundary, [textPart(text), htmlPart(html)]),
  ].join(CRLF);
}

/**
 * Serializes a complete message, header block included. The result is what gets
 * stored in `messages.raw` (CRLF, ASCII, blank line between headers and body).
 */
export function buildRawMessage(input: RawMessageInput): string {
  const attachments = input.attachments ?? [];
  const html = input.html && input.html.length > 0 ? input.html : undefined;
  const customHeaders = sanitizeCustomHeaders(input.headers);
  const headers: string[] = [
    `From: ${input.fromName ? formatFromHeader(input.fromName, input.from) : encodeHeaderValue(input.from)}`,
    `To: ${headerValue(input.to.join(', '))}`,
    ...(input.cc && input.cc.length > 0 ? [`Cc: ${headerValue(input.cc.join(', '))}`] : []),
    ...(input.replyTo && headerValue(input.replyTo).length > 0
      ? [`Reply-To: ${replyToHeader(input.replyTo)}`]
      : []),
    `Subject: ${encodeHeaderValue(input.subject)}`,
    `Message-ID: ${input.messageId}`,
    `Date: ${rfc5322Date(input.date ?? new Date())}`,
    ...customHeaders.map(header => `${header.name}: ${header.value}`),
    'MIME-Version: 1.0',
  ];

  let body: string;
  if (attachments.length > 0) {
    const boundary = makeBoundary('mixed');
    headers.push(`Content-Type: multipart/mixed; boundary="${boundary}"`);
    const parts: string[] = [];
    if (html) {
      parts.push(alternativePart(input.text, html));
    } else {
      parts.push(textPart(input.text));
    }
    for (const attachment of attachments) parts.push(attachmentPart(attachment));
    body = multipartBody(boundary, parts);
  } else if (html) {
    const boundary = makeBoundary('alternative');
    headers.push(`Content-Type: multipart/alternative; boundary="${boundary}"`);
    body = multipartBody(boundary, [textPart(input.text), htmlPart(html)]);
  } else {
    headers.push('Content-Type: text/plain; charset=utf-8');
    headers.push('Content-Transfer-Encoding: quoted-printable');
    body = quotedPrintable(input.text);
  }

  const ending = body.endsWith(CRLF) ? '' : CRLF;
  return `${headers.join(CRLF)}${CRLF}${CRLF}${body}${ending}`;
}
