/**
 * Appearance module: per-account theme + optional workspace background (see
 * docs/appearance.md).
 *
 * - `themes.ts`  theme presets (ids, names, picker swatches)
 * - `store.ts`   lazily created `account_appearance` table, defaults, background read
 * - `image.ts`   background upload validation (PNG/JPEG/WebP, ≤2 MiB), ETag
 * - `routes.ts`  GET/PUT /api/settings/appearance + session-protected background
 */

export {appearanceRoutes, appearanceResponse} from './routes.js';
export {
  BACKGROUND_MAX_BYTES,
  BACKGROUND_MIME_TYPES,
  DEFAULT_BACKGROUND_OPACITY,
  DEFAULT_THEME,
  THEMES,
  THEME_IDS,
  THEME_ORDER,
  appearanceDefaults,
  getAppearance,
  getBackground,
  isThemeId,
  saveAppearance,
  themeIdList,
  type AccountAppearance,
  type AppearanceDefaults,
  type AppearancePatch,
  type BackgroundImage,
  type BackgroundMimeType,
  type ThemeId,
  type ThemePreset,
  type ThemeSwatches,
} from './store.js';
export {backgroundEtag, parseBackgroundInput, sniffBackgroundMime} from './image.js';
