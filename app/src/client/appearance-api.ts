/**
 * Per-account appearance: API calls + theme/background application helpers.
 *
 * The theme and optional workspace background belong to the *acting account*
 * (the mailbox selected in the topbar switcher), so every part of the shell
 * that changes the acting account must re-read them:
 *
 *   - boot: `readCachedAppearance() ?? APPEARANCE_DEFAULT` seeds App's state
 *     (before the first render, so a reload paints the saved theme)
 *   - after /api/me confirms a session: `refreshAppearance()` in the workspace
 *   - when `accounts.current` changes (topbar switch, Admin → Accounts switch)
 *   - after Settings saves: `APPEARANCE_CHANGED_EVENT` → refetch
 *   - logout / 401: back to the light default + clear the cache
 *
 * The shell renders `.app` with `data-theme="<id>"` + `data-has-bg` and the
 * `--app-bg-*` custom properties (see `appearanceStyle()`); styles.css owns all
 * colours, translucency and image layering. `data-theme` sits on `.app` — not
 * `<html>` — because Astryx's `Theme` wrapper (main.tsx, fixed to `mode="light"`)
 * syncs `<html data-theme="light">` on mount and would overwrite ours. The
 * login page renders no `.app` and keeps the light `:root` tokens.
 *
 * A small localStorage cache (`dino-mail:appearance:v1`, keyed by account id)
 * makes reloads paint the saved theme before `/api/settings/appearance` answers;
 * the server remains the source of truth and overwrites the cache on every
 * fetch/save. It stores no secrets, only theme id + background URL/opacity.
 */

export type BackgroundMimeType = 'image/png' | 'image/jpeg' | 'image/webp';

/** Accepted background uploads and their client-side limit (mirrors the server). */
export const BACKGROUND_MAX_BYTES = 2 * 1024 * 1024;
export const BACKGROUND_ACCEPT = 'image/png,image/jpeg,image/webp';

/** Default image visibility when the server has no stored opacity. */
export const DEFAULT_BACKGROUND_OPACITY = 0.35;

/** One theme card from GET /api/settings/appearance → `themes`. */
export interface ThemeSwatches {
  bg: string;
  surface: string;
  ink: string;
  accent: string;
}

export interface ThemePreset {
  id: string;
  name: string;
  description: string;
  isDark: boolean;
  swatches: ThemeSwatches;
}

/** GET/PUT /api/settings/appearance: the acting account's appearance. */
export interface Appearance {
  /** Mailbox these preferences belong to (the acting account). */
  accountId: string;
  theme: string;
  themes: ThemePreset[];
  /** Same-origin, session-protected URL with `?v=<updatedAt>`, or null. */
  backgroundUrl: string | null;
  hasBackground: boolean;
  backgroundOpacity: number;
  defaults: {theme: string; backgroundOpacity: number};
  updatedAt: number | null;
}

/** Sparse update accepted by PUT /api/settings/appearance. */
export interface AppearancePatch {
  theme?: string;
  /** `null` removes the stored background; `{mimeType, contentBase64}` replaces it. */
  background?: {mimeType: BackgroundMimeType; contentBase64: string} | null;
  backgroundOpacity?: number;
}

/** What `applyAppearance` needs; also what the cache stores per account. */
export interface AppearanceVisual {
  theme: string;
  backgroundUrl: string | null;
  hasBackground: boolean;
  backgroundOpacity: number;
}

export const APPEARANCE_DEFAULT: AppearanceVisual = {
  theme: 'light',
  backgroundUrl: null,
  hasBackground: false,
  backgroundOpacity: DEFAULT_BACKGROUND_OPACITY,
};

/** Window event fired after Settings saves (or someone wants a refresh). */
export const APPEARANCE_CHANGED_EVENT = 'dino-mail:appearance-changed';

/** A failed call, with the machine code the server returned (or a fetch fallback). */
export interface ApiFailure {
  ok: false;
  status: number;
  error: string;
  message: string;
}

export type ApiResult<T> = {ok: true; data: T} | ApiFailure;

const FRIENDLY_MESSAGE: Record<string, string> = {
  unauthenticated: 'Your session expired. Reload the page and sign in again.',
  forbidden: 'Your role does not allow this action.',
  invalid_theme: 'Pick one of the available themes.',
  invalid_opacity: 'Background opacity must be between 0% and 100%.',
  invalid_background: 'Upload a PNG, JPEG or WebP image.',
  background_too_large: 'Background images can be up to 2 MiB.',
  invalid_request: 'The server rejected the request.',
  network_error: 'Could not reach the server.',
};

function messageFor(status: number, code: string, serverMessage: unknown): string {
  if (typeof serverMessage === 'string' && serverMessage.length > 0) return serverMessage;
  const friendly = FRIENDLY_MESSAGE[code];
  if (friendly) return friendly;
  return `Request failed with HTTP ${status}.`;
}

async function request<T>(path: string, init?: RequestInit): Promise<ApiResult<T>> {
  try {
    const response = await fetch(path, {
      credentials: 'same-origin',
      cache: 'no-store',
      ...init,
    });
    const parsed: unknown = await response.json().catch(() => null);
    if (response.ok) return {ok: true, data: (parsed ?? {}) as T};
    const body = (parsed ?? {}) as {error?: unknown; message?: unknown};
    const code = typeof body.error === 'string' ? body.error : `http_${response.status}`;
    return {
      ok: false,
      status: response.status,
      error: code,
      message: messageFor(response.status, code, body.message),
    };
  } catch {
    return {
      ok: false,
      status: 0,
      error: 'network_error',
      message: FRIENDLY_MESSAGE.network_error ?? 'Could not reach the server.',
    };
  }
}

/** GET /api/settings/appearance — the acting account's theme + background state. */
export function fetchAppearance(): Promise<ApiResult<Appearance>> {
  return request<Appearance>('/api/settings/appearance');
}

/** PUT /api/settings/appearance — save theme, background and/or opacity. */
export function saveAppearance(patch: AppearancePatch): Promise<ApiResult<Appearance>> {
  return request<Appearance>('/api/settings/appearance', {
    method: 'PUT',
    headers: {'content-type': 'application/json'},
    body: JSON.stringify(patch),
  });
}

function clampOpacity(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return DEFAULT_BACKGROUND_OPACITY;
  return Math.min(1, Math.max(0, value));
}

/** Strips characters that could break out of the CSS `url("…")` value. */
function safeCssUrl(value: string): string {
  return value.replace(/["\\\r\n]/g, '');
}

/** Normalised theme id for `.app[data-theme]`; never empty. */
export function themeIdOf(visual: AppearanceVisual): string {
  return typeof visual.theme === 'string' && visual.theme.trim().length > 0
    ? visual.theme.trim()
    : APPEARANCE_DEFAULT.theme;
}

/** True when a background image should be rendered behind the workspace. */
export function hasVisibleBackground(visual: AppearanceVisual): boolean {
  return (
    visual.hasBackground === true &&
    typeof visual.backgroundUrl === 'string' &&
    visual.backgroundUrl.trim().length > 0
  );
}

/** Inline CSS custom properties for the `.app` root driving `.app-bg`. */
export type AppearanceStyle = Record<string, string>;

/**
 * `--app-bg-image` + `--app-bg-scrim` for `.app`.
 *
 * The scrim alpha is `1 - opacity`: 0 opacity hides the image completely (the
 * scrim paints the theme `--bg`), 1 shows it at full strength behind the
 * translucent panels. `data-has-bg` (set from `hasVisibleBackground`) toggles
 * the glass rules in styles.css.
 */
export function appearanceStyle(visual: AppearanceVisual): AppearanceStyle {
  const opacity = clampOpacity(visual.backgroundOpacity);
  const url = hasVisibleBackground(visual)
    ? safeCssUrl((visual.backgroundUrl as string).trim())
    : '';
  return {
    '--app-bg-image': url.length > 0 ? `url("${url}")` : 'none',
    // No image => no scrim either (0 alpha, the var is unused without .app-bg).
    '--app-bg-scrim':
      url.length > 0 ? String(Math.round((1 - opacity) * 1000) / 1000) : '0',
    '--app-bg-opacity': String(Math.round(opacity * 1000) / 1000),
  };
}

/** Extracts the visual (cacheable) subset from an API response. */
export function visualFromAppearance(appearance: Appearance): AppearanceVisual {
  return {
    theme: appearance.theme,
    backgroundUrl: appearance.backgroundUrl,
    hasBackground: appearance.hasBackground,
    backgroundOpacity: appearance.backgroundOpacity,
  };
}

// ---------------------------------------------------------------------------
// Per-account cache (localStorage; never the source of truth)
// ---------------------------------------------------------------------------

const CACHE_KEY = 'dino-mail:appearance:v1';

interface AppearanceCache {
  version: 1;
  /** Account whose visual was applied last — used for pre-paint on reload. */
  last: string | null;
  accounts: Record<string, AppearanceVisual>;
}

function emptyCache(): AppearanceCache {
  return {version: 1, last: null, accounts: {}};
}

function readCache(): AppearanceCache {
  try {
    if (typeof localStorage === 'undefined') return emptyCache();
    const raw = localStorage.getItem(CACHE_KEY);
    if (!raw) return emptyCache();
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null) return emptyCache();
    const record = parsed as Partial<AppearanceCache>;
    if (record.version !== 1 || typeof record.accounts !== 'object' || record.accounts === null) {
      return emptyCache();
    }
    const accounts: Record<string, AppearanceVisual> = {};
    for (const [accountId, value] of Object.entries(record.accounts)) {
      if (typeof value !== 'object' || value === null) continue;
      const visual = value as Partial<AppearanceVisual>;
      if (typeof visual.theme !== 'string') continue;
      accounts[accountId] = {
        theme: visual.theme,
        backgroundUrl: typeof visual.backgroundUrl === 'string' ? visual.backgroundUrl : null,
        hasBackground: visual.hasBackground === true,
        backgroundOpacity: clampOpacity(visual.backgroundOpacity),
      };
    }
    return {
      version: 1,
      last: typeof record.last === 'string' && accounts[record.last] ? record.last : null,
      accounts,
    };
  } catch {
    return emptyCache();
  }
}

function writeCache(cache: AppearanceCache): void {
  try {
    if (typeof localStorage === 'undefined') return;
    localStorage.setItem(CACHE_KEY, JSON.stringify(cache));
  } catch {
    // Private mode / quota: the cache is an optimisation only.
  }
}

/**
 * The cached visual for one account, or for the last applied account when
 * `accountId` is omitted/null. Returns null when nothing is cached.
 */
export function readCachedAppearance(accountId?: string | null): AppearanceVisual | null {
  const cache = readCache();
  if (accountId) return cache.accounts[accountId] ?? null;
  return cache.last ? (cache.accounts[cache.last] ?? null) : null;
}

/** Remembers the server's answer as the pre-paint visual for that account. */
export function rememberAppearance(appearance: Appearance): void {
  const cache = readCache();
  cache.accounts[appearance.accountId] = visualFromAppearance(appearance);
  cache.last = appearance.accountId;
  writeCache(cache);
}

/** Drops the cache (logout / expired session) so the next visitor sees light. */
export function clearAppearanceCache(): void {
  try {
    if (typeof localStorage !== 'undefined') localStorage.removeItem(CACHE_KEY);
  } catch {
    // ignore
  }
}

/** Tells the shell that appearance changed; it refetches + re-applies. */
export function notifyAppearanceChanged(): void {
  if (typeof window === 'undefined') return;
  window.dispatchEvent(new CustomEvent(APPEARANCE_CHANGED_EVENT));
}
