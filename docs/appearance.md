# Appearance — per-account themes and workspace background

DinoMail supports **Light**, **Dark**, **Sand**, **Ocean** and **Midnight** themes
plus an optional workspace background image, chosen in **Settings → Appearance**
(`/settings?view=appearance`; also reachable from `/settings` via the
Appearance tab — see [`settings.md`](settings.md)). Every choice belongs to
one mailbox: switching accounts in the topbar switches the theme and background
with it. The login/setup page always uses the original light look.

- Server: `app/src/server/appearance/**` (mounted in `app/src/server/app.ts`)
- Client: `app/src/client/appearance-api.ts`, `app/src/client/App.tsx`,
  `app/src/client/screens/Settings.tsx`, `app/src/client/settings-extra.css`,
  `app/src/client/styles.css`, `app/src/client/BrandMark.tsx`
- Tests: `app/scripts/appearance-smoke.mjs` (API) and
  `app/scripts/appearance-ui-smoke.mjs` (headless Chrome + screenshots)
- Screenshots: `docs/screens/appearance.png`, `dark-mail.png`,
  `dark-calendar.png`, `dark-admin.png`, `theme-sand.png`, `background.png`

## What the user sees

**Settings → Appearance** (its own view at `/settings?view=appearance`):

1. Five theme cards with a miniature swatch, name, description and a radio
   selection (arrow keys move the selection). Clicking a card previews the theme
   on the page immediately.
2. **Background image**: upload (PNG/JPEG/WebP, ≤ 2 MiB), preview, Replace,
   Remove/Undo remove. Again, the workspace behind the settings page previews it
   live.
3. **Background opacity** slider (0–100%, default 35%): 0% hides the image,
   100% shows it at full strength behind the translucent panels.
4. **Save appearance** persists everything for the mailbox shown in the note
   ("Saved per mailbox: you are editing …"). The inline notice confirms what was
   saved, e.g. `Appearance saved: Dark with a background image for
   adrian@mail.staticlabs.ro. Switching accounts switches the appearance.`

Nothing is persisted until **Save**; leaving the Appearance view (or Settings)
with an unsaved preview restores the saved appearance and discards the drafts.
The topbar avatar menu and the command palette keep working unchanged.

- **Login/setup** (`/` when signed out, `?invite=`, `?reset=`) is always light
  with the dark brand mark and no background.
- **Logout** and an expired session reset the shell to light and clear the
  cached appearance, so the next person on the browser never inherits it.
- **Booking** (`/booking`, while signed in) is inside the app shell and follows
  the acting account's theme/background like Mail, Calendar and Admin.

## Per-account model

The row is keyed by the **acting account** — the mailbox selected by the topbar
switcher, i.e. the same account the mail, calendar, identity and app-password
settings act on (signed `morrow_account` cookie, falling back to the session
account). Examples verified by the tests:

| Action | Account A (`adrian@…`) | Account B (`ana@…`) |
| --- | --- | --- |
| B's own login | dark + PNG background, opacity 0.6 | light, no background (defaults) |
| B saves Ocean + JPEG + 0.25 | unchanged (dark + PNG) | ocean + JPEG + 0.25 |
| Owner switches topbar to B | — | reads/edits B's appearance (`accountId` = B) |
| Owner switches back to A | dark + PNG + 0.6 | — |
| Owner saves Sand for B | unchanged | sand, no background |
| B unauthenticated/other-session request to A's background URL | — | 404 (never A's bytes) |

Permission rules mirror sender identity:

- **GET** (and the background bytes) need a session and `read` on the acting
  account (`actingAccount` in `mail/routes.ts`).
- **PUT** needs `read_write` on the acting account, and — like sender identity —
  editing your own account is always allowed while editing a different
  (switched-to) account needs owner/admin. A read-only grantee can view the
  shared account's theme (so the UI follows the mailbox) but gets `403` on PUT.

### Immediate application and flash avoidance

- `App` holds the committed visual (`AppearanceVisual`) and an optional Settings
  preview. `.app` renders `data-theme`, `data-has-bg` and the `--app-bg-*`
  variables from that state; `styles.css` does the rest.
- **Boot/reload**: `App` seeds its state from the localStorage cache
  (`dino-mail:appearance:v1`, per account) before the first render, so a dark or
  background-enabled reload paints the saved theme on the first `.app` frame
  (the brief loading splash is themed too). The workspace then replaces the
  cached visual with the server's answer; the server is always the source of
  truth.
- **Login**: the login page stays light; right after a successful login the
  shell reads `/api/settings/appearance` before entering the workspace, so the
  first workspace frame already uses the mailbox's theme instead of flashing
  light.
- **Account switch** (topbar or Admin → Accounts): the target account's cached
  visual (or the light default, no background) is committed immediately, then
  the server's answer arrives; the previous account's theme/background never
  persists.
- **Settings save**: Settings commits the response, updates the cache, and
  fires `APPEARANCE_CHANGED_EVENT`; the shell refetches and re-applies.
- **Logout / 401 / `?invite` / `?reset`**: state returns to the light default
  and the cache is removed.

`data-theme` is placed on **`.app`**, not `<html>`. Astryx's `Theme` wrapper
(`app/src/client/main.tsx`, fixed `mode="light"`) syncs `<html data-theme="light">`
on mount and owns that attribute; the theme tokens are therefore scoped to
`.app[data-theme="…"]` and the login page (no `.app`) keeps the light `:root`
defaults. The public favicon/`dino-mail-mark.svg` are untouched; `BrandMark.tsx`
renders with `currentColor` driven by `--brand-mark` (dark `#161414` on light
themes, light on `dark`/`midnight`, theme ink on `sand`/`ocean`).

## Storage

Created lazily and idempotently on first use; the shared `db.ts` schema is not
modified and no backfill is needed. Accounts without a row resolve to the
defaults (`light`, no background, opacity `0.35`), so existing installations
keep the original look after deploy.

```sql
CREATE TABLE IF NOT EXISTS account_appearance (
  account_id TEXT PRIMARY KEY,
  theme TEXT NOT NULL DEFAULT 'light',
  background_mime TEXT,          -- image/png | image/jpeg | image/webp
  background_bytes BLOB,         -- raw image bytes, ≤ 2 MiB
  background_opacity REAL,       -- 0..1, default 0.35 when NULL
  updated_at INTEGER
);
```

- `updated_at` is strictly increasing per account (even within one
  millisecond) and is the cache-busting version of the background URL
  (`?v=<updated_at>`); every save bumps it.
- `background: null` clears both `background_mime` and `background_bytes` and
  keeps the theme and opacity; the next upload reuses the stored opacity.
- Backups/restores enumerate SQLite user tables dynamically, so
  `account_appearance` (including the image bytes) is included in
  `scripts/backup.mjs` exports and `POST /api/admin/restore` imports
  automatically, like `account_identity`.

## Themes

`app/src/server/appearance/themes.ts` is the single source of truth for the
accepted ids and for the picker metadata returned in `themes`:

| id | Name | Family | `--bg` | `--surface` | `--ink` | `--accent` |
| --- | --- | --- | --- | --- | --- | --- |
| `light` | Light | light | `#F2F2F3` | `#FFFFFF` | `#141414` | `#141414` |
| `dark` | Dark | dark | `#101113` | `#181A1D` | `#EDEEF0` | `#F2F3F5` |
| `sand` | Sand | light | `#EDE7DC` | `#FBF8F2` | `#2B2620` | `#7A4A2B` |
| `ocean` | Ocean | light | `#E9EEF5` | `#FFFFFF` | `#0F1B2A` | `#17527F` |
| `midnight` | Midnight | dark (AMOLED) | `#000000` | `#0B0C0F` | `#F4F5F7` | `#8B7CFF` |

The swatches above are only the picker preview; the full palettes live in
`styles.css` under `.app[data-theme="<id>"]`. Every colour in the app is routed
through the token block in `:root` — adding a theme means adding its id to
`themes.ts` and a token block to `styles.css` (no per-screen work).

Token groups (all overridden per theme):

- base: `--bg`, `--bg-rgb`, `--surface`, `--surface-rgb`, `--muted`,
  `--muted-rgb`, `--line`, `--line2`, `--ink`, `--ink2`, `--ink3`, `--ink4`
- actions: `--accent`, `--on-accent`, `--on-accent-soft`, `--danger`,
  `--on-danger`, `--info`, `--success`, `--warning`, `--error`
- interactive/surfaces: `--hover`, `--hover-border`, `--nav-hover`,
  `--row-hover`, `--active`, `--active-border`, `--control-border`,
  `--focus-border`, `--unread-bg`, `--table-head-bg`, `--muted-cell`,
  `--skeleton`, `--info-surface`, `--link`, `--scrim`
- chips/badges/avatars: `--chip-bg`, `--chip-ink`, `--chip-hover`,
  `--chip-accent-bg`, `--chip-accent-ink`, `--avatar-bg`, `--avatar-ink`,
  `--ok-bg`, `--ok-ink`, `--warn-bg`, `--warn-ink`, `--info-bg`, `--info-ink`,
  `--err-bg`, `--err-border`
- calendar events: `--ev-bg`, `--ev-ink`, `--ev-g-bg`, `--ev-g-ink`,
  `--ev-w-bg`, `--ev-w-ink`
- composer: `--composer-head-bg`, `--composer-head-ink`
- elevation: `--shadow`, `--shadow-menu`, `--shadow-xl`, `--shadow-modal`,
  `--shadow-panel`, `--shadow-fab` (darkened in dark/midnight; tinted in sand)
- brand: `--brand-mark`
- background compositing: `--panel-alpha`, `--panel-muted-alpha`,
  `--panel-topbar-alpha`, `--panel-blur`, plus inline `--app-bg-image`,
  `--app-bg-scrim`, `--app-bg-opacity` from `appearanceStyle()`

Dark themes are marked `color-scheme: dark` on `.app`; light themes
`color-scheme: light` (native scrollbars/checkboxes follow). Text that inherits
its colour is routed through `#root > * { color: var(--ink) }` and `.app h1–h6
{ color: var(--ink) }` because Astryx's theme wrapper/reset otherwise pins an
inherited `#141414` / `light-dark()` heading colour.

### Hardcoded colours audited

Every literal that previously broke dark was routed through a token:

- `styles.css`: `#FFFFFF`, `#FAFAFB`, `#FCFCFD`, `#F6F6F8`, `#EDEDEF`,
  `#E9E9EC`, `#E2E2E6`, `#DBDBDE`, `#F0F0F1`, `#E9EEF7`, `#33507A`, `#CDE…`
  (badge tints), event/badge pastels, `#101014`, `#DADADA`, shadows and scrims,
  `#005EAE`, `#FAFBFF`, `#C9D6E8`, etc.
- `App.tsx` (dropdown active row, hint boxes, menu shadows), `Settings.tsx`
  (error badge, "shown once" boxes), `Admin.tsx` (inputs, notices, table
  headers, error badges, danger buttons, DNS panel), `Forms.tsx` (error
  notices, danger buttons, endpoint input, active-tab counter), `Domains.tsx`,
  `AccountsAdmin.tsx`, `ComposeDialog.tsx` (close glyph, error banner),
  `Calendar.tsx` (event-editor shadow).
- **Avatars**: `Mail.tsx` and `Admin.tsx` still hash senders/mailboxes onto a
  small pastel inline palette. In dark/midnight/sand/ocean those inline fills
  are overridden by `styles.css` (`.app[data-theme] .av` → `--avatar-bg` /
  `--avatar-ink`), so initials stay readable and match the theme; the light
  theme keeps its original pastel variety. `Mail.tsx` itself was not edited by
  this feature (it is owned by the mail-view work).
- Raw `h1–h6`/`<p>` colours from the Astryx scoped reset are overridden as
  described above.

## Background image

### Upload and validation

`PUT /api/settings/appearance` accepts
`background: {mimeType, contentBase64} | null`:

- declared type must be `image/png`, `image/jpeg` (`image/jpg` tolerated) or
  `image/webp`, and the **magic bytes** must match (PNG signature, JPEG
  `FF D8 FF`, `RIFF….WEBP`); a renamed payload is rejected;
- base64 must be valid (`data:…;base64,` prefix tolerated, whitespace
  stripped); decoded size ≤ **2 MiB** (2 097 152 bytes), otherwise `413`;
- `null` removes the image;
- stored bytes are served verbatim with the sniffed MIME type.

The client mirrors the type/size checks for a fast error message and sends the
same base64 payload. There is no server-side resizing/compression: a 2 MiB
image is stored as-is (the UI note tells users the limit).

### Serving

`GET /api/settings/appearance/background` (and `HEAD`) serves the acting
account's image:

- session required (`401` unauthenticated), acting-account scoped — never
  public, unlike `/api/branding/avatar`; another account's session gets `404`
  when it has no image of its own;
- `404 {error:'not_found'}` when the acting account has no image;
- `Content-Type` = sniffed type, `X-Content-Type-Options: nosniff`;
- `Cache-Control: private, no-store`, `Vary: Cookie`, strong ETag (SHA-256
  prefix) with `If-None-Match` → `304`; `HEAD` returns `Content-Length` only.
  `no-store` guarantees switching accounts can never show the previous
  account's image from cache; the `?v=<updated_at>` query in `backgroundUrl`
  busts on every change.

`backgroundUrl` in the appearance response is same-origin and relative:
`/api/settings/appearance/background?v=<updated_at>` (the app is served from
the same origin, so the browser sends the session cookie for the `<img>`
preview and the CSS background layer).

### Compositing and readable surfaces

The background is not a body background — it is a fixed layer **inside** `.app`:

```html
<div class="app" data-theme="dark" data-has-bg="true"
     style="--app-bg-image:url(&quot;/api/settings/appearance/background?v=…&quot;);
            --app-bg-scrim:0.35; --app-bg-opacity:0.65">
  <div class="app-bg" aria-hidden="true"></div>
  …
</div>
```

```css
.app{position:relative;isolation:isolate}
.app-bg{position:fixed;inset:0;z-index:-1;pointer-events:none;
  background-color:var(--bg);                 /* under transparent PNGs */
  background-image:var(--app-bg-image);background-size:cover;
  background-position:center;background-repeat:no-repeat}
.app-bg::after{content:"";position:absolute;inset:0;
  background:rgba(var(--bg-rgb),var(--app-bg-scrim))}
```

- `--app-bg-scrim` = `1 - backgroundOpacity`: at 0% opacity the scrim paints
  the theme `--bg` (image invisible); at 100% the image shows undimmed behind
  the panels; default 35% → scrim `0.65`.
- With `.app[data-has-bg="true"]`, `.app` becomes transparent and the chrome
  turns into theme-tinted glass with `backdrop-filter: blur(14px) saturate(1.05)`:
  `.topbar`, `.side`, `.list`, `.reader`, `.admin`, `.calwrap`, `.upcoming`,
  `.booking` use `rgba(var(--surface-rgb), var(--panel-alpha))` /
  `rgba(var(--muted-rgb), var(--panel-muted-alpha))`. The big inner surfaces
  (`.calgrid`, `.day`, `.mtable`, `.dowrow`) go transparent so the outer panel
  is the single translucent layer and the image stays visible across
  calendar/admin instead of compounding opacity; `.day.muted` and `.mhead` get
  light translucent fills for their stripes.
- Cards (`.mailcard`), chips/badges, inputs, the compose dialog, the command
  palette and centered modals keep their own `--surface` so content is always
  readable; the topbar dropdown, event editor and overlays sit above the glass
  with their own surface/scrim.
- Dark/midnight also lift their secondary inks while a background is active
  (`.app[data-has-bg="true"][data-theme="dark"]` / `…[data-theme="midnight"]`:
  `--ink`/`--ink2`/`--ink3`/`--ink4`). Panel alphas: light .72/.68/.8, dark
  .78/.76/.82, sand/ocean .74/.7/.82, midnight .88/.86/.9 (panel/muted/topbar).
- Worst-case readability: the tests composite a **pure white image at 100%
  opacity** under the scrim and assert ratios against the panel tint. For
  `dark` with the lifted inks: opacity 35% → ink 13.0 / ink2 9.9 / ink3 7.3;
  65% → 10.4 / 7.9 / 5.8; 80% → 9.2 / 7.0 / 5.1; 100% → 7.8 / 5.9 / 4.35.
  `midnight` at 100% → 11.6 / 9.0 / 6.7. Light/sand/ocean badges/insets stay on
  their own theme tints.
- The Settings page preview uses the same `.app` state (data URL in
  `--app-bg-image`), so the glass effect is visible while choosing the image.

## API

All endpoints are same-origin, JSON unless noted, and session-authenticated.

### `GET /api/settings/appearance`

```json
{
  "accountId": "…",
  "theme": "dark",
  "themes": [
    {"id": "light", "name": "Light", "description": "…", "isDark": false,
     "swatches": {"bg": "#F2F2F3", "surface": "#FFFFFF", "ink": "#141414", "accent": "#141414"}},
    {"id": "dark", "name": "Dark", "description": "…", "isDark": true, "swatches": {…}}
  ],
  "backgroundUrl": "/api/settings/appearance/background?v=1797374090826",
  "hasBackground": true,
  "backgroundOpacity": 0.65,
  "defaults": {"theme": "light", "backgroundOpacity": 0.35},
  "updatedAt": 1797374090826
}
```

`backgroundUrl` is `null` when the mailbox has no image; `updatedAt` is `null`
until the account saves anything (no row yet). `accountId` is the acting
account (used by the client cache). `themes` is the picker catalogue in display
order.

### `PUT /api/settings/appearance`

Body: `{theme?, background?, backgroundOpacity?}`. Sparse: omitted fields keep
their stored value (or default for a new row); `{}`/unknown-only echoes the
current state without creating a row.

```bash
# theme + opacity only (keeps the existing background)
curl -s -X PUT http://127.0.0.1:3000/api/settings/appearance \
  -H 'content-type: application/json' -b cookies.txt \
  -d '{"theme":"sand","backgroundOpacity":0.5}'

# upload a background (PNG/JPEG/WebP, ≤ 2 MiB, base64)
curl -s -X PUT http://127.0.0.1:3000/api/settings/appearance \
  -H 'content-type: application/json' -b cookies.txt \
  -d "{\"theme\":\"dark\",\"backgroundOpacity\":0.65,\"background\":{\"mimeType\":\"image/png\",\"contentBase64\":\"$(base64 -i bg.png)\"}}"

# remove the background (keeps theme + opacity)
curl -s -X PUT http://127.0.0.1:3000/api/settings/appearance \
  -H 'content-type: application/json' -b cookies.txt -d '{"background":null}'
```

Returns the same shape as GET (with the acting account's state and a new
`updatedAt` / `backgroundUrl` version). Errors: `400 {error, message}` for
`invalid_request` (non-JSON/non-object body), `invalid_theme` (unknown or
non-string id), `invalid_opacity` (not a number in `0..1`),
`invalid_background` (wrong shape/type, bad base64, magic-byte mismatch,
declared type mismatch); `413 background_too_large` over 2 MiB; `401` without a
session; `403` when the acting account is not editable (read-only grant, or a
member trying to edit a switched-to account).

### `GET|HEAD /api/settings/appearance/background`

Serves the acting account's raw image (`200`, MIME type, ETag, `no-store`);
`304` on matching `If-None-Match`; `404` when none; `401` without a session.
See [Serving](#serving).

## Settings UI details

- Section `#appearance` / `data-section="appearance"` before Sender identity.
- Theme cards are buttons with `role="radio"`, `aria-checked`, `data-theme-id`
  and ids `#mm-theme-<id>`, inside a labelled `role="radiogroup"`; Arrow keys
  (plus Home/End) move selection and focus.
- Background controls: `#mm-appearance-bg-upload` (opens the hidden
  `#mm-appearance-bg-input` file chooser, `accept="image/png,image/jpeg,image/webp"`),
  `#mm-appearance-bg-remove` / `#mm-appearance-bg-undo`, preview box
  `#mm-appearance-bg-preview` (image alt "Background preview", `current` /
  `unsaved` badge), opacity slider `#mm-appearance-opacity` with a
  `<output class="range-val">`, and `#mm-appearance-save`.
- The notes state the acting account, that the theme is saved per mailbox and
  follows account switching, and that the login page always starts light.
- Before Save: the notice area reads "Changes preview instantly; Save stores
  them for this mailbox." Error cases (bad file type/size, server errors) appear
  in the same inline notice with an error badge.

## Tests

### API smoke — `node scripts/appearance-smoke.mjs`

Disposable server (`tsx`), real auth, two accounts (owner A + member B with
their own password and session), no build/Chrome needed. 43 checks covering:

- unauthenticated `GET`/`PUT`/background → `401`; defaults with no row
  (`light`, `hasBackground:false`, `backgroundOpacity:0.35`, `updatedAt:null`);
  themes catalogue (`light`, `dark`, `sand`, `ocean`, `midnight`, names,
  descriptions, `isDark`, swatches); `PUT {}` no-op;
- validation: malformed JSON, unknown/non-string theme, opacity out of range or
  non-numeric, unsupported MIME, magic-byte mismatch, bad base64, non-image
  bytes, > 2 MiB → `413`, and nothing persisted on rejected writes;
- save dark + PNG + opacity 0.6; GET reflects it; background bytes exact, type,
  `private, no-store`, `nosniff`, `Vary: Cookie`, ETag, `If-None-Match` → 304,
  `HEAD` + `Content-Length`, unversioned fetch, anonymous → 401;
- partial updates keep the background; `background:null` clears it (404) while
  keeping theme/opacity; PNG/JPEG/WebP accepted (bytes + content types);
- independence: B defaults; B's session gets 404 for A's background URL; B
  saves Ocean + JPEG + 0.25 without touching A; B removes its background while
  A keeps its PNG; B sets Midnight while A stays dark; owner switching to B with
  the `morrow_account` cookie reads/edits B, switching back returns to A;
- SQLite: one `account_appearance` row per account with the documented columns.

### Headless UI smoke — `node scripts/appearance-ui-smoke.mjs`

Run from `app/` after `pnpm build` (the disposable Node server serves
`dist/client`). Uses real auth, two accounts (owner A + member B with a real
login), real SMTP mail and calendar events, and drives the React UI in headless
Chrome (1440×900). 142 checks cover:

- fresh login page (no session, no cache) is light, no background, dark brand
  mark 26×26; favicon + public mark unchanged;
- Settings → Appearance (`/settings?view=appearance`): 5 cards, radio semantics
  + Arrow-key selection/focus,
  descriptions,
  swatches, per-mailbox note, empty background state, 35% default, Save/live
  preview semantics; live preview not persisted before Save;
- Dark preview + Save: tokens/topbar/BrandMark change; persisted; reload keeps
  dark and the cached theme is on `.app` before the first workspace frame;
- dark screens with sampled contrast + "no light/white panel" checks: Mail
  (list, reader, compose dialog), Calendar, Booking, Admin + centered Sending
  modal, Admin → Forms, Settings; BrandMark lightness;
- background upload: preview + live `.app-bg` compositing, preview badge,
  Remove/Undo, opacity live preview and persistence (65% → 80%), server bytes,
  ETag/no-store, 401 anonymous; glass topbar/sidebar/list/reader with blur;
  worst-case white-image contrast audit at 65% and 80%; remove → API
  `hasBackground:false`, bytes `404`, opaque dark surfaces, theme kept;
- account independence in the real UI: switching to B drops A's dark +
  background to B's light default; B saves Sand (warm tokens, dark brand mark);
  B's own session sees Sand while A's session still sees Dark + background;
  switching back to A restores Dark + the same background; logout → light login
  page + cache cleared; logged-out reload stays light; final DB rows;
- no uncaught page exceptions.

It writes `appearance.png`, `dark-mail.png`, `dark-calendar.png`,
`dark-admin.png`, `theme-sand.png` and `background.png` to `docs/screens/`
(override with `SCREENSHOT_DIR`; `BACKGROUND_FILE` can swap in a real photo;
default is a generated 1200×750 sunset PNG). `appearance-smoke.mjs` uses no
Chrome and no screenshots.

### Screenshots

| File | Shows |
| --- | --- |
| [`appearance.png`](screens/appearance.png) | Settings → Appearance view (`/settings?view=appearance`, light): theme cards, background controls, opacity, Save |
| [`dark-mail.png`](screens/dark-mail.png) | Mail list + reader in Dark (BrandMark light, dark cards/panels) |
| [`dark-calendar.png`](screens/dark-calendar.png) | Calendar month + upcoming rail in Dark |
| [`dark-admin.png`](screens/dark-admin.png) | Admin mailboxes table + drawer in Dark |
| [`theme-sand.png`](screens/theme-sand.png) | Account B's Mail in the Sand theme (warm tokens, no background) |
| [`background.png`](screens/background.png) | Account A's Mail in Dark with the uploaded sunset background at 80% opacity behind the translucent panels |

Other theme presets (Ocean, Midnight) are covered by the API/UI checks and the
same token blocks; they are not separately screenshotted.

Existing UI smokes (`branding-ui-smoke`, `forms-ui-smoke`,
`calendar-ui-smoke`, `tag-ui-smoke`, `admin-ui-smoke`) pass against the same
build (light theme unchanged; the Appearance section sits before Sender identity
and does not disturb those flows).

## Gaps, limitations and risks

- **`<html data-theme>` is Astryx's**: because `main.tsx` is fixed to
  `mode="light"` (and out of scope here), Astryx pins `<html data-theme="light">`
  and `color-scheme: light` on the wrapper. DinoMail themes therefore live on
  `.app[data-theme]`; tooling/tests must not read `html[data-theme]` as the
  active theme. Dark scrollbars/native controls follow `.app`'s
  `color-scheme: dark`; the page body behind `.app` is tinted via
  `html:has(.app[data-theme=…]) body` (needs `:has()`; modern browsers).
- **Pre-paint**: the app avoids a light flash for returning users (cached visual
  seeds `.app`, themed loading splash). The very first HTML/CSS paint before
  the JS bundle runs is still the light `:root` background; avoiding that would
  need an inline theme-bootstrap script in `index.html`, which is owned outside
  this feature (and either way a flash of an empty page, not of app content).
- **Backdrop blur**: `backdrop-filter` is used for the glass panels; browsers
  without support still get translucent `rgba` panels (image visible, less
  smooth). `:has()` and `color-scheme` are needed only for the body
  overscroll/native-control polish.
- **Worst case**: readability is verified against a pure white image at 100%
  opacity using the scrim + panel alpha; a user pushing opacity to 100% over
  very bright/busy images gets a louder background, with text still ≥ ~7:1 for
  primary and ≥ ~4.3:1 for muted in the dark themes. Light themes keep their
  original muted-caption contrast (~3.4:1 for `--ink3` on white) at any opacity.
- **Images are not resized/optimised**: a 2 MiB upload is stored and served
  verbatim; no server-side thumbnailing/WebP conversion. The same bytes are
  sent on every fetch (no-store); the `?v=` URL busts on change.
- **One background per account**, no per-screen/per-folder variations and no
  positioning/blur controls (cover/center only).
- **External HTML email** bodies are rendered by the mail-view work in a
  sandboxed iframe that copies the parent's computed tokens; DinoMail's themes
  follow through `.app`'s tokens, but arbitrary sender CSS/colours inside an
  email are the sender's own. Plain-text mail uses the themed `--ink` surface.
- **Hardcoded avatar palettes remain** in `Mail.tsx` (`COLORS`) and `Admin.tsx`
  (`MAILBOX_COLORS`) as light-theme variety; non-light themes override `.av`
  fills/inks in CSS, and the reader/thread avatars in `Mail.tsx` keep a pastel
  circle with dark ink (readable in every theme). Light-theme `.av` still
  inherits the dark ink.
- **Admin drawer avatar** in `Admin.tsx` renders `.av` without fixed dimensions
  (pre-existing layout quirk, visible in light too); not changed here.
- **`docs/screens.md`** describes the design surfaces; Appearance is documented
  here and linked from `docs/screens.md`.
- The "read-only grantee cannot PUT" rule is enforced by `actingAccount` +
  `canManageAppearance` and exercised indirectly (member B edits only B); no
  dedicated ACL-grant UI smoke covers a read-only shared-mailbox appearance
  attempt.

## Deploy notes

- **No migration / env changes**: the table is created lazily on first use;
  existing accounts default to light with no background. No new environment
  variables, routes or reverse-proxy changes. The background URL is same-origin
  and cookie-authenticated, so Caddy/HTTPS needs nothing new.
- **Build + deploy**: `cd app && pnpm typecheck && pnpm build` (client bundle +
  `dist/server`), then the normal deploy (`wrangler deploy` or Docker/VPS via
  the lead's process). `app/src/server/appearance/routes.ts` is mounted in
  `app/src/server/app.ts` (before the SPA fallback; the Node entry mounts
  `mailRoutes` separately, and `appearanceRoutes` needs only the shared `db`).
- **Smoke after deploy** (replace host/cookies):
  - `GET /api/settings/appearance` with a session → `theme:"light"`,
    `hasBackground:false`, 5 themes;
  - PUT a theme, reload, confirm it persists; compare two accounts by switching
    in the topbar; upload a PNG and fetch `backgroundUrl` (expect `200`,
    `image/png`, `private, no-store`); `GET` it without cookies → `401`.
- **Restore/backup**: `account_appearance` rows travel with `backup.mjs` /
  `restore.mjs` (tables are discovered from `sqlite_master`); a restore to an
  older build simply leaves an unused table.
- **Rollback**: removing the routes/UI is backwards compatible; the table can
  stay (ignored by older builds). No existing data is rewritten.
- **Screenshots/docs**: `docs/screens/appearance.png`, `dark-mail.png`,
  `dark-calendar.png`, `dark-admin.png`, `theme-sand.png`, `background.png`
  were regenerated against the final build; `docs/screens.md` links them.

## File map

| Path | Role |
| --- | --- |
| `app/src/server/appearance/themes.ts` | theme ids, names, descriptions, picker swatches |
| `app/src/server/appearance/store.ts` | lazy `account_appearance` table, defaults, get/save, background read |
| `app/src/server/appearance/image.ts` | background validation (PNG/JPEG/WebP magic bytes, ≤2 MiB, base64), ETag |
| `app/src/server/appearance/routes.ts` | `GET/PUT /api/settings/appearance`, background endpoint, acting-account + permission rules |
| `app/src/server/appearance/index.ts` | module exports |
| `app/src/server/app.ts` | mounts `appearanceRoutes` |
| `app/src/client/appearance-api.ts` | API calls, `AppearanceVisual`, `appearanceStyle()`, per-account cache, `APPEARANCE_CHANGED_EVENT` |
| `app/src/client/App.tsx` | `.app` attributes/background layer from state; boot cache; login/account-switch/logout orchestration; Settings preview callbacks |
| `app/src/client/screens/Settings.tsx` | Appearance UI (theme cards, background upload/preview/remove, opacity, Save, notes) |
| `app/src/client/styles.css` | all theme token blocks, glass/background compositing, appearance UI styles, `.av` overrides |
| `app/src/client/BrandMark.tsx` | `currentColor` + `--brand-mark` |
| `app/src/client/screens/{Admin,Forms,Domains,AccountsAdmin,Calendar}.tsx`, `ComposeDialog.tsx` | hardcoded light literals routed through tokens |
| `app/scripts/appearance-smoke.mjs` | API smoke (43 checks) |
| `app/scripts/appearance-ui-smoke.mjs` | headless UI smoke + screenshots |
| `docs/appearance.md` | this document |
| `docs/screens.md` | screens index (links the new screenshots) |
