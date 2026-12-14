/**
 * Attachment filenames are attacker-controlled input (they arrive in the MIME
 * of mail from the internet) and end up in three places: SQLite, a
 * `Content-Disposition` response header and the JSON reader API.
 *
 * This module is the single sanitizer for all of them. It lives in the storage
 * layer (rather than the reader) so the store, the sender and the reader cannot
 * drift: `mail/attachments.ts` re-exports `sanitizeFilename` for the existing
 * call sites, including the agent API and the composer.
 */

/** Extension fallback when a part has no usable filename. */
const EXT_BY_MIME: Record<string, string> = {
  'application/pdf': '.pdf',
  'application/zip': '.zip',
  'application/gzip': '.gz',
  'application/json': '.json',
  'application/msword': '.doc',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': '.docx',
  'application/vnd.ms-excel': '.xls',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': '.xlsx',
  'application/vnd.ms-powerpoint': '.ppt',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': '.pptx',
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/gif': '.gif',
  'image/webp': '.webp',
  'image/svg+xml': '.svg',
  'text/plain': '.txt',
  'text/csv': '.csv',
  'text/calendar': '.ics',
  'message/rfc822': '.eml',
};

/**
 * Turns an attacker-controlled MIME filename into something safe to render,
 * store in a Content-Disposition header and use as a download name.
 *
 * Path separators are split off (basename only), control characters and
 * header-hostile characters are neutralised, leading dots (hidden files,
 * traversal) are removed, and the name is capped at 120 chars while keeping the
 * extension. A part without a usable name becomes `attachment-<n><ext>`.
 */
export function sanitizeFilename(raw: string | null | undefined, mimeType: string, index: number): string {
  const base = (raw ?? '')
    .replace(/\\/g, '/')
    .split('/')
    .pop()
    ?.replace(/[\u0000-\u001f\u007f\u2028\u2029]/g, '')
    .replace(/["<>|?*:]/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^\.+/, '')
    .replace(/[. ]+$/, '') ?? '';

  const fallbackExtension = EXT_BY_MIME[mimeType.toLowerCase()] ?? '';
  if (base.length === 0) return `attachment-${index + 1}${fallbackExtension}`;
  if (base.length <= 120) return base;

  // Keep the extension when truncating so the OS can still open the download.
  const dot = base.lastIndexOf('.');
  const extension = dot > 0 && base.length - dot <= 16 ? base.slice(dot) : '';
  return `${base.slice(0, 120 - extension.length)}${extension}`;
}
