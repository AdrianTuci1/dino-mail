/**
 * Appearance theme presets.
 *
 * One source of truth for the themes the server accepts and the metadata the
 * Settings → Appearance UI renders (name, description, representative swatches).
 * The actual colours live in `app/src/client/styles.css` as CSS custom
 * properties under `html[data-theme="<id>"]`; this file only validates ids and
 * describes each preset for the picker.
 *
 * Adding a theme means: add the id here + the `html[data-theme="<id>"]` token
 * block in styles.css. The client stores whatever id the server accepts.
 */

export const THEME_IDS = ['light', 'dark', 'sand', 'ocean', 'midnight'] as const;

export type ThemeId = (typeof THEME_IDS)[number];

/** The four colours a picker card previews; mirrors the CSS tokens per theme. */
export interface ThemeSwatches {
  /** `--bg`: page background behind the workspace. */
  bg: string;
  /** `--surface`: primary panels and cards. */
  surface: string;
  /** `--ink`: primary text. */
  ink: string;
  /** `--accent`: primary buttons and selection fills. */
  accent: string;
}

export interface ThemePreset {
  id: ThemeId;
  name: string;
  description: string;
  /** True for dark-family themes; the UI badges them and tests assert contrast. */
  isDark: boolean;
  swatches: ThemeSwatches;
}

export const THEMES: readonly ThemePreset[] = [
  {
    id: 'light',
    name: 'Light',
    description: 'Bright, clean and familiar — the original DinoMail look.',
    isDark: false,
    swatches: {bg: '#F2F2F3', surface: '#FFFFFF', ink: '#141414', accent: '#141414'},
  },
  {
    id: 'dark',
    name: 'Dark',
    description: 'Soft charcoal surfaces with warm-neutral text and muted borders.',
    isDark: true,
    swatches: {bg: '#101113', surface: '#181A1D', ink: '#EDEEF0', accent: '#F2F3F5'},
  },
  {
    id: 'sand',
    name: 'Sand',
    description: 'Warm paper tones with terracotta accents.',
    isDark: false,
    swatches: {bg: '#EDE7DC', surface: '#FBF8F2', ink: '#2B2620', accent: '#7A4A2B'},
  },
  {
    id: 'ocean',
    name: 'Ocean',
    description: 'Cool slate-blue light theme with deep sea accents.',
    isDark: false,
    swatches: {bg: '#E9EEF5', surface: '#FFFFFF', ink: '#0F1B2A', accent: '#17527F'},
  },
  {
    id: 'midnight',
    name: 'Midnight',
    description: 'True-black AMOLED with violet accents for late-night reading.',
    isDark: true,
    swatches: {bg: '#000000', surface: '#0B0C0F', ink: '#F4F5F7', accent: '#8B7CFF'},
  },
];

export const DEFAULT_THEME: ThemeId = 'light';

/** Ids in the order the picker shows them. */
export const THEME_ORDER: readonly ThemeId[] = THEMES.map(theme => theme.id);

export function isThemeId(value: unknown): value is ThemeId {
  return typeof value === 'string' && (THEME_IDS as readonly string[]).includes(value);
}

/** Human-readable list of valid ids for validation errors and docs. */
export function themeIdList(): string {
  return THEME_IDS.join(', ');
}
