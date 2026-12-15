/**
 * Sender identity & branding module (see docs/send.md#sender-identity-signature-and-avatar).
 *
 * - `store.ts`   account_identity table, env defaults, avatar lookup
 * - `avatar.ts`  upload validation (PNG/JPEG/WebP, ≤512 KiB), ETag
 * - `routes.ts`  GET/PUT /api/settings/identity, public GET /api/branding/avatar
 * - `../mail/send/identity.ts` applies the identity to outgoing mail
 */

export {brandingRoutes} from './routes.js';
export {
  AVATAR_MAX_BYTES,
  AVATAR_MIME_TYPES,
  DISPLAY_NAME_MAX,
  SIGNATURE_TEXT_MAX,
  getAccountAvatar,
  getIdentity,
  getPublicAvatar,
  identityDefaults,
  normalizeDisplayName,
  normalizeSignatureText,
  saveIdentity,
  type AccountIdentity,
  type AvatarMimeType,
  type IdentityDefaults,
  type IdentityPatch,
  type PublicAvatar,
} from './store.js';
export {avatarEtag, parseAvatarInput, sniffImageMime} from './avatar.js';
