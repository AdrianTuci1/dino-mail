/**
 * Attachments of a stored message.
 *
 * Two sources, in order:
 *
 *   1. the content-addressed attachment store (`server/storage/*`), which ingest
 *      populates by decoding each MIME part once. This is the fast path: listing
 *      does not parse anything and downloads read exactly the stored bytes.
 *   2. `messages.raw`, parsed with postal-mime on demand. This is the canonical
 *      fallback that keeps every message readable when:
 *        - it was stored before the attachment store existed (legacy mail),
 *        - the operator switched `ATTACHMENTS_STORE` without migrating blobs,
 *        - the backend failed (disk full, R2 binding missing, …).
 *
 * The raw MIME therefore stays canonical: ingest never rewrites it, and a store
 * failure only makes the reader slower, never unreadable. Storing is
 * best-effort — an ingest whose attachment backend is down still stores the
 * message (see `persistAttachmentParts`).
 *
 * The fallback parse is bounded, because `raw` is untrusted input from the
 * internet: messages over MAX_PARSE_BYTES are not parsed (list comes back
 * empty), MIME nesting/part/header limits stop parser blow-ups on hostile
 * messages, and at most MAX_ATTACHMENTS parts are listed per message.
 *
 * Two known limitations of the stored raw (ingest concerns, not this module's):
 * `raw` is stored as a UTF-8 string, so an 8bit/binary part could be corrupted
 * (base64 and quoted-printable parts survive intact); and a message whose text
 * part was folded into body_text still round-trips fine.
 */

import PostalMime, {type Attachment as MimeAttachment} from 'postal-mime';
import {db} from './db.js';
import {
  getAttachmentStore,
  type AttachmentStore,
} from '../storage/attachments.js';
import {
  getMessageAttachment,
  listMessageAttachments,
  putMessageAttachment,
  type MessageAttachmentRow,
} from '../storage/catalog.js';
import {
  normalizeMimeType,
  type AttachmentInput,
} from '../storage/content.js';
import {sanitizeFilename} from '../storage/filename.js';

// The sanitizer moved to the storage layer so the store, the sender and the
// reader share one implementation; the existing import sites (agent API,
// composer) keep importing it from here.
export {sanitizeFilename};
export {toBase64} from '../storage/content.js';

/** Raw messages larger than this are not parsed (bytes of the stored raw). */
export const MAX_PARSE_BYTES = 25 * 1024 * 1024;

/** Maximum number of attachment parts listed for one message. */
export const MAX_ATTACHMENTS = 100;

/**
 * Maximum decoded size served inline as JSON base64. Bigger parts are still
 * downloadable as raw bytes (`?download=1`); this only guards the JSON API,
 * whose payload doubles when base64-encoded.
 */
export const MAX_JSON_ATTACHMENT_BYTES = 8 * 1024 * 1024;

/** Parser bounds for untrusted raw MIME (postal-mime defaults are looser). */
const MAX_MIME_NESTING = 64;
const MAX_MIME_PARTS = 2000;
const MAX_HEADER_BYTES = 1024 * 1024;

/** One attachment's metadata, safe to send to the browser. */
export interface AttachmentInfo {
  /** Stable 0-based index within the message; the download route takes it. */
  index: number;
  /** Sanitized, path-free display name (never empty). */
  filename: string;
  /** Lowercase MIME type, or application/octet-stream. */
  mimeType: string;
  /** Decoded size in bytes. */
  size: number;
  /** Content-Disposition value as sent, e.g. attachment / inline. */
  disposition: string | null;
  /** Inline parts (mostly cid: images) are listed but not shown as chips. */
  inline: boolean;
  /** Content-ID when the part is referenced from the HTML. */
  contentId: string | null;
}

/** An attachment's metadata plus its decoded bytes. */
export interface AttachmentPart {
  info: AttachmentInfo;
  bytes: Uint8Array;
}

/** An attachment plus its decoded bytes. */
export interface AttachmentData {
  info: AttachmentInfo;
  bytes: Uint8Array;
}

export type AttachmentResult =
  | {ok: true; attachment: AttachmentData}
  | {ok: false; error: 'not_found' | 'invalid_index' | 'parse_failed'};

/** Streaming read result: metadata plus the payload as bounded chunks. */
export type AttachmentChunksResult =
  | {ok: true; info: AttachmentInfo; chunks: AsyncGenerator<Uint8Array>}
  | {ok: false; error: 'not_found' | 'invalid_index' | 'parse_failed'};

/** Content-Disposition header: ASCII fallback plus RFC 5987 UTF-8 filename*. */
export function contentDisposition(filename: string, disposition: 'attachment' | 'inline' = 'attachment'): string {
  const ascii = filename.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
  const encoded = encodeURIComponent(filename).replace(/['()*]/g, ch =>
    `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `${disposition}; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}

/**
 * Raster image types safe to serve with `Content-Disposition: inline` on the
 * app's own origin (used to resolve `cid:` images in the HTML reader).
 *
 * SVG, HTML and every other type stay download-only: served inline they could
 * execute script in the app's origin. `?inline=1` on any other type is refused.
 */
const INLINE_IMAGE_MIME_TYPES = new Set([
  'image/png',
  'image/jpeg',
  'image/jpg',
  'image/gif',
  'image/webp',
  'image/avif',
  'image/bmp',
  'image/x-icon',
  'image/vnd.microsoft.icon',
]);

/** True when an attachment may be served inline as an image (see inline route). */
export function canServeAttachmentInline(mimeType: string): boolean {
  return INLINE_IMAGE_MIME_TYPES.has(mimeType.trim().toLowerCase());
}

/** Collects the decoded bytes of one part regardless of the parser's encoding. */
function bytesOf(attachment: MimeAttachment): Uint8Array {
  const {content} = attachment;
  if (typeof content === 'string') {
    return new Uint8Array(Buffer.from(content, attachment.encoding === 'utf8' ? 'utf8' : 'base64'));
  }
  if (content instanceof Uint8Array) return content;
  return new Uint8Array(content);
}

/**
 * Maps parser attachments to store/reader parts.
 *
 * Used by ingest (which already parsed the message with postal-mime) and by the
 * fallback parser below, so both derive exactly the same 0-based indexes.
 */
export function attachmentPartsFromMime(
  attachments: readonly MimeAttachment[],
  limit = MAX_ATTACHMENTS,
): AttachmentPart[] {
  const parts: AttachmentPart[] = [];
  for (const attachment of attachments) {
    if (parts.length >= limit) break;
    const index = parts.length;
    const mimeType = normalizeMimeType(attachment.mimeType);
    const bytes = bytesOf(attachment);
    parts.push({
      info: {
        index,
        filename: sanitizeFilename(attachment.filename, mimeType, index),
        mimeType,
        size: bytes.byteLength,
        disposition: attachment.disposition ?? null,
        inline: attachment.related === true || attachment.disposition === 'inline',
        contentId: attachment.contentId ?? null,
      },
      bytes,
    });
  }
  return parts;
}

/** Parses the raw MIME and returns attachment parts, content included. */
async function parseAttachmentParts(raw: string): Promise<AttachmentPart[]> {
  const parsed = await PostalMime.parse(raw, {
    attachmentEncoding: 'arraybuffer',
    maxNestingDepth: MAX_MIME_NESTING,
    maxPartCount: MAX_MIME_PARTS,
    maxHeadersSize: MAX_HEADER_BYTES,
  });
  return attachmentPartsFromMime(parsed.attachments);
}

/** Parses attachment metadata from a raw message; `null` raw yields nothing. */
export async function parseAttachmentInfos(raw: string | null | undefined): Promise<AttachmentInfo[]> {
  if (!raw) return [];
  if (Buffer.byteLength(raw, 'utf8') > MAX_PARSE_BYTES) return [];
  try {
    const parts = await parseAttachmentParts(raw);
    return parts.map(part => part.info);
  } catch (error) {
    console.error('[mail] could not parse attachments', error);
    return [];
  }
}

/** Message ownership check without loading the (potentially large) raw MIME. */
function messageExists(messageId: string, accountId: string): boolean {
  const row = db
    .prepare('SELECT 1 AS hit FROM messages WHERE id = ? AND account_id = ?')
    .get(messageId, accountId) as unknown as {hit: number} | undefined;
  return row !== undefined;
}

/** The stored raw MIME; loaded only when the fallback parse is needed. */
function rawOf(messageId: string, accountId: string): {raw: string | null} | null {
  const row = db
    .prepare('SELECT raw FROM messages WHERE id = ? AND account_id = ?')
    .get(messageId, accountId) as unknown as {raw: string | null} | undefined;
  return row ?? null;
}

/** Reader shape of a stored link row. */
function infoFromLink(row: MessageAttachmentRow): AttachmentInfo {
  return {
    index: row.partIndex,
    filename: row.filename,
    mimeType: row.mimeType,
    size: row.size,
    disposition: row.disposition,
    inline: row.disposition === 'inline',
    contentId: row.contentId,
  };
}

/** Stored links of one message, or null when the catalog has none for it. */
function linksOf(messageId: string): MessageAttachmentRow[] | null {
  try {
    const links = listMessageAttachments(messageId);
    return links.length > 0 ? links : null;
  } catch (error) {
    console.error('[mail] attachment catalog read failed, falling back to raw MIME', error);
    return null;
  }
}

/** Attachment metadata for one message, or `null` when the message is unknown. */
export async function listAttachments(
  messageId: string,
  accountId: string,
  _env?: unknown,
): Promise<AttachmentInfo[] | null> {
  if (!messageExists(messageId, accountId)) return null;
  const links = linksOf(messageId);
  if (links) return links.map(infoFromLink);
  const row = rawOf(messageId, accountId);
  return parseAttachmentInfos(row?.raw);
}

/**
 * Metadata for one message, preferring the catalog.
 *
 * Used by the thread view, which has the message row (and its raw) already
 * loaded: no extra query and no reparse when the parts were stored at ingest.
 */
export async function attachmentInfosFor(
  messageId: string,
  raw: string | null | undefined,
): Promise<AttachmentInfo[]> {
  const links = linksOf(messageId);
  if (links) return links.map(infoFromLink);
  return parseAttachmentInfos(raw);
}

/** Parses the raw MIME and picks one part; the legacy fallback path. */
async function readFromRaw(raw: string | null, index: number): Promise<AttachmentResult> {
  if (!raw || Buffer.byteLength(raw, 'utf8') > MAX_PARSE_BYTES) {
    return {ok: false, error: 'invalid_index'};
  }
  let parts: AttachmentPart[];
  try {
    parts = await parseAttachmentParts(raw);
  } catch (error) {
    console.error('[mail] could not parse attachment', error);
    return {ok: false, error: 'parse_failed'};
  }
  const part = parts[index];
  if (!part) return {ok: false, error: 'invalid_index'};
  return {ok: true, attachment: {info: part.info, bytes: part.bytes}};
}

/**
 * One attachment (metadata + bytes) by message id and 0-based index.
 *
 * Reads the stored payload when the part was linked at ingest; otherwise
 * re-parses the canonical raw MIME.
 */
export async function readAttachment(
  messageId: string,
  index: number,
  accountId: string,
  env?: unknown,
): Promise<AttachmentResult> {
  if (!messageExists(messageId, accountId)) return {ok: false, error: 'not_found'};

  const link = linksOf(messageId)?.find(row => row.partIndex === index) ?? null;
  if (link) {
    try {
      const store = getAttachmentStore(env);
      const bytes = await store.get(link.sha256);
      if (bytes) return {ok: true, attachment: {info: infoFromLink(link), bytes}};
    } catch (error) {
      console.error('[mail] attachment store read failed, falling back to raw MIME', error);
    }
  }

  const row = rawOf(messageId, accountId);
  return readFromRaw(row?.raw ?? null, index);
}

/** Streams exactly the one part; store chunks when available, one raw chunk else. */
export async function* oneChunk(bytes: Uint8Array): AsyncGenerator<Uint8Array> {
  yield bytes;
}

/**
 * Streaming read of one attachment (`?download=1&stream=1`).
 *
 * The store is asked whether it has the payload *before* the response headers
 * are sent, so a broken/cleared backend falls back to the raw parse instead of
 * truncating a started download. Backends without a streaming read (or legacy
 * messages) are served as a single chunk.
 */
export async function readAttachmentChunks(
  messageId: string,
  index: number,
  accountId: string,
  env?: unknown,
): Promise<AttachmentChunksResult> {
  if (!messageExists(messageId, accountId)) return {ok: false, error: 'not_found'};

  const link = linksOf(messageId)?.find(row => row.partIndex === index) ?? null;
  if (link) {
    try {
      const store = getAttachmentStore(env);
      if (await store.has(link.sha256)) {
        const info = infoFromLink(link);
        if (store.chunks) return {ok: true, info, chunks: store.chunks(link.sha256)};
        const bytes = await store.get(link.sha256);
        if (bytes) return {ok: true, info, chunks: oneChunk(bytes)};
      }
    } catch (error) {
      console.error('[mail] attachment store stream failed, falling back to raw MIME', error);
    }
  }

  const row = rawOf(messageId, accountId);
  const fallback = await readFromRaw(row?.raw ?? null, index);
  if (!fallback.ok) return fallback;
  return {ok: true, info: fallback.attachment.info, chunks: oneChunk(fallback.attachment.bytes)};
}

/**
 * Stores the parts of one ingested message and links them in the catalog.
 *
 * Best-effort by design: every part is attempted independently, failures are
 * logged and the count of stored parts is returned. The message row (and its
 * raw MIME) is already committed before this is called, so a broken attachment
 * backend can never lose a message.
 */
export async function persistAttachmentParts(
  messageId: string,
  accountId: string,
  parts: readonly AttachmentPart[],
  env?: unknown,
): Promise<number> {
  if (parts.length === 0) return 0;
  if (!messageExists(messageId, accountId)) {
    console.error(`[mail] not linking attachments: message ${messageId} is not in ${accountId}`);
    return 0;
  }

  let store: AttachmentStore;
  try {
    store = getAttachmentStore(env);
  } catch (error) {
    console.error('[mail] attachments not stored, message kept as raw MIME:', error);
    return 0;
  }

  let stored = 0;
  const now = Date.now();
  for (const part of parts) {
    try {
      const input: AttachmentInput = {
        content: part.bytes,
        filename: part.info.filename,
        mimeType: part.info.mimeType,
        index: part.info.index,
      };
      const meta = await store.put(input);
      putMessageAttachment({
        messageId,
        sha256: meta.sha256,
        partIndex: part.info.index,
        filename: meta.filename,
        mimeType: meta.mimeType,
        size: meta.size,
        contentId: part.info.contentId,
        disposition: part.info.disposition,
        createdAt: now,
      });
      stored += 1;
    } catch (error) {
      console.error(
        `[mail] attachment ${part.info.index} of message ${messageId} not stored, message kept as raw MIME:`,
        error,
      );
    }
  }
  return stored;
}

/** One outgoing attachment as the composer/send route hands it over. */
export interface OutgoingAttachmentContent {
  filename: string;
  mimeType: string;
  /** Standard base64 (no data: prefix, no line breaks), already validated. */
  contentBase64: string;
}

/**
 * Stores the attachments of a Sent copy and links them to its message row.
 *
 * Called by the compose route after `sendMail()` returns the id of the stored
 * Sent copy. Base64 decoding failures are per-file and non-fatal: the Sent Copy
 * raw MIME remains the canonical record either way.
 */
export async function persistOutgoingAttachments(
  messageId: string,
  accountId: string,
  attachments: readonly OutgoingAttachmentContent[],
  env?: unknown,
): Promise<number> {
  if (attachments.length === 0) return 0;
  const parts: AttachmentPart[] = [];
  attachments.forEach((attachment, index) => {
    try {
      const bytes = new Uint8Array(Buffer.from(attachment.contentBase64, 'base64'));
      parts.push({
        info: {
          index,
          filename: sanitizeFilename(attachment.filename, attachment.mimeType, index),
          mimeType: normalizeMimeType(attachment.mimeType),
          size: bytes.byteLength,
          disposition: 'attachment',
          inline: false,
          contentId: null,
        },
        bytes,
      });
    } catch (error) {
      console.error(`[mail] outgoing attachment ${index} could not be decoded:`, error);
    }
  });
  return persistAttachmentParts(messageId, accountId, parts, env);
}
