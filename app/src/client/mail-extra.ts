/**
 * Client helpers for the reader extras that do not live in `api.ts`:
 * attachments (parsed on demand server-side) and whole-thread views.
 *
 * Also owns the reply/forward prefill builders, so the UI only has to hand a
 * message to `replyPrefill()` / `forwardPrefill()` and open the composer with
 * the resulting {to, subject, body}. The quote style is plain text with "> "
 * lines, which is what the composer textarea sends.
 */

/** One attachment as listed by GET /api/mail/message/:id/attachments. */
export interface MailAttachmentInfo {
  index: number;
  filename: string;
  mimeType: string;
  size: number;
  disposition: string | null;
  inline: boolean;
  contentId: string | null;
}

/** One message inside a thread (GET /api/mail/thread/:threadId). */
export interface MailThreadMessage {
  id: string;
  threadId: string;
  sender: string;
  email: string;
  to: string[];
  subject: string;
  preview: string;
  body: string;
  time: string;
  receivedAt: number;
  unread: boolean;
  flagged: boolean;
  folder: string;
  attachments: MailAttachmentInfo[];
}

/** Flattened attachment list across all messages of a thread. */
export interface MailThreadAttachment extends MailAttachmentInfo {
  messageId: string;
  subject: string;
  sender: string;
}

export interface MailThread {
  requested: string;
  threadId: string;
  count: number;
  messages: MailThreadMessage[];
  attachments: MailThreadAttachment[];
}

/** What the composer needs to open in reply/forward mode. */
export interface ComposePrefill {
  to: string;
  subject: string;
  body: string;
  /** Heading shown in the composer window (New message / Reply / Forward). */
  title?: string;
}

/** JSON shape of GET .../attachments/:index (small parts only). */
export interface MailAttachmentBase64 {
  messageId: string;
  index: number;
  filename: string;
  type: string;
  size: number;
  contentBase64: string;
}

/** GET /api/mail/thread/:threadId — ordered messages plus flattened attachments. */
export async function fetchThread(threadId: string): Promise<MailThread | null> {
  try {
    const response = await fetch(`/api/mail/thread/${encodeURIComponent(threadId)}`);
    if (!response.ok) return null;
    return (await response.json()) as MailThread;
  } catch {
    return null;
  }
}

/** GET /api/mail/message/:id/attachments — metadata only, no bytes transferred. */
export async function fetchMessageAttachments(messageId: string): Promise<MailAttachmentInfo[] | null> {
  try {
    const response = await fetch(`/api/mail/message/${encodeURIComponent(messageId)}/attachments`);
    if (!response.ok) return null;
    const data = (await response.json()) as {attachments?: MailAttachmentInfo[]};
    return data.attachments ?? null;
  } catch {
    return null;
  }
}

/**
 * Attachment bytes as base64 JSON. Only for small parts: the server answers 413
 * above its JSON limit, in which case this returns null — use the download URL.
 */
export async function fetchAttachmentBase64(
  messageId: string,
  index: number,
): Promise<MailAttachmentBase64 | null> {
  try {
    const response = await fetch(
      `/api/mail/message/${encodeURIComponent(messageId)}/attachments/${index}`,
    );
    if (!response.ok) return null;
    return (await response.json()) as MailAttachmentBase64;
  } catch {
    return null;
  }
}

/**
 * Raw-bytes download URL. A plain <a href download> sends the session cookie, so
 * it works in a real browser without any fetch/Blob plumbing.
 */
export function attachmentDownloadUrl(messageId: string, index: number): string {
  return `/api/mail/message/${encodeURIComponent(messageId)}/attachments/${index}?download=1`;
}

/** Human-readable size for attachment chips. */
export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '—';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** Attachments worth showing as chips (cid: inline images stay out of the way). */
export function visibleAttachments<T extends MailAttachmentInfo>(attachments: readonly T[]): T[] {
  return attachments.filter(attachment => !attachment.inline);
}

function formatDate(timestamp: number): string {
  return new Date(timestamp).toLocaleString('ro-RO');
}

/** Prefixes a header line only once ("Re: Re: x" is a mail crime). */
function withPrefix(prefix: RegExp, replacement: string, subject: string): string {
  return prefix.test(subject) ? subject : `${replacement}${subject}`;
}

/** Quotes a plain-text body with "> " lines, preserving blank lines. */
export function quoteText(text: string): string {
  return text
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map(line => (line.length > 0 ? `> ${line}` : '>'))
    .join('\n');
}

/** "On <date>, <sender> <email> wrote:" followed by the quoted body. */
export function quoteMessage(message: MailThreadMessage): string {
  const from = message.email ? `${message.sender} <${message.email}>` : message.sender;
  return `On ${formatDate(message.receivedAt)}, ${from} wrote:\n${quoteText(
    message.body.trim().length > 0 ? message.body : '(no plain-text body)',
  )}`;
}

/** Reply prefill: To = original sender, Subject = Re: ..., body = quoted message. */
export function replyPrefill(message: MailThreadMessage): ComposePrefill {
  return {
    to: message.email,
    subject: withPrefix(/^re:/i, 'Re: ', message.subject),
    body: `\n\n${quoteMessage(message)}`,
    title: 'Reply',
  };
}

/**
 * Forward prefill: To stays empty (the user picks), Subject = Fwd: ..., body =
 * a plain-text forwarded header block followed by the quoted original.
 */
export function forwardPrefill(message: MailThreadMessage): ComposePrefill {
  const from = message.email ? `${message.sender} <${message.email}>` : message.sender;
  const block = [
    '---------- Forwarded message ----------',
    `From: ${from}`,
    `Date: ${formatDate(message.receivedAt)}`,
    `Subject: ${message.subject}`,
    `To: ${message.to.length > 0 ? message.to.join(', ') : 'me'}`,
    '',
    quoteText(message.body.trim().length > 0 ? message.body : '(no plain-text body)'),
  ].join('\n');
  return {
    to: '',
    subject: withPrefix(/^fwd:/i, 'Fwd: ', message.subject),
    body: `\n\n${block}`,
    title: 'Forward',
  };
}
