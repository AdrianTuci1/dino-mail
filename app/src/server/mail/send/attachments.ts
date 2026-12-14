/**
 * Outgoing attachments: shape, normalization and the size/count limits.
 *
 * A compose request carries attachments inline as base64 (there is no upload
 * bucket in this app: one JSON request, one provider call, one Sent copy). The
 * limits are enforced here so every entry point — the HTTP route, `sendMail`
 * and any future caller — rejects the same payloads with the same 413.
 *
 * Base64 is validated before anything is decoded, filenames are sanitized with
 * the same helper the reader uses, and the decoded total is budgeted as it goes
 * so a huge first file cannot be buffered before the check.
 */

import {sanitizeFilename} from '../attachments.js';
import {SendApiError} from './errors.js';

/** One attached file on an outgoing message. */
export interface OutgoingAttachment {
  /** Display filename without path; sanitized and never empty. */
  filename: string;
  /** Lowercase MIME type, falling back to application/octet-stream. */
  mimeType: string;
  /** Standard base64 (no `data:` prefix, no line breaks). */
  contentBase64: string;
}

/** Maximum number of files one message may carry. */
export const MAX_ATTACHMENT_FILES = 10;

/** Maximum decoded total size — 5 MB across all attachments. */
export const MAX_ATTACHMENT_TOTAL_BYTES = 5 * 1024 * 1024;

/** `type/subtype` tokens only; anything else becomes octet-stream. */
const MIME_TYPE = /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/i;

/** Base64 alphabet with optional padding; the value is normalized first. */
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;

/** Decoded byte length of one attachment (base64 length math, no copy). */
export function attachmentBytes(attachment: OutgoingAttachment): number {
  return Buffer.byteLength(attachment.contentBase64, 'base64');
}

/** Decoded total across a list of attachments. */
export function attachmentsTotalBytes(attachments: readonly OutgoingAttachment[]): number {
  let total = 0;
  for (const attachment of attachments) total += attachmentBytes(attachment);
  return total;
}

function megabytes(bytes: number): string {
  return (bytes / (1024 * 1024)).toFixed(1);
}

function tooManyMessage(count: number): string {
  return `Up to ${MAX_ATTACHMENT_FILES} files can be attached to one message (got ${count}).`;
}

function tooLargeMessage(total: number): string {
  return `Attachments are too large: ${megabytes(total)} MB total, the limit is 5 MB (up to 10 files).`;
}

/**
 * Rejects attachments whose count or decoded total breaks the limits.
 *
 * Used by `sendMail` as a last line of defence; the HTTP route normalizes first,
 * so a request over the limit fails with 413 before any provider call.
 */
export function assertAttachmentLimits(attachments: readonly OutgoingAttachment[]): void {
  if (attachments.length > MAX_ATTACHMENT_FILES) {
    throw new SendApiError(413, 'too_many_attachments', tooManyMessage(attachments.length));
  }
  const total = attachmentsTotalBytes(attachments);
  if (total > MAX_ATTACHMENT_TOTAL_BYTES) {
    throw new SendApiError(413, 'attachments_too_large', tooLargeMessage(total));
  }
}

function normalizeMimeType(value: unknown): string {
  if (typeof value !== 'string') return 'application/octet-stream';
  const trimmed = value.trim();
  return MIME_TYPE.test(trimmed) ? trimmed.toLowerCase() : 'application/octet-stream';
}

/**
 * Validates and normalizes the `attachments` field of a send request.
 *
 * Malformed entries are a 400, the count/size caps are a 413. The returned list
 * is safe to hand to any provider and to the MIME builder.
 */
export function normalizeAttachments(input: unknown): OutgoingAttachment[] {
  if (input === undefined || input === null) return [];
  if (!Array.isArray(input)) {
    throw new SendApiError(
      400,
      'invalid_attachments',
      '"attachments" must be an array of {filename, mimeType, contentBase64}.',
    );
  }
  if (input.length > MAX_ATTACHMENT_FILES) {
    throw new SendApiError(413, 'too_many_attachments', tooManyMessage(input.length));
  }

  const attachments: OutgoingAttachment[] = [];
  let total = 0;

  for (const [index, item] of input.entries()) {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) {
      throw new SendApiError(
        400,
        'invalid_attachment',
        `Attachment ${index + 1} must be an object with filename, mimeType and contentBase64.`,
      );
    }
    const record = item as Record<string, unknown>;
    const rawContent = record.contentBase64;
    if (typeof rawContent !== 'string') {
      throw new SendApiError(
        400,
        'invalid_attachment',
        `Attachment ${index + 1} is missing its base64 content.`,
      );
    }

    const contentBase64 = rawContent.replace(/\s+/g, '');
    if (!BASE64.test(contentBase64) || contentBase64.length % 4 !== 0) {
      throw new SendApiError(
        400,
        'invalid_attachment',
        `Attachment ${index + 1} is not valid base64.`,
      );
    }

    total += Buffer.byteLength(contentBase64, 'base64');
    if (total > MAX_ATTACHMENT_TOTAL_BYTES) {
      throw new SendApiError(413, 'attachments_too_large', tooLargeMessage(total));
    }

    const mimeType = normalizeMimeType(record.mimeType);
    const filename = typeof record.filename === 'string' ? record.filename : '';
    attachments.push({
      filename: sanitizeFilename(filename, mimeType, index),
      mimeType,
      contentBase64,
    });
  }

  return attachments;
}
