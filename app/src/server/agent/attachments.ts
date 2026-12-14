/**
 * Attachment reads for the agent API (v3).
 *
 * The agent API exposes the same attachment model as the web reader: metadata
 * first (`GET /api/agent/messages/:id/attachments`), then one payload as JSON
 * base64 (`…/attachments/:index`). Both directions reuse the storage layer:
 *
 *   - the *catalog* (`storage/catalog.ts`) is consulted first: `message_attachments`
 *     links carry the stable part index, the display filename/MIME type, the
 *     decoded size and the content address (sha256), so listing needs no MIME
 *     parse and no backend read;
 *   - the bytes come from the configured `AttachmentStore` (`storage/attachments.ts`),
 *     which is where ingest and the composer persist decoded parts;
 *   - when a message has no catalog links (legacy mail stored before the
 *     attachment store, a switched backend without a migration, or a failed
 *     store), the canonical `messages.raw` is parsed on demand with the same
 *     bounded postal-mime settings and the same `attachmentPartsFromMime()`
 *     mapping the reader uses, so indexes, filenames and MIME types cannot drift.
 *
 * The JSON payload cap is the reader's: 8 MiB decoded per attachment. Above it a
 * download answers `413 attachment_too_large` (the web reader keeps offering
 * `?download=1`; the agent API is JSON-only, so the agent has to ask the operator
 * or use the web app). `MAX_JSON_ATTACHMENT_BYTES` is imported rather than
 * redeclared so the two APIs can never disagree.
 *
 * Everything is account-scoped: the message row is looked up with
 * `account_id = <token owner>` before any catalog/store read, so an agent token
 * cannot reach another account's message or attachment bytes.
 */

import PostalMime from 'postal-mime';
import {db} from '../mail/db.js';
import {
  MAX_ATTACHMENTS,
  MAX_JSON_ATTACHMENT_BYTES,
  MAX_PARSE_BYTES,
  attachmentPartsFromMime,
  readAttachment,
  type AttachmentInfo,
  type AttachmentPart,
} from '../mail/attachments.js';
import {getAttachmentStore} from '../storage/attachments.js';
import {
  getMessageAttachment,
  listMessageAttachments,
  type MessageAttachmentRow,
} from '../storage/catalog.js';
import {sha256Hex, toBase64} from '../storage/content.js';

/** The attachment JSON cap, re-exported so routes/docs/tests share one value. */
export const MAX_AGENT_ATTACHMENT_BYTES = MAX_JSON_ATTACHMENT_BYTES;

/** Parser bounds for untrusted raw MIME, identical to the reader's fallback. */
const MIME_PARSE_OPTIONS = {
  attachmentEncoding: 'arraybuffer',
  maxNestingDepth: 64,
  maxPartCount: 2000,
  maxHeadersSize: 1024 * 1024,
} as const;

/** One attachment descriptor of the agent API. */
export interface AgentAttachmentInfo {
  /** Stable 0-based part index within the message (same as the reader/IMAP). */
  index: number;
  /** Sanitised, path-free filename (never empty). */
  filename: string;
  /** Normalised `type/subtype`. */
  mimeType: string;
  /** Decoded size in bytes. */
  size: number;
  /** Content address of the decoded bytes (lowercase hex SHA-256). */
  sha256: string;
  /** Original `Content-Disposition` (`attachment`, `inline`, …) or null. */
  disposition: string | null;
}

/** One attachment plus its base64 payload. */
export interface AgentAttachmentContent {
  info: AgentAttachmentInfo;
  contentBase64: string;
}

/** Result of listing attachments (`null` = unknown/foreign message). */
export type AgentAttachmentListResult =
  | {ok: true; messageId: string; attachments: AgentAttachmentInfo[]}
  | {ok: false; error: 'not_found'};

/** Result of reading one attachment. */
export type AgentAttachmentReadResult =
  | {ok: true; messageId: string; attachment: AgentAttachmentContent}
  | {
      ok: false;
      error: 'not_found' | 'attachment_not_found' | 'attachment_too_large' | 'attachment_parse_failed';
      filename?: string;
      size?: number;
    };

/** Message ownership check without loading the (potentially huge) raw MIME. */
function messageExists(messageId: string, accountId: string): boolean {
  const row = db
    .prepare('SELECT 1 AS hit FROM messages WHERE id = ? AND account_id = ?')
    .get(messageId, accountId) as unknown as {hit: number} | undefined;
  return row !== undefined;
}

/** The stored raw MIME, loaded only when the catalog has no links. */
function rawOf(messageId: string, accountId: string): string | null {
  const row = db
    .prepare('SELECT raw FROM messages WHERE id = ? AND account_id = ?')
    .get(messageId, accountId) as unknown as {raw: string | null} | undefined;
  return row?.raw ?? null;
}

/** Catalog links of one message, or null when the catalog has none (or failed). */
function linksOf(messageId: string): MessageAttachmentRow[] | null {
  try {
    const links = listMessageAttachments(messageId);
    return links.length > 0 ? links : null;
  } catch (error) {
    console.error('[agent] attachment catalog read failed, falling back to raw MIME', error);
    return null;
  }
}

/** One catalog link in the public agent shape (sha256 comes for free). */
function infoFromLink(row: MessageAttachmentRow): AgentAttachmentInfo {
  return {
    index: row.partIndex,
    filename: row.filename,
    mimeType: row.mimeType,
    size: row.size,
    sha256: row.sha256,
    disposition: row.disposition,
  };
}

/** One parsed raw-MIME part in the public agent shape (hash the decoded bytes). */
function infoFromPart(part: AttachmentPart): AgentAttachmentInfo {
  return {
    index: part.info.index,
    filename: part.info.filename,
    mimeType: part.info.mimeType,
    size: part.info.size,
    sha256: sha256Hex(part.bytes),
    disposition: part.info.disposition,
  };
}

/**
 * Bounded parse of the canonical raw MIME for the legacy/no-catalog fallback.
 *
 * Same limits as `mail/attachments.ts`: `raw` is untrusted internet input, and a
 * message over `MAX_PARSE_BYTES` is not parsed at all (its attachments read as an
 * empty list rather than risking an out-of-memory parse in an API request).
 */
async function parseRawParts(raw: string | null): Promise<AttachmentPart[]> {
  if (!raw) return [];
  if (Buffer.byteLength(raw, 'utf8') > MAX_PARSE_BYTES) return [];
  try {
    const parsed = await PostalMime.parse(raw, MIME_PARSE_OPTIONS);
    return attachmentPartsFromMime(parsed.attachments, MAX_ATTACHMENTS);
  } catch (error) {
    console.error('[agent] could not parse stored message attachments', error);
    return [];
  }
}

/**
 * Every attachment of one stored message, metadata only.
 *
 * Prefers the content-addressed catalog (no parse, `sha256` from the link) and
 * falls back to the canonical raw MIME for messages the store never saw.
 * Returns `not_found` when the message does not belong to this account.
 */
export async function listAgentAttachments(
  messageId: string,
  accountId: string,
): Promise<AgentAttachmentListResult> {
  if (!messageExists(messageId, accountId)) return {ok: false, error: 'not_found'};

  const links = linksOf(messageId);
  if (links) {
    return {ok: true, messageId, attachments: links.map(infoFromLink)};
  }

  const parts = await parseRawParts(rawOf(messageId, accountId));
  return {ok: true, messageId, attachments: parts.map(infoFromPart)};
}

/** Reader info -> agent info for the raw fallback used by a single download. */
function infoFromReader(info: AttachmentInfo, sha256: string): AgentAttachmentInfo {
  return {
    index: info.index,
    filename: info.filename,
    mimeType: info.mimeType,
    size: info.size,
    sha256,
    disposition: info.disposition,
  };
}

/**
 * One attachment's metadata and decoded bytes (as standard base64).
 *
 * Read order: catalog link -> `AttachmentStore.get()`; when the link or the
 * stored payload is missing, the reader's own `readAttachment()` fallback parses
 * `messages.raw`, so a message is never unreadable just because the attachment
 * backend was cleared or switched. The 8 MiB JSON cap is enforced from the
 * catalog size *before* loading a large payload whenever possible.
 */
export async function readAgentAttachment(
  messageId: string,
  index: number,
  accountId: string,
  env?: unknown,
): Promise<AgentAttachmentReadResult> {
  if (!messageExists(messageId, accountId)) return {ok: false, error: 'not_found'};

  let link: MessageAttachmentRow | null = null;
  try {
    link = getMessageAttachment(messageId, index);
  } catch (error) {
    console.error('[agent] attachment catalog read failed, falling back to raw MIME', error);
  }

  if (link) {
    if (link.size > MAX_AGENT_ATTACHMENT_BYTES) {
      return {
        ok: false,
        error: 'attachment_too_large',
        filename: link.filename,
        size: link.size,
      };
    }
    try {
      const bytes = await getAttachmentStore(env).get(link.sha256);
      if (bytes) {
        return {
          ok: true,
          messageId,
          attachment: {info: infoFromLink(link), contentBase64: toBase64(bytes)},
        };
      }
    } catch (error) {
      console.error('[agent] attachment store read failed, falling back to raw MIME', error);
    }
  }

  // Fallback: parse the canonical raw MIME (legacy mail, cleared backend, …).
  const fallback = await readAttachment(messageId, index, accountId, env);
  if (!fallback.ok) {
    if (fallback.error === 'invalid_index') return {ok: false, error: 'attachment_not_found'};
    if (fallback.error === 'parse_failed') return {ok: false, error: 'attachment_parse_failed'};
    return {ok: false, error: 'not_found'};
  }

  const {info, bytes} = fallback.attachment;
  if (info.size > MAX_AGENT_ATTACHMENT_BYTES) {
    return {ok: false, error: 'attachment_too_large', filename: info.filename, size: info.size};
  }
  return {
    ok: true,
    messageId,
    attachment: {
      info: infoFromReader(info, sha256Hex(bytes)),
      contentBase64: toBase64(bytes),
    },
  };
}
