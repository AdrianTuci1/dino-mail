/**
 * RFC 3501 ENVELOPE construction from a parsed MIME message.
 *
 * The envelope mirrors the RFC 822 headers; when the stored raw message is
 * missing or has no headers we fall back to the indexed columns from the DB.
 */

import {findHeader, type MimePart, type ParsedMessage} from './mime.js';

export interface EnvelopeFallback {
  fromName?: string | null;
  fromEmail?: string | null;
  to?: string[];
  subject?: string | null;
  messageId?: string | null;
  inReplyTo?: string | null;
}

interface EnvelopeAddress {
  name: string | null;
  mailbox: string;
  host: string | null;
}

const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function pad(value: number): string {
  return String(value).padStart(2, '0');
}

/** Formats a date as an IMAP date-time, e.g. `Tue, 09 Dec 2026 01:00:00 +0000`. */
export function formatDateTime(date: Date): string {
  return (
    `${DAYS[date.getUTCDay()]}, ${pad(date.getUTCDate())} ${MONTHS[date.getUTCMonth()]} ${date.getUTCFullYear()} ` +
    `${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())}:${pad(date.getUTCSeconds())} +0000`
  );
}

/**
 * INTERNALDATE value, derived from the stored received_at epoch milliseconds.
 *
 * RFC 3501 `date-time` is `dd-Mon-yyyy hh:mm:ss +0000` (e.g.
 * `"15-Dec-2026 23:56:57 +0000"`), NOT the RFC 5322 header form with a weekday
 * and comma. Apple Mail rejects the RFC 5322 form and resets the connection
 * right after the first header FETCH, leaving the inbox empty; ENVELOPE's Date
 * field still uses formatDateTime (RFC 5322) above.
 */
export function formatInternalDate(epochMs: number): string {
  const date = new Date(epochMs);
  return (
    `"${pad(date.getUTCDate())}-${MONTHS[date.getUTCMonth()]}-${date.getUTCFullYear()} ` +
    `${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())}:${pad(date.getUTCSeconds())} +0000"`
  );
}

/** IMAP nstring: NIL or a quoted string. The value must be one line. */
export function imapString(value: string | null | undefined): string {
  if (value === null || value === undefined) return 'NIL';
  const singleLine = value.replace(/\r?\n/g, ' ').replace(/\r/g, ' ');
  return `"${singleLine.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

/** Address header value split on commas that are not inside quotes/brackets. */
function splitAddressList(value: string): string[] {
  const out: string[] = [];
  let current = '';
  let quoted = false;
  let escaped = false;
  let angle = 0;
  let comment = 0;
  for (const ch of value) {
    if (escaped) {
      current += ch;
      escaped = false;
      continue;
    }
    if (quoted && ch === '\\') {
      current += ch;
      escaped = true;
      continue;
    }
    if (ch === '"') {
      quoted = !quoted;
      current += ch;
      continue;
    }
    if (!quoted) {
      if (ch === '<') angle++;
      else if (ch === '>') angle = Math.max(0, angle - 1);
      else if (ch === '(') comment++;
      else if (ch === ')') comment = Math.max(0, comment - 1);
      if (ch === ',' && angle === 0 && comment === 0) {
        out.push(current);
        current = '';
        continue;
      }
    }
    current += ch;
  }
  if (current.trim().length > 0) out.push(current);
  return out;
}

function stripComments(value: string): string {
  let out = '';
  let depth = 0;
  let quoted = false;
  for (const ch of value) {
    if (quoted) {
      out += ch;
      if (ch === '"') quoted = false;
      continue;
    }
    if (ch === '"') {
      quoted = true;
      out += ch;
      continue;
    }
    if (ch === '(') {
      depth++;
      continue;
    }
    if (ch === ')') {
      depth = Math.max(0, depth - 1);
      continue;
    }
    if (depth === 0) out += ch;
  }
  return out;
}

function unquote(value: string): string {
  const trimmed = value.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed.slice(1, -1).replace(/\\(["\\])/g, '$1');
  }
  return trimmed;
}

function splitMailbox(address: string): {mailbox: string; host: string | null} {
  const trimmed = address.trim();
  const at = trimmed.lastIndexOf('@');
  if (at < 0) return {mailbox: trimmed, host: null};
  return {mailbox: trimmed.slice(0, at), host: trimmed.slice(at + 1)};
}

function parseAddressList(value: string): EnvelopeAddress[] {
  const addresses: EnvelopeAddress[] = [];
  for (const chunk of splitAddressList(value)) {
    const cleaned = stripComments(chunk).trim();
    if (cleaned.length === 0) continue;
    const open = cleaned.lastIndexOf('<');
    const close = cleaned.indexOf('>', open + 1);
    if (open >= 0 && close > open) {
      const address = cleaned.slice(open + 1, close).trim();
      const name = unquote(cleaned.slice(0, open).trim());
      const split = splitMailbox(address);
      addresses.push({name: name.length > 0 ? name : null, mailbox: split.mailbox, host: split.host});
      continue;
    }
    // Bare address, or a group name ending with ':'. Group markers are not
    // represented in our address lists.
    if (cleaned.endsWith(':')) continue;
    if (cleaned.includes('@')) {
      const split = splitMailbox(cleaned);
      addresses.push({name: null, mailbox: split.mailbox, host: split.host});
    } else {
      addresses.push({name: null, mailbox: unquote(cleaned), host: null});
    }
  }
  return addresses;
}

function formatAddress(address: EnvelopeAddress): string {
  return `(${imapString(address.name)} NIL ${imapString(address.mailbox)} ${imapString(address.host)})`;
}

function formatAddressList(addresses: EnvelopeAddress[]): string {
  if (addresses.length === 0) return 'NIL';
  return `(${addresses.map(formatAddress).join('')})`;
}

function addressesFromHeader(part: MimePart, name: string): EnvelopeAddress[] {
  const value = findHeader(part, name);
  return value ? parseAddressList(value) : [];
}

function addressesFromFallback(emails: string[]): EnvelopeAddress[] {
  return emails
    .map(email => email.trim())
    .filter(Boolean)
    .map(email => {
      const split = splitMailbox(email);
      return {name: null, mailbox: split.mailbox, host: split.host};
    });
}

function dateValue(part: MimePart): string {
  const raw = findHeader(part, 'date');
  if (raw === undefined || raw.trim().length === 0) return 'NIL';
  const parsed = new Date(raw);
  if (Number.isNaN(parsed.getTime())) return imapString(raw);
  return `"${formatDateTime(parsed)}"`;
}

/** Builds the parenthesized ENVELOPE value. */
export function buildEnvelope(parsed: ParsedMessage, fallback?: EnvelopeFallback): string {
  const part = parsed.root;
  const subject = findHeader(part, 'subject') ?? fallback?.subject ?? null;

  let from = addressesFromHeader(part, 'from');
  if (from.length === 0 && fallback) {
    const email = fallback.fromEmail?.trim() ?? '';
    if (email.length > 0) {
      const split = splitMailbox(email);
      from = [{name: fallback.fromName?.trim() || null, mailbox: split.mailbox, host: split.host}];
    }
  }

  let to = addressesFromHeader(part, 'to');
  if (to.length === 0 && fallback?.to?.length) to = addressesFromFallback(fallback.to);

  const senderHeader = addressesFromHeader(part, 'sender');
  const sender = senderHeader.length > 0 ? senderHeader : from;
  const replyToHeader = addressesFromHeader(part, 'reply-to');
  const replyTo = replyToHeader.length > 0 ? replyToHeader : from;
  const cc = addressesFromHeader(part, 'cc');
  const bcc = addressesFromHeader(part, 'bcc');

  const inReplyTo = findHeader(part, 'in-reply-to') ?? fallback?.inReplyTo ?? null;
  const messageId = findHeader(part, 'message-id') ?? fallback?.messageId ?? null;

  return (
    '(' +
    [
      dateValue(part),
      imapString(subject),
      formatAddressList(from),
      formatAddressList(sender),
      formatAddressList(replyTo),
      formatAddressList(to),
      formatAddressList(cc),
      formatAddressList(bcc),
      imapString(inReplyTo && inReplyTo.length > 0 ? inReplyTo : null),
      imapString(messageId && messageId.length > 0 ? messageId : null),
    ].join(' ') +
    ')'
  );
}
