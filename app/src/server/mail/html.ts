/**
 * HTML bodies of stored messages.
 *
 * `messages.body_html` keeps the HTML part of every message so the reader can
 * render it (branded signatures, logos, tables, inline images) instead of only
 * `body_text`. The column is created lazily by `db.ts` (idempotent ALTER for
 * existing store files) and has three states:
 *
 *   NULL  never extracted (rows written before this feature existed)
 *   ''    known to have no HTML part (plain-text-only mail, text-only sends)
 *   text  the HTML body exactly as received/sent
 *
 * Every write path populates the column (ingest, Sent copies, drafts, IMAP
 * APPEND/COPY, agent replies). For legacy rows where it is still NULL, the
 * canonical `messages.raw` MIME is parsed on the first read and the extracted
 * value is cached back into the row, so the parse only happens once. Parsing is
 * bounded exactly like the attachment fallback in `attachments.ts`: `raw` is
 * untrusted mail from the internet.
 *
 * The DTO never exposes the 'no HTML' sentinel: `bodyHtml` is `string | null`.
 */

import PostalMime from 'postal-mime';
import {db} from './db.js';
import {MAX_PARSE_BYTES} from './attachments.js';

/** Parser bounds matching the attachment fallback (untrusted raw MIME). */
const MAX_MIME_NESTING = 64;
const MAX_MIME_PARTS = 2000;
const MAX_HEADER_BYTES = 1024 * 1024;

/** Normalises an HTML body to the stored form: '' when absent/blank, kept otherwise. */
export function normalizeHtml(html: string | null | undefined): string {
  if (typeof html !== 'string') return '';
  return html.trim().length > 0 ? html : '';
}

/** The DTO value for a stored `body_html` column: ''/NULL both mean "no HTML". */
export function bodyHtmlValue(bodyHtml: string | null | undefined): string | null {
  return typeof bodyHtml === 'string' && bodyHtml.length > 0 ? bodyHtml : null;
}

/**
 * Extracts the HTML body from a raw MIME message, or null when it has none (or
 * the raw is absent/oversized/unparseable). Best-effort: a parse failure is
 * logged and treated as "no HTML", never as a failed read.
 */
export async function htmlFromRaw(raw: string | null | undefined): Promise<string | null> {
  if (!raw) return null;
  if (Buffer.byteLength(raw, 'utf8') > MAX_PARSE_BYTES) return null;
  try {
    const email = await PostalMime.parse(raw, {
      attachmentEncoding: 'arraybuffer',
      maxNestingDepth: MAX_MIME_NESTING,
      maxPartCount: MAX_MIME_PARTS,
      maxHeadersSize: MAX_HEADER_BYTES,
    });
    const html = normalizeHtml(email.html);
    return html.length > 0 ? html : null;
  } catch (error) {
    console.error('[mail] could not extract the HTML body from stored raw MIME', error);
    return null;
  }
}

/** The columns needed to resolve one row's HTML body. */
export interface BodyHtmlSource {
  id: string;
  /** Stored `messages.body_html` (NULL = legacy row, not extracted yet). */
  body_html: string | null;
  /** Canonical raw MIME, only used when `body_html` is NULL. */
  raw: string | null;
}

/**
 * Resolves the HTML body of one row and caches a legacy extraction.
 *
 * A non-NULL `body_html` is authoritative: non-empty is returned, '' means the
 * message has no HTML. A NULL one triggers one bounded raw-MIME parse, whose
 * result (HTML or the '' sentinel) is written back to the row.
 */
export async function bodyHtmlForRow(
  accountId: string,
  row: BodyHtmlSource,
): Promise<string | null> {
  if (row.body_html !== null && row.body_html !== undefined) {
    return bodyHtmlValue(row.body_html);
  }
  const extracted = await htmlFromRaw(row.raw);
  try {
    db.prepare('UPDATE messages SET body_html = ? WHERE id = ? AND account_id = ?').run(
      extracted ?? '',
      row.id,
      accountId,
    );
  } catch (error) {
    // Caching is an optimisation; the read still succeeds without it.
    console.error('[mail] could not cache extracted HTML body', error);
  }
  return extracted;
}

/**
 * Resolves one message's HTML body by id (used by the message detail route when
 * the synchronous `getMessage` DTO only saw a legacy NULL column).
 */
export async function bodyHtmlForMessage(
  accountId: string,
  messageId: string,
): Promise<string | null> {
  const row = db
    .prepare('SELECT id, body_html, raw FROM messages WHERE id = ? AND account_id = ?')
    .get(messageId, accountId) as unknown as BodyHtmlSource | undefined;
  if (!row) return null;
  return bodyHtmlForRow(accountId, row);
}
