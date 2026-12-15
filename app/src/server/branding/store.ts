/**
 * Sender identity storage: display name, signature text and profile image.
 *
 * One row per account in a table created lazily here (so the shared `db.ts`
 * schema stays untouched). A missing row (or a NULL column) falls back to the
 * environment:
 *
 *   MAIL_FROM_NAME       default From display name
 *   MAIL_SIGNATURE_TEXT  default signature / footer text
 *
 * An explicit empty string stored in the row overrides the env default with
 * "nothing", so the Settings screen can clear a deployment-wide default for one
 * account. The row also makes `updated_at` the cache-busting version of the
 * avatar URL (`?v=<updated_at>`), which is why every save bumps it even when the
 * value did not change.
 *
 * Node + Workers: the store runs inside the Durable Object on Workers, so BLOB
 * reads go through `toBytes()` (Uint8Array on Node, ArrayBuffer in a DO).
 */

import type {AppEnv} from '../env.js';
import {db, defaultAccount} from '../mail/db.js';
import {toBytes} from '../storage/content.js';

/** Limits enforced by PUT /api/settings/identity (and documented in docs/send.md). */
export const DISPLAY_NAME_MAX = 120;
export const SIGNATURE_TEXT_MAX = 4000;
export const AVATAR_MAX_BYTES = 512 * 1024;

/** Image types accepted for the profile image / email signature logo. */
export const AVATAR_MIME_TYPES = ['image/png', 'image/jpeg', 'image/webp'] as const;
export type AvatarMimeType = (typeof AVATAR_MIME_TYPES)[number];

/** Effective env-provided defaults (what a deployment sets without the UI). */
export interface IdentityDefaults {
  displayName: string;
  signatureText: string;
}

/** Resolved identity of one account: the row, or the env defaults when unset. */
export interface AccountIdentity {
  displayName: string;
  signatureText: string;
  avatarMime: string | null;
  avatarBytes: Uint8Array | null;
  updatedAt: number | null;
}

/** Sparse update accepted by `saveIdentity` (`undefined` keeps the column). */
export interface IdentityPatch {
  displayName?: string;
  signatureText?: string;
  /** `null` removes the stored image; `{mimeType, bytes}` replaces it. */
  avatar?: {mimeType: AvatarMimeType; bytes: Uint8Array} | null;
}

const TABLE_SQL = `
  CREATE TABLE IF NOT EXISTS account_identity (
    account_id TEXT PRIMARY KEY,
    display_name TEXT,
    signature_text TEXT,
    avatar_mime TEXT,
    avatar_bytes BLOB,
    updated_at INTEGER
  );
`;

let tableReady = false;

function ensureTable(): void {
  if (tableReady) return;
  db.exec(TABLE_SQL);
  tableReady = true;
}

interface IdentityRow {
  display_name: string | null;
  signature_text: string | null;
  avatar_mime: string | null;
  avatar_bytes: unknown;
  updated_at: number | null;
}

/**
 * Reads `MAIL_FROM_NAME` / `MAIL_SIGNATURE_TEXT` from request bindings first
 * (Workers) and the Node process environment second, mirroring `readEnv`.
 */
function envValue(key: 'MAIL_FROM_NAME' | 'MAIL_SIGNATURE_TEXT', env?: AppEnv): string | undefined {
  const bound = (env as Record<string, unknown> | undefined)?.[key];
  if (typeof bound === 'string' && bound.trim().length > 0) return bound;
  const proc = (globalThis as {process?: {env?: Record<string, string | undefined>}}).process;
  const value = proc?.env?.[key];
  return value && value.trim().length > 0 ? value : undefined;
}

/**
 * Flattens whitespace in a display name. Used for env defaults and stored
 * values; the HTTP layer additionally rejects line breaks/control characters so
 * a header can never be injected.
 */
export function normalizeDisplayName(value: string): string {
  return value.replace(/[\r\n\t]+/g, ' ').replace(/\s{2,}/g, ' ').trim();
}

/** Normalises newlines and trims a signature; newlines inside are kept. */
export function normalizeSignatureText(value: string): string {
  return value.replace(/\r\n?/g, '\n').trim();
}

/** Effective env defaults for `MAIL_FROM_NAME` / `MAIL_SIGNATURE_TEXT`. */
export function identityDefaults(env?: AppEnv): IdentityDefaults {
  return {
    displayName: normalizeDisplayName(envValue('MAIL_FROM_NAME', env) ?? ''),
    signatureText: normalizeSignatureText(envValue('MAIL_SIGNATURE_TEXT', env) ?? ''),
  };
}

function readRow(accountId: string): IdentityRow | undefined {
  ensureTable();
  return db
    .prepare(
      `SELECT display_name, signature_text, avatar_mime, avatar_bytes, updated_at
         FROM account_identity WHERE account_id = ?`,
    )
    .get(accountId) as unknown as IdentityRow | undefined;
}

function hasStoredAvatar(row: IdentityRow | undefined): boolean {
  if (!row || row.avatar_mime === null || row.avatar_bytes === null) return false;
  const bytes = toBytes(row.avatar_bytes);
  return bytes !== null && bytes.byteLength > 0;
}

/**
 * Resolves one account's identity: stored row overrides, env defaults for any
 * column the row does not set, and no avatar when none was uploaded.
 */
export function getIdentity(accountId: string, env?: AppEnv): AccountIdentity {
  const row = readRow(accountId);
  const defaults = identityDefaults(env);
  const avatarBytes = hasStoredAvatar(row) ? toBytes(row?.avatar_bytes) : null;
  return {
    displayName: row?.display_name != null ? row.display_name : defaults.displayName,
    signatureText: row?.signature_text != null ? row.signature_text : defaults.signatureText,
    avatarMime: avatarBytes !== null ? (row?.avatar_mime ?? null) : null,
    avatarBytes,
    updatedAt: row?.updated_at ?? null,
  };
}

/**
 * Applies a validated patch and returns the resulting identity.
 *
 * `updated_at` is strictly increasing per account (even within the same
 * millisecond), so the `?v=<updated_at>` avatar URL always changes when the
 * image is replaced and caches are busted deterministically.
 */
export function saveIdentity(
  accountId: string,
  patch: IdentityPatch,
  env?: AppEnv,
): AccountIdentity {
  ensureTable();
  const current = readRow(accountId);
  const updatedAt = Math.max(Date.now(), (current?.updated_at ?? 0) + 1);

  const displayName =
    patch.displayName !== undefined ? patch.displayName : (current?.display_name ?? null);
  const signatureText =
    patch.signatureText !== undefined ? patch.signatureText : (current?.signature_text ?? null);

  let avatarMime = current?.avatar_mime ?? null;
  let avatarBytes: unknown = current?.avatar_bytes ?? null;
  if (patch.avatar === null) {
    avatarMime = null;
    avatarBytes = null;
  } else if (patch.avatar !== undefined) {
    avatarMime = patch.avatar.mimeType;
    avatarBytes = patch.avatar.bytes;
  }

  db.prepare(
    `INSERT INTO account_identity
       (account_id, display_name, signature_text, avatar_mime, avatar_bytes, updated_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(account_id) DO UPDATE SET
       display_name = excluded.display_name,
       signature_text = excluded.signature_text,
       avatar_mime = excluded.avatar_mime,
       avatar_bytes = excluded.avatar_bytes,
       updated_at = excluded.updated_at`,
  ).run(accountId, displayName, signatureText, avatarMime, avatarBytes as never, updatedAt);

  return getIdentity(accountId, env);
}

/** What `GET /api/branding/avatar` serves. */
export interface PublicAvatar {
  mime: AvatarMimeType;
  bytes: Uint8Array;
  updatedAt: number;
}

/**
 * The installation-wide profile image for email signatures.
 *
 * The avatar URL embedded in mail is `APP_URL/api/branding/avatar?v=<updated_at>`
 * and carries no account identifier (email clients fetch it without a session),
 * so this prefers the default (seeded/owner) account's image and falls back to
 * the most recently updated avatar when only another account uploaded one. See
 * docs/send.md for this single-brand assumption.
 */
export function getPublicAvatar(): PublicAvatar | null {
  ensureTable();
  const row = db
    .prepare(
      `SELECT account_id, avatar_mime, avatar_bytes, updated_at
         FROM account_identity
        WHERE avatar_mime IS NOT NULL AND avatar_bytes IS NOT NULL
        ORDER BY CASE WHEN account_id = ? THEN 0 ELSE 1 END, updated_at DESC
        LIMIT 1`,
    )
    .get(defaultAccount.id) as unknown as
    | {account_id: string; avatar_mime: string | null; avatar_bytes: unknown; updated_at: number | null}
    | undefined;
  if (!row) return null;
  const bytes = toBytes(row.avatar_bytes);
  const mime = row.avatar_mime;
  if (!bytes || bytes.byteLength === 0 || !mime) return null;
  if (!(AVATAR_MIME_TYPES as readonly string[]).includes(mime)) return null;
  return {mime: mime as AvatarMimeType, bytes, updatedAt: row.updated_at ?? Date.now()};
}

/**
 * One specific account's uploaded profile image, or null when it has none.
 *
 * Used by the session-guarded sender-avatar endpoint (`GET
 * /api/mail/sender-avatar`): internal senders show their own per-account
 * identity image, fresh from the row, instead of the installation-wide default
 * that the public `/api/branding/avatar` serves for email signatures. Only the
 * image bytes/mime/version are returned; no other identity data leaves here.
 */
export function getAccountAvatar(accountId: string): PublicAvatar | null {
  const row = readRow(accountId);
  if (!hasStoredAvatar(row)) return null;
  const bytes = toBytes(row?.avatar_bytes);
  const mime = row?.avatar_mime ?? null;
  if (!bytes || bytes.byteLength === 0 || !mime) return null;
  if (!(AVATAR_MIME_TYPES as readonly string[]).includes(mime)) return null;
  return {mime: mime as AvatarMimeType, bytes, updatedAt: row?.updated_at ?? Date.now()};
}
