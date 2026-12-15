/**
 * Pure formatting helpers for form submissions: humanized field labels, the
 * notification email (text + HTML), the quoted-original block used by replies,
 * and list previews.
 *
 * Kept separate from `store.ts` / routes so the exact same strings are used by
 * the public notification, the admin reply endpoint and the UI (the submission
 * detail returns `reply_quote` built here).
 */

import {escapeHtml} from '../mail/send/identity.js';

/** One flat form field as submitted (insertion order preserved). */
export interface FieldEntry {
  key: string;
  value: string;
}

/** Humanizes a payload key: `full_name` -> `Full name`, `phoneNumber` -> `Phone Number`. */
export function humanizeKey(key: string): string {
  const spaced = key
    .replace(/[_\-.]+/g, ' ')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/\s+/g, ' ')
    .trim();
  if (spaced.length === 0) return key;
  return spaced
    .split(' ')
    .map(word => word.charAt(0).toUpperCase() + word.slice(1).toLowerCase())
    .join(' ');
}

/** `Label: value` for plain text (multi-line values stay as submitted). */
export function formatFieldLines(fields: readonly FieldEntry[]): string {
  return fields.map(field => `${humanizeKey(field.key)}: ${field.value}`).join('\n');
}

/** `2026-12-15 22:45 UTC` — stable, locale-independent timestamp for emails. */
export function formatUtc(ts: number): string {
  const date = new Date(ts);
  const pad = (value: number): string => String(value).padStart(2, '0');
  return (
    `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())} ` +
    `${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())} UTC`
  );
}

/** `Ana Popescu <ana@example.com>` / `ana@example.com` / `(no email)`. */
export function formatVisitor(name: string | null, email: string | null): string {
  const cleanName = (name ?? '').trim();
  const cleanEmail = (email ?? '').trim();
  if (cleanName.length > 0 && cleanEmail.length > 0) return `${cleanName} <${cleanEmail}>`;
  if (cleanEmail.length > 0) return cleanEmail;
  if (cleanName.length > 0) return cleanName;
  return '(no email)';
}

/** Subject of the notification email sent to the form's recipient. */
export function notificationSubject(formName: string, visitorEmail: string): string {
  return `New form submission: ${formName} — ${visitorEmail}`;
}

export interface NotificationInput {
  formName: string;
  visitorName: string | null;
  visitorEmail: string | null;
  fields: readonly FieldEntry[];
  createdAt: number;
  ip: string | null;
  origin: string | null;
}

/**
 * Plain-text notification body: header, all fields as `Label: value`, a
 * separator with metadata, and a hint that replying reaches the visitor
 * (Reply-To is set to the visitor's address).
 */
export function buildNotificationText(input: NotificationInput): string {
  const visitor = formatVisitor(input.visitorName, input.visitorEmail);
  const lines: string[] = [];
  lines.push(`New submission for "${input.formName}" from ${visitor}.`);
  lines.push('');
  lines.push(formatFieldLines(input.fields));
  lines.push('');
  lines.push('--');
  lines.push(`Submitted: ${formatUtc(input.createdAt)}`);
  lines.push(`Form: ${input.formName}`);
  if (input.ip) lines.push(`IP: ${input.ip}`);
  if (input.origin) lines.push(`Origin: ${input.origin}`);
  if (input.visitorEmail) {
    lines.push('');
    lines.push(`Reply to this email to answer ${visitor} directly.`);
  }
  return lines.join('\n');
}

/** Inline-styled HTML notification; the branding footer is appended by sendMail. */
export function buildNotificationHtml(input: NotificationInput): string {
  const visitor = formatVisitor(input.visitorName, input.visitorEmail);
  const visitorHtml = input.visitorEmail
    ? `<a href="mailto:${escapeHtml(input.visitorEmail)}" style="color:#0074E2;text-decoration:none;">${escapeHtml(visitor)}</a>`
    : escapeHtml(visitor);

  const rows = input.fields
    .map(field => {
      const valueHtml = escapeHtml(field.value).replace(/\r?\n/g, '<br>');
      return (
        `<tr>` +
        `<td style="padding:8px 14px 8px 0;vertical-align:top;white-space:nowrap;color:#5C5C5C;font-weight:600;font-size:13px;width:150px;">${escapeHtml(humanizeKey(field.key))}</td>` +
        `<td style="padding:8px 0;vertical-align:top;border-bottom:1px solid #F0F0F1;font-size:13.5px;color:#141414;word-break:break-word;">${valueHtml || '<span style="color:#C4C4C9;">—</span>'}</td>` +
        `</tr>`
      );
    })
    .join('');

  const metaParts = [`Submitted ${escapeHtml(formatUtc(input.createdAt))}`];
  if (input.ip) metaParts.push(`IP ${escapeHtml(input.ip)}`);
  if (input.origin) metaParts.push(`Origin ${escapeHtml(input.origin)}`);

  const replyHint = input.visitorEmail
    ? `<p style="margin:16px 0 0;font-size:13.5px;line-height:1.6;color:#141414;">Reply to this email to answer ${visitorHtml} directly.</p>`
    : '';

  return (
    `<div style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif;font-size:14px;line-height:1.6;color:#141414;">` +
    `<p style="margin:0 0 14px;">New submission for <b>${escapeHtml(input.formName)}</b> from ${visitorHtml}.</p>` +
    `<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="width:100%;max-width:680px;border-collapse:collapse;">${rows}</table>` +
    `<p style="margin:14px 0 0;color:#8A8A8E;font-size:12px;line-height:1.6;">${metaParts.join(' · ')}</p>` +
    `${replyHint}` +
    `</div>`
  );
}

export interface QuoteInput {
  formName: string;
  visitorName: string | null;
  visitorEmail: string | null;
  createdAt: number;
  fields: readonly FieldEntry[];
}

/**
 * Canonical quoted-original block used in replies (and returned to the UI as
 * `reply_quote`). The UI prefills the reply box with `\n\n---\n` + this block;
 * the reply endpoint appends the exact same block when the caller left it out.
 */
export function buildQuote(input: QuoteInput): string {
  const lines: string[] = [
    `Original form submission — ${input.formName}`,
    `From: ${formatVisitor(input.visitorName, input.visitorEmail)}`,
    `Submitted: ${formatUtc(input.createdAt)}`,
    '',
    formatFieldLines(input.fields),
  ];
  return lines.join('\n');
}

/** `Re: Contact` (never `Re: Re: Contact` if a form name already starts with it). */
export function replySubject(formName: string): string {
  const trimmed = formName.trim() || 'Form submission';
  return /^re\s*:/i.test(trimmed) ? trimmed : `Re: ${trimmed}`;
}

export type ComposeReplyResult =
  | {ok: true; text: string}
  | {ok: false; error: 'empty_reply'; message: string};

/**
 * Combines the admin's reply text with the quoted original.
 *
 * - The reply text above the quote must not be empty (a quote-only body is
 *   rejected: the UI prefills the quote, so clicking Send without typing must
 *   not mail the visitor their own submission).
 * - If the text already contains the canonical quote block, it is kept once;
 *   otherwise `\n\n---\n<quote>` is appended.
 */
export function composeReplyText(replyText: string, quote: string): ComposeReplyResult {
  const normalized = replyText.replace(/\r\n?/g, '\n').trim();
  if (normalized.length === 0) {
    return {ok: false, error: 'empty_reply', message: 'Reply text is required.'};
  }
  const hasQuote = normalized.includes(quote);
  // Strip the quote and any `---` separator lines the prefill puts above it so
  // "Send without typing" cannot mail the visitor their own submission.
  const body = hasQuote
    ? normalized
        .replace(quote, '')
        .split('\n')
        .filter(line => line.trim() !== '---')
        .join('\n')
        .trim()
    : normalized;
  if (body.length === 0) {
    return {
      ok: false,
      error: 'empty_reply',
      message: 'Write your reply above the quoted original before sending.',
    };
  }
  return {ok: true, text: hasQuote ? normalized : `${normalized}\n\n---\n${quote}`};
}

/**
 * HTML counterpart: when the caller supplied HTML, make sure the quoted
 * original is present (appends an escaped `<pre>` block when missing).
 */
export function ensureQuoteHtml(html: string, quote: string): string {
  const escaped = escapeHtml(quote);
  if (html.includes(escaped)) return html;
  const block =
    `<div style="margin-top:18px;color:#8A8A8E;font-size:12px;">---</div>` +
    `<pre style="margin:8px 0 0;padding:0;white-space:pre-wrap;word-break:break-word;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12px;line-height:1.6;color:#5C5C5C;">${escaped}</pre>`;
  return `${html}\n${block}`;
}

/**
 * One-line preview for the submissions list: a message-like field when there is
 * one, otherwise the remaining field values joined; whitespace collapsed, 160
 * characters.
 */
export function buildPreview(fields: readonly FieldEntry[], visitorEmail: string | null): string {
  const preferred = [
    'message',
    'mesaj',
    'comments',
    'comment',
    'body',
    'details',
    'notes',
    'text',
    'description',
    'subject',
    'subiect',
  ];
  const byKey = new Map(fields.map(field => [field.key.toLowerCase(), field.value]));
  let source = '';
  for (const key of preferred) {
    const value = byKey.get(key);
    if (value && value.trim().length > 0) {
      source = value;
      break;
    }
  }
  if (source.length === 0) {
    const email = (visitorEmail ?? '').trim().toLowerCase();
    const rest = fields
      .filter(field => field.value.trim().length > 0 && field.value.trim().toLowerCase() !== email)
      .map(field => `${humanizeKey(field.key)}: ${field.value}`);
    source = rest.join(' · ');
  }
  if (source.length === 0) source = visitorEmail ?? '';
  const collapsed = source.replace(/\s+/g, ' ').trim();
  return collapsed.length > 160 ? `${collapsed.slice(0, 157).trimEnd()}…` : collapsed;
}
