/**
 * Per-account appearance storage: theme preset, optional background image and
 * its opacity.
 *
 * One row per account in a table created lazily here (so the shared `db.ts`
 * schema stays untouched). A missing row — or a NULL column — resolves to the
 * defaults, so accounts created before this feature keep the original light
 * look and nothing needs backfilling.
 *
 * The row is keyed by the *acting* account: switching mailboxes in the topbar
 * switches the theme/background with it. `updated_at` is strictly increasing
 * per account and doubles as the version in the background URL
 * (`/api/settings/appearance/background?v=<updated_at>`), so replacing or
 * removing the image always changes the URL (or clears it).
 *
 * Node + Workers: the store runs inside the Durable Object on Workers, so BLOB
 * reads go through `toBytes()` (Uint8Array on Node, ArrayBuffer in a DO).
 */

import {db} from '../mail/db.js';
import {toBytes} from '../storage/content.js';
import {
  DEFAULT_THEME,
  isThemeId,
  type ThemeId,
} from './themes.js';

export {DEFAULT_THEME, THEMES, THEME_IDS, THEME_ORDER, isThemeId, themeIdList} from './themes.js';
export type {ThemeId, ThemePreset, ThemeSwatches} from './themes.js';

/** Default image visibility when a background is uploaded without an opacity. */
export const DEFAULT_BACKGROUND_OPACITY = 0.35;

/** Upload cap enforced by PUT /api/settings/appearance (2 MiB decoded). */
export const BACKGROUND_MAX_BYTES = 2 * 1024 * 1024;

/** Image types accepted for the workspace background. */
export const BACKGROUND_MIME_TYPES = ['image/png', 'image/jpeg', 'image/webp'] as const;
export type BackgroundMimeType = (typeof BACKGROUND_MIME_TYPES)[number];

/** Effective defaults for an account with no stored row. */
export interface AppearanceDefaults {
  theme: ThemeId;
  backgroundOpacity: number;
}

/** Resolved appearance of one account. */
export interface AccountAppearance {
  theme: ThemeId;
  backgroundMime: BackgroundMimeType | null;
  backgroundBytes: Uint8Array | null;
  backgroundOpacity: number;
  updatedAt: number | null;
}

/** Sparse update accepted by `saveAppearance` (`undefined` keeps the column). */
export interface AppearancePatch {
  theme?: ThemeId;
  /** `null` removes the stored background; `{mimeType, bytes}` replaces it. */
  background?: {mimeType: BackgroundMimeType; bytes: Uint8Array} | null;
  backgroundOpacity?: number;
}

/** What `GET /api/settings/appearance/background` serves. */
export interface BackgroundImage {
  mime: BackgroundMimeType;
  bytes: Uint8Array;
  updatedAt: number;
}

const TABLE_SQL = `
  CREATE TABLE IF NOT EXISTS account_appearance (
    account_id TEXT PRIMARY KEY,
    theme TEXT NOT NULL DEFAULT 'light',
    background_mime TEXT,
    background_bytes BLOB,
    background_opacity REAL,
    updated_at INTEGER
  );
`;

let tableReady = false;

function ensureTable(): void {
  if (tableReady) return;
  db.exec(TABLE_SQL);
  tableReady = true;
}

interface AppearanceRow {
  theme: string | null;
  background_mime: string | null;
  background_bytes: unknown;
  background_opacity: number | null;
  updated_at: number | null;
}

function readRow(accountId: string): AppearanceRow | undefined {
  ensureTable();
  return db
    .prepare(
      `SELECT theme, background_mime, background_bytes, background_opacity, updated_at
         FROM account_appearance WHERE account_id = ?`,
    )
    .get(accountId) as unknown as AppearanceRow | undefined;
}

function isBackgroundMime(value: unknown): value is BackgroundMimeType {
  return typeof value === 'string' && (BACKGROUND_MIME_TYPES as readonly string[]).includes(value);
}

/** Valid stored opacity, or the default when the column is NULL/out of range. */
function normalizeOpacity(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1) {
    return DEFAULT_BACKGROUND_OPACITY;
  }
  return value;
}

function storedTheme(row: AppearanceRow | undefined): ThemeId {
  return isThemeId(row?.theme) ? row.theme : DEFAULT_THEME;
}

function storedBackground(
  row: AppearanceRow | undefined,
): {mime: BackgroundMimeType; bytes: Uint8Array} | null {
  if (!row || !isBackgroundMime(row.background_mime) || row.background_bytes === null) return null;
  const bytes = toBytes(row.background_bytes);
  if (!bytes || bytes.byteLength === 0) return null;
  return {mime: row.background_mime, bytes};
}

/** Effective defaults, echoed in every GET/PUT response as `defaults`. */
export function appearanceDefaults(): AppearanceDefaults {
  return {theme: DEFAULT_THEME, backgroundOpacity: DEFAULT_BACKGROUND_OPACITY};
}

/**
 * Resolves one account's appearance: the stored row when present, otherwise the
 * defaults (light, no background, opacity 0.35).
 */
export function getAppearance(accountId: string): AccountAppearance {
  const row = readRow(accountId);
  const background = storedBackground(row);
  return {
    theme: storedTheme(row),
    backgroundMime: background?.mime ?? null,
    backgroundBytes: background?.bytes ?? null,
    backgroundOpacity: normalizeOpacity(row?.background_opacity),
    updatedAt: row?.updated_at ?? null,
  };
}

/**
 * Applies a validated patch and returns the resulting appearance.
 *
 * `updated_at` is strictly increasing per account (even within the same
 * millisecond), so the `?v=<updated_at>` background URL always changes when the
 * image is replaced and caches are busted deterministically. It also bumps on a
 * theme/opacity-only save, which is harmless (the URL changes, the bytes don't).
 */
export function saveAppearance(accountId: string, patch: AppearancePatch): AccountAppearance {
  ensureTable();
  const current = readRow(accountId);
  const updatedAt = Math.max(Date.now(), (current?.updated_at ?? 0) + 1);

  const theme = patch.theme ?? storedTheme(current);

  let backgroundMime: string | null = current?.background_mime ?? null;
  let backgroundBytes: unknown = current?.background_bytes ?? null;
  if (patch.background === null) {
    backgroundMime = null;
    backgroundBytes = null;
  } else if (patch.background !== undefined) {
    backgroundMime = patch.background.mimeType;
    backgroundBytes = patch.background.bytes;
  }
  // Never keep a MIME type without bytes (or bytes without a valid type): a
  // removed/torn background resolves to "none" instead of a broken URL.
  if (backgroundBytes === null || backgroundMime === null) {
    backgroundMime = null;
    backgroundBytes = null;
  }

  const backgroundOpacity =
    patch.backgroundOpacity !== undefined
      ? patch.backgroundOpacity
      : normalizeOpacity(current?.background_opacity);

  db.prepare(
    `INSERT INTO account_appearance
       (account_id, theme, background_mime, background_bytes, background_opacity, updated_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(account_id) DO UPDATE SET
       theme = excluded.theme,
       background_mime = excluded.background_mime,
       background_bytes = excluded.background_bytes,
       background_opacity = excluded.background_opacity,
       updated_at = excluded.updated_at`,
  ).run(
    accountId,
    theme,
    backgroundMime,
    backgroundBytes as never,
    backgroundOpacity,
    updatedAt,
  );

  return getAppearance(accountId);
}

/** The background image served by `GET /api/settings/appearance/background`. */
export function getBackground(accountId: string): BackgroundImage | null {
  const row = readRow(accountId);
  const background = storedBackground(row);
  if (!background) return null;
  return {
    mime: background.mime,
    bytes: background.bytes,
    updatedAt: row?.updated_at ?? Date.now(),
  };
}
