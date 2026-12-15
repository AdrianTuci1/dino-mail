/**
 * Profile-image validation and HTTP caching helpers.
 *
 * The upload arrives as `{mimeType, contentBase64}` from the Settings file
 * chooser. The declared type is checked against the bytes themselves (PNG/JPEG/
 * WebP magic numbers), so a renamed payload can never be stored with a bogus
 * Content-Type and served to email clients. The decoded size cap is 512 KiB.
 */

import {createHash} from 'node:crypto';
import {
  AVATAR_MAX_BYTES,
  AVATAR_MIME_TYPES,
  type AvatarMimeType,
} from './store.js';

export type AvatarParseResult =
  | {ok: true; mimeType: AvatarMimeType; bytes: Uint8Array}
  | {ok: false; status: 400 | 413; code: string; message: string};

const ALLOWED: readonly string[] = AVATAR_MIME_TYPES;

/** Normalises the declared MIME type; `image/jpg` is accepted as JPEG. */
function normalizeDeclaredMime(value: unknown): AvatarMimeType | null {
  if (typeof value !== 'string') return null;
  const lower = value.trim().toLowerCase();
  const normalized = lower === 'image/jpg' ? 'image/jpeg' : lower;
  return ALLOWED.includes(normalized) ? (normalized as AvatarMimeType) : null;
}

/** Detects PNG / JPEG / WebP from the first bytes of the payload. */
export function sniffImageMime(bytes: Uint8Array): AvatarMimeType | null {
  if (bytes.length >= 8) {
    const png = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
    if (png.every((byte, index) => bytes[index] === byte)) return 'image/png';
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return 'image/jpeg';
  }
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 && // R
    bytes[1] === 0x49 && // I
    bytes[2] === 0x46 && // F
    bytes[3] === 0x46 && // F
    bytes[8] === 0x57 && // W
    bytes[9] === 0x45 && // E
    bytes[10] === 0x42 && // B
    bytes[11] === 0x50 // P
  ) {
    return 'image/webp';
  }
  return null;
}

function invalid(message: string): AvatarParseResult {
  return {ok: false, status: 400, code: 'invalid_avatar', message};
}

/**
 * Validates `avatar` from PUT /api/settings/identity.
 *
 * Accepts `{mimeType, contentBase64}` (the `data:…;base64,` prefix is tolerated)
 * and returns the decoded bytes with the sniffed MIME type. Errors are 400 for
 * a malformed/unsupported image and 413 when the decoded payload exceeds
 * `AVATAR_MAX_BYTES`.
 */
export function parseAvatarInput(value: unknown): AvatarParseResult {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return invalid('"avatar" must be {mimeType, contentBase64} or null.');
  }
  const record = value as {mimeType?: unknown; contentBase64?: unknown};
  const declared = normalizeDeclaredMime(record.mimeType);
  if (!declared) {
    return invalid('Profile image must be a PNG, JPEG or WebP image.');
  }
  if (typeof record.contentBase64 !== 'string') {
    return invalid('"avatar.contentBase64" must be a base64 string.');
  }

  let content = record.contentBase64.trim();
  const dataUrl = /^data:([^;,]+);base64,(.*)$/is.exec(content);
  if (dataUrl) {
    const declaredInUrl = normalizeDeclaredMime(dataUrl[1]);
    if (declaredInUrl && declaredInUrl !== declared) {
      return invalid('Profile image type does not match its data URL.');
    }
    content = dataUrl[2] ?? '';
  }
  content = content.replace(/\s+/g, '');
  if (content.length === 0) {
    return invalid('"avatar.contentBase64" is empty.');
  }
  // Cheap upper bound before decoding: 512 KiB is 699 052 base64 chars, so a
  // much longer string can only be oversized (or garbage).
  if (content.length > Math.ceil(AVATAR_MAX_BYTES / 3) * 4 + 16) {
    return {
      ok: false,
      status: 413,
      code: 'avatar_too_large',
      message: `Profile image must be at most ${AVATAR_MAX_BYTES / 1024} KiB.`,
    };
  }
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(content) || content.length % 4 !== 0) {
    return invalid('"avatar.contentBase64" is not valid base64.');
  }
  const bytes = new Uint8Array(Buffer.from(content, 'base64'));
  if (bytes.byteLength === 0) {
    return invalid('"avatar.contentBase64" is empty.');
  }
  if (bytes.byteLength > AVATAR_MAX_BYTES) {
    return {
      ok: false,
      status: 413,
      code: 'avatar_too_large',
      message: `Profile image must be at most ${AVATAR_MAX_BYTES / 1024} KiB.`,
    };
  }
  const sniffed = sniffImageMime(bytes);
  if (!sniffed || sniffed !== declared) {
    return invalid('Profile image must be a PNG, JPEG or WebP image.');
  }
  return {ok: true, mimeType: sniffed, bytes};
}

/**
 * Strong ETag for the avatar bytes. Content-derived, so a re-upload of the same
 * image keeps the tag and a changed image always gets a new one.
 */
export function avatarEtag(bytes: Uint8Array): string {
  const digest = createHash('sha256').update(bytes).digest('hex').slice(0, 32);
  return `"${digest}"`;
}
