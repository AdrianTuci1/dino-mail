# Mail view: HTML bodies and sender avatars

The reader used to render only `messages.body_text`, so any HTML email lost its
layout, branded signature and logos (the "logo-ul nu se vede pe mailbox"
feedback). The mail list and reader also showed only coloured initials, so a
sender's profile image or company logo was never visible ("dacă primim mesaj de
la cineva care are imagine trebuie să vedem imaginea acelei persoane").

This document covers what was added: HTML body storage and safe rendering,
sender-avatar resolution with initials fallback, and the limits of what email
can actually tell us about a sender.

![Mail view: HTML email with signature logo and inline image](screens/mail-html.png)

![Mail view: sender avatars in the list and reader](screens/mail-avatars.png)

## HTML bodies

### Storage: `messages.body_html`

A lazy, idempotent schema addition (no migration step): `src/server/mail/db.ts`
adds the `body_html TEXT` column when a new store is created and `ALTER TABLE
messages ADD COLUMN body_html TEXT` when an existing store file is opened
without it (checked via `PRAGMA table_info(messages)` at store open, so backup /
restore and every entry point see the column).

The column has three states (see `src/server/mail/html.ts`):

| Value | Meaning |
| --- | --- |
| `NULL` | never extracted — legacy row written before this feature |
| `''` (empty string) | known to have no HTML part (plain-text-only mail, text-only sends) |
| HTML string | the HTML body exactly as received/sent (branded signature included) |

Every write path populates it:

| Path | Where | Value |
| --- | --- | --- |
| SMTP inbound / worker ingest | `mail/ingest.ts` (`ingestRaw`) | `postal-mime` `email.html` |
| API send + Sent copy (`local`/`resend`/`smtp`) | `mail/send/index.ts` (`storeSentCopy`) | branded HTML after `prepareOutgoing` (signature/logo footer included) |
| SMTP submission (Apple Mail) | `mail/submission.ts` → `sendMail` | branded HTML of the submitted message |
| Agent reply | `agent/reply.ts` (`storeReplyCopy`) | branded HTML of the reply |
| IMAP APPEND / drafts | `mail/imap.ts` (`insertMessage`, `draftMetadata`) | first inline `text/html` part of the raw MIME |
| IMAP COPY / MOVE | `mail/imap.ts` (`copyRows`) | copied from the source row |
| Composer drafts | `mail/extra-routes.ts` | `draft_meta.html` (`''` when none) |

Legacy rows where `body_html IS NULL` are resolved on read: `bodyHtmlForRow()` /
`bodyHtmlForMessage()` parses `messages.raw` once with `postal-mime` (bounded like
the attachment fallback: 25 MiB raw cap, nesting 64, 2000 parts, 1 MiB headers),
returns the HTML, and caches the result (HTML or the `''` sentinel) back into the
row. A parse failure degrades to "no HTML"; the message stays readable as text.

### DTO / API changes

Additive only; existing fields and shapes are unchanged.

| Endpoint | Change |
| --- | --- |
| `GET /api/mail/message/:id` (and back-compat `GET /api/mail/:id`) | `MailDetail` adds `bodyHtml: string \| null` next to `body`. Legacy rows are extracted/cached on this read. |
| `GET /api/mail/thread/:threadId` | each `messages[]` item adds `bodyHtml: string \| null`. |
| `GET /api/mail/list`, `GET /api/mail/search` | unchanged (no HTML bodies in list payloads; keeps lists light). |
| Agent API `GET /api/agent/messages/:id` | shape unchanged. `bodyHtml` now prefers the stored column for fresh rows; legacy rows still fall back to the bounded raw-MIME parse and cache the result. |
| `GET /api/mail/message/:id/attachments/:index` | new `?inline=1` mode for `cid:` images (see below); `?download=1` and the default JSON shape are unchanged. |
| `GET /api/mail/sender-avatar?email=` | new session-guarded endpoint (see below). |

`bodyHtml` is `null` when the message has no HTML part, so clients can fall back
to `body` without inspecting the raw MIME.

### Safe rendering in the reader (`src/client/screens/Mail.tsx`)

The reader does not inject `bodyHtml` into the app DOM. A client-side sanitizer
(`sanitizeMailHtml`) rebuilds the message from an allowlist into a fresh document,
and the result is rendered in a sandboxed, auto-height iframe (`MailBody`).

**Sanitizer policy**

- Allowed tags: conservative email-HTML set (`a`, `b`, `blockquote`, `br`,
  `center`, `div`, `em`, `font`, `h1`–`h6`, `hr`, `img`, `li`, `ol`, `p`, `pre`,
  `span`, `strong`, `table`/`thead`/`tbody`/`tfoot`/`tr`/`td`/`th`, `u`, `ul`, …).
  Unknown wrappers (e.g. Outlook's `<o:p>`) are unwrapped so their text survives.
- Dropped with content: `script`, `style` (collected and sanitized separately),
  `iframe`/`frame`/`frameset`, `object`/`embed`/`applet`, `form` and all form
  controls, `svg`, `math`, `template`, `noscript`, `link`, `meta`, `base`,
  `title`, `audio`/`video`/`source`/`track`, `canvas`, `dialog`, `portal`, `map`,
  `area`, `param`, `xmp`. HTML comments are dropped.
- Attributes: only an allowlist (`class`, `id`, `style`, `title`, `dir`, `lang`,
  `align`, `valign`, `width`, `height`, `bgcolor`, `color`, `face`, `size`,
  `border`, `cellpadding`, `cellspacing`, `colspan`, `rowspan`, `role`,
  `nowrap`, `scope`, `start`, `datetime`, `alt`), plus validated `href` on `<a>`
  and `src` on `<img>`, and inert `data-*` markers (e.g.
  `data-dino-mail-signature`). No `on*` handler, `srcdoc`, `formaction`,
  `action`, `srcset` or `xlink:href` can survive: they are not in the allowlist.
- Links: absolute `http:`, `https:`, `mailto:` and `tel:` only; everything else
  (`javascript:`, `data:`, relative URLs) is unwrapped to inert text. Valid
  links get `target="_blank"` and `rel="noopener noreferrer nofollow"`; the
  sandbox allows popups so they open in a new tab.
- Images: absolute `http(s)` (remote images are shown by default so signature
  logos work), raster `data:image/(png|jpeg|gif|webp);base64,…` (≤ 4 MB of
  attribute text), and `cid:` references resolved from the message's inline
  attachments. `cid:` matching strips `<…>`, percent-decodes and lowercases the
  Content-ID, and only resolves to raster image parts. Broken/unsafe `src` drops
  the `<img>`; `img` gets `alt=""` when the email gave none.
- CSS: email `<style>` blocks and `style` attributes are kept for layout, but
  `@import`, `expression(`, `javascript:`, `vbscript:`, `-moz-binding` and
  `behavior` are removed, and `url(...)` is kept only for `http(s)` and raster
  `data:image/...` URLs (anything else becomes `none`).
- Plain-text fallback: a message with no HTML (or an HTML body that sanitizes to
  nothing visible) renders the original `.rbody` plain-text view. An HTML
  message gets a small "Plain text" / "HTML" toggle: HTML with images is the
  default, the plain view is always one click away.
- Canvas & dark mode: the email document always renders on a **light canvas**
  (`#ffffff`, default text `#141414`, links `#0b57d0`, `color-scheme: light`),
  independent of the shell's light/dark theme. Base styles come first and the
  email's own `<style>` blocks after them, so sender backgrounds/colours win; the
  sanitizer also captures the email's `<html>`/`<body>` background, text colour
  and inline `style` (validated) and applies them to the frame body. Dark shell +
  light email HTML = readable text, no lost page background; the shell chrome
  (topbar, sidebar, reader header) stays in the active theme.

**Sandbox and isolation**

```html
<iframe
  sandbox="allow-same-origin allow-popups allow-popups-to-escape-sandbox"
  referrerpolicy="no-referrer"
  srcdoc="…sanitized email document…">
```

- No `allow-scripts`, no `allow-forms`, no `allow-top-navigation`: the email
  cannot run script, submit forms or navigate the app tab even if a sanitizer
  bypass existed.
- `allow-popups` + `allow-popups-to-escape-sandbox` let `target="_blank"` links
  open normally in a new tab.
- `allow-same-origin` is deliberate: it lets inline `cid:` images use the
  session-guarded attachment endpoint (cookies), lets the parent measure the
  email's content height for auto-height, and lets the tests inspect the
  rendered DOM. Scripts remain blocked by the sandbox and are stripped by the
  sanitizer, so the message cannot read the app's DOM, storage or cookies.
- `referrerpolicy="no-referrer"` limits referrer leakage to remote image hosts.
- Every email has its own document and stylesheet, so its CSS cannot affect the
  app shell (and the shell's CSS cannot break the email layout).

**Theme handling**

`mail-view.css` uses only the existing shell tokens (`--surface`, `--muted`,
`--line`, `--line2`, `--ink`, `--ink3`, `--info`, …). Theme tokens are scoped to
`.app[data-theme="light|dark|sand|ocean|midnight"]` (the theme work; the login and
setup shells have no `.app` and stay on the `:root` light defaults), so the
reader reads the computed values from `.app` (fallback `documentElement`), not
from `<html>`. Inside the iframe, a base stylesheet reads namespaced variables
(`--mv-ink`, `--mv-surface`, …) that are copied from the parent's *computed*
values of `--ink`, `--surface`, etc. at render time and re-applied when the
shell's theme changes (`MutationObserver` on `.app`, `html` and `body`
attributes plus `prefers-color-scheme`). The base sheet is placed after the
email's own CSS (so generic email `body`/`a`/`img` rules do not override base
readability) and the theme variables last, so an email's own `:root { --ink: … }`
cannot hijack the shell's colours. An email can still use inline styles or
specific class rules to paint its own design; a `display:flow-root` body/root
keeps `scrollHeight` honest for auto-height.

**Reader behaviour kept**

Attachment chips (non-inline parts), reply/forward prefill (built from the plain
`body`), threads, categories/tags, star/read actions, move/delete, drafts and
search are unchanged. `cid:` inline parts stay out of the attachment chips, as
before.

### `cid:` inline images

Inline parts are already stored/linked by ingest and listed by
`GET /api/mail/message/:id/attachments` with `contentId`, `inline` and
`mimeType`; the thread payload carries the same metadata per message. The reader
maps `cid:` references to:

```
/api/mail/message/<messageId>/attachments/<index>?inline=1
```

`?inline=1` serves the decoded bytes with `Content-Disposition: inline`,
`Cache-Control: private, max-age=300` and `X-Content-Type-Options: nosniff` —
but only for raster image types (`png`, `jpeg`, `gif`, `webp`, `avif`, `bmp`,
`x-icon`/`vnd.microsoft.icon`). Any other type (HTML, SVG, PDF, …) answers
`415 inline_not_allowed`: active content can never be served inline from the
app's own origin. `?download=1` (always `attachment` disposition, `no-store`)
and the JSON base64 form still work exactly as before. If the HTML attachment
was not linked in the store, the existing raw-MIME fallback supplies the parts.

### `mail-view.css`

Imported directly from `Mail.tsx` (`import '../mail-view.css'`) so it does not
touch `styles.css` (owned by the theme work). It styles:

- `.mv-av` + `.mv-av-img` + `.mv-av-initials`: initials stay visible until the
  resolved image loads, the image overlays them and fades in; `.mv-av-reader`
  (24 px) and `.mv-av-thread` (20 px) compact slots. All three slots carry the
  existing `.av` class (the list row keeps `.av` for its 30 px layout), so the
  theme work's `.app[data-theme=…] .av` overrides still recolour initials in
  non-light themes; the image overlays either way.
- `.mv-body`, `.mv-bodybar`, `.mv-viewtoggle`: body wrapper and the small
  Plain text/HTML toggle.
- `.mv-html-frame`: sandboxed iframe, auto-height with `max-height:
  min(72vh, 900px)` and internal scroll for very long mail, themed border and
  transparent email background so the reader surface token shows through.
- `.rbody.mv-plain`: the original plain-text typography, unchanged.

## Sender avatars

### Endpoint

`GET /api/mail/sender-avatar?email=<address>` — session-guarded with the same
`mailboxes.read` role as the rest of the reader (`401` unauthenticated, `403`
role without access, `400` malformed/missing address). `HEAD` is supported.

| Response | Meaning |
| --- | --- |
| `200` + image bytes | resolved avatar. `Content-Type` is the sniffed raster type, `X-Content-Type-Options: nosniff`; `Cache-Control: private, max-age=60` for an internal account's fresh image, `private, max-age=86400` for external cached results. |
| `404` `{error:"not_found"}` + `Cache-Control: no-store` | no avatar known; the client keeps/falls back to initials. Misses are cached server-side, not in the browser, so a newly uploaded logo or Gravatar appears on the next load. |
| `400` `{error:"invalid_email"}` | missing/malformed `email`. |

The implementation is `src/server/mail/sender-avatar.ts`; the route is in
`mail/extra-routes.ts`.

### Resolution order

1. **Internal account / alias** — the address is matched against `accounts`
   (exact, case-insensitive) and exact `aliases` rows (`support@domain` →
   account); plus-addressing is handled exact-first then base (`you+news@` →
   `you@`), mirroring inbound routing. The matched account's uploaded identity
   image is read **fresh** from `account_identity` (`getAccountAvatar()` in
   `src/server/branding/store.ts`), not from the cache, so replacing a logo shows
   immediately. This is per-account: two accounts with different uploaded images
   get different avatars, and a member session can see an internal sender's
   avatar. Only bytes/mime/version are returned — no name, email or other
   identity data. The public `GET /api/branding/avatar` endpoint is unchanged and
   still serves the installation-wide default image for email signatures.
2. **Gravatar** (best effort) — `MD5(lowercased trimmed address)` at the fixed
   host `https://secure.gravatar.com/avatar/<hash>?d=404&s=96`. `d=404` means a
   known avatar returns an image and an unknown one returns 404 (so it never
   yields the generic mystery-person placeholder).
3. **Sender domain favicon** (best effort) — fixed public service
   `https://icons.duckduckgo.com/ip3/<domain>.ico` (404 when the domain has no
   icon). It is skipped for:
   - free webmail domains (`gmail.com`, `googlemail.com`, `yahoo.*`, `outlook.com`,
     `hotmail.com`, `live.com`, `icloud.com`, `proton.me`, `gmx.*`, `mail.com`,
     `zoho.com`, `yandex.*`, …): the provider's logo is not the sender's face;
   - non-public/single-label domains: no dot (`localhost`, intranet hosts), IP
     literals, `.local`, `.internal`, `.localhost`, `.arpa`.
4. Otherwise: `404` → initials. An internal account that has **no** uploaded
   image falls through to steps 2–3 (Gravatar/favicon) and then to initials; if
   that account later uploads an image, step 1 wins immediately (the internal
   lookup happens before the cache).

BIMI is not implemented: it needs DNS lookups plus a Verified Mark Certificate
and its logo host is arbitrary, which conflicts with the fixed-host SSRF stance
below. A domain's `favicon.ico` is not fetched from the domain itself for the
same reason. The favicon service is the "domain logo/favicon best-effort" step.

### SSRF safety and upstream validation

- **Fixed hosts only.** The sender address never becomes a host: Gravatar gets
  an MD5 hex path segment, the favicon service gets a validated domain as a path
  segment. No URL from the mail content is fetched, and there is no redirect
  following (`redirect: 'manual'`; any non-200 counts as a miss).
- **IP/domain filtering** as above (no IP literals, single-label or private
  suffixes reach the favicon service).
- **Timeouts and size caps**: 3 s timeout per upstream request (`AbortController`
  + timer) and a 256 KiB body cap, enforced while streaming (`readBoundedBody`).
- **Content validation**: a non-`image/*` declared type is rejected; the bytes
  must sniff as a raster image (PNG/JPEG/GIF/WebP/ICO/BMP/AVIF) regardless of
  the declared type. HTML error pages, SVG and arbitrary payloads can never be
  served as an avatar.
- **Env overrides** exist for tests and self-hosted mirrors:
  `SENDER_AVATAR_GRAVATAR_BASE` (default `https://secure.gravatar.com/avatar`),
  `SENDER_AVATAR_FAVICON_BASE` (default `https://icons.duckduckgo.com/ip3`),
  `SENDER_AVATAR_TIMEOUT_MS` (3000), `SENDER_AVATAR_MAX_BYTES` (262144),
  `SENDER_AVATAR_TTL_MS` (7 days), `SENDER_AVATAR_NEGATIVE_TTL_MS` (1 day). The
  bases must be `http(s)` URLs; they are operator configuration, never derived
  from mail. Both smoke tests point them at a local fixture server so they never
  touch the network.

### Cache

External lookups are cached in a lazily created (and at-boot ensured) table:

```sql
CREATE TABLE IF NOT EXISTS sender_avatar_cache (
  email TEXT PRIMARY KEY,      -- normalised (lowercase, trimmed) sender address
  source TEXT NOT NULL,        -- 'gravatar' | 'favicon' | 'none'
  mime TEXT,
  bytes BLOB,
  found INTEGER NOT NULL,      -- 1 = image, 0 = negative (miss)
  fetched_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
```

- Positive TTL: 7 days; negative TTL: 1 day (shorter, per the task).
- A valid cached row is served without any upstream request; an expired row is
  refetched and overwritten. Internal avatars are never cached (fresh read) but
  the internal lookup happens before the cache, so an upload is visible even if
  an older external row exists for that address.
- Misses are remembered for repeats (a mailbox full of unknown senders does not
  hit the network on every render) and are not browser-cached.
- The table is created at app boot (module load) so backup/restore sees it on a
  fresh target. Rows are bounded by the number of distinct external senders;
  expired negative rows are reused on the next lookup rather than growing.
- Stores the raw image bytes (≤ 256 KiB per sender).

### Client behaviour (`Mail.tsx`)

- `SenderAvatar` renders initials on the existing pastel palette immediately;
  the `<img>` loads asynchronously from `/api/mail/sender-avatar?email=…`.
  On load the image fades in over the initials; on error the image is removed
  and the initials stay. A cached/already-complete image is adopted after commit
  so fast loads from the browser cache never leave initials on top of a ready
  image.
- Shown in the inbox/message list rows (`.mailcard .av`), in the reader header
  for every message, and next to "last from …" in the thread summary. Own Sent
  and sent-to-self copies use the acting/from account's internal avatar; shared
  mailboxes show the actual sender account's avatar.
- Client caches: resolved URLs per normalised address (`AVATAR_URL_CACHE`) and
  known misses for 20 s (`AVATAR_MISSING_CACHE`). Misses are never cached for the
  acting account (`accountEmail`), so uploading your own logo and returning to
  the inbox shows it immediately; the caches are cleared on account switch and
  identity-change events. A 404/offline/failed request never blocks the list and
  degrades to initials.
- Avatars are decorative (`alt=""`); the sender name is always adjacent.
- The avatar endpoint is requested by the app only, with the session cookie; it
  is never embedded in outgoing mail (the signature logo remains the public
  `/api/branding/avatar?v=…` URL).

## Tests and screenshots

- `scripts/mail-view-smoke.mjs` — disposable Node server + local fixture upstream
  (`SEND_PROVIDER=local`, real sessions) driving the wire paths: SMTP ingest
  (multipart/alternative with signature logo URL, HTML-only, plain-only, `cid:`
  inline logo + HTML attachment, malicious HTML), API send (Sent copy with
  branded signature/logo; text-only sentinel), SMTP submission, agent reply,
  IMAP APPEND + MOVE/COPY, legacy rows with `body_html = NULL` extracted and
  cached on read, message/thread/agent DTOs, `?inline=1` vs `?download=1` vs JSON,
  and the sender-avatar endpoint: 401/403/400, internal account/alias/plus
  lookup, per-account images, public `/api/branding/avatar` unchanged, internal
  without avatar fall-through, Gravatar, favicon, unknown → 404, TTL cache +
  expiry refetch, negative cache, freemail/IP/localhost skips, HTML/SVG/fake/
  redirect upstream rejection, timeout, `HEAD`. 69 checks.
- `scripts/mail-view-ui-smoke.mjs` — headless Chrome on the built client
  (`pnpm build`; 29 checks): list avatars for internal logo, Gravatar, favicon and initials
  fallbacks (internal-without-avatar + unknown); reader header + thread summary
  avatars; `mail-html.png` with the branded HTML mail (signature logo, inline
  `cid:` image, `<style>` card, safe link, attachment chip, auto-height); plain
  text toggle; HTML-only and plain-only mail; malicious HTML sanitization
  (no script/onerror/form/iframe/svg/`javascript:`/`@import`, nothing executes,
  sandbox tokens); live dark-theme token propagation into the iframe; Sent
  folder own avatar; no page exceptions/console errors. Writes
  [`docs/screens/mail-html.png`](screens/mail-html.png) and
  [`docs/screens/mail-avatars.png`](screens/mail-avatars.png).
- Regressions run alongside (all green against the built client):
  `pnpm typecheck`, `pnpm build`, `branding-smoke`, `forms-smoke`,
  `calendar-invites-smoke`, `tags-smoke`, `imap-keywords-smoke`,
  `branding-ui-smoke`, `forms-ui-smoke`, `calendar-ui-smoke`, `tag-ui-smoke`,
  `admin-ui-smoke`. (`calendar-ui-smoke` once exited 1 during teardown with
  `ENOTEMPTY` removing its temporary Chrome profile after all 20 checks had
  passed; the rerun passed cleanly.)
- Environment overrides for the UI smoke: `CHROME_PATH`, `SCREENSHOT_DIR`,
  `MAIL_AVATAR_FILE` (default `public/apple-touch-icon.png`; the generated PNG is
  used when the file is absent).

## Limits, gaps and risks

- **Gmail / Google profile photos are not transmitted by email.** A From header
  carries only a display name and address; mail protocols have no "sender
  profile image" field. Gmail's photo, Outlook's contact photo, Slack avatars,
  etc. are provider-side address books and are invisible to DinoMail (and to
  every other mail client) unless the sender embeds the image in the message or
  has a Gravatar / domain icon. The reader therefore shows: the sender's own
  uploaded DinoMail identity image for internal accounts/aliases, Gravatar when
  they have one, the domain favicon as a best-effort brand mark, otherwise
  initials. The same limitation applies to Gmail/Apple Mail showing DinoMail
  senders: a brand logo next to the sender there needs BIMI + a Verified Mark
  Certificate (see [`send.md`](send.md#sender-avatars-in-gmail-and-apple-mail)).
- **Best-effort external sources.** Gravatar and the favicon service can be
  unreachable, rate-limited, or blocked; the endpoint then answers 404 and the
  UI shows initials. An unknown domain may have no favicon (404) or a generic
  one; free webmail domains are deliberately skipped. A shared domain's icon is
  the brand's mark, not the individual's face.
- **No arbitrary URL fetching.** A sender can put any remote image URL in the
  HTML; the reader shows remote images by default so signature logos (e.g.
  `https://mail.staticlabs.ro/api/branding/avatar?v=…`) work. That also means
  remote images can act as read receipts/trackers and are fetched with
  `Referrer-Policy: no-referrer` only. Users can switch to the plain-text view;
  there is no per-message "block images" switch yet (a "show images" toggle was
  not added because the default must show the logo; a block mode would be the
  natural next step).
- **Dark themes vs. email colours.** The email document is deliberately kept on
  a light canvas regardless of the shell theme (like Apple Mail / Gmail's
  "keep light" behaviour): dark default text stays readable, the sender's own
  page background, `<style>` blocks and inline colours are applied after the
  base sheet, and `<html>`/`<body>` `bgcolor`/`background`/`text`/`color`/`style`
  presentation is captured and applied to the frame body (validated; `url()`
  restricted to http(s)/raster data). An email authored for dark backgrounds
  keeps its dark background; one with no background gets the white canvas. The
  Shell keeps its own theme around the frame; the plain-text fallback is fully
  themed.
- **Older/link-only styling**: `<html>`/`<head>` attributes other than the
  presentation above are dropped, and `<link rel=stylesheet>` is dropped (email
  `<style>` blocks and inline styles are kept). Emails relying only on
  `<link rel=stylesheet>` lose that styling; `<style>` blocks are
  feature-limited CSS (no `@import`, restricted `url()`); exotic CSS is ignored.
- **Sandbox trade-off.** `allow-same-origin` is needed for `cid:` images with
  the session cookie and for auto-height/tests; with `allow-scripts` absent the
  sanitized email cannot read app data or run code. The sanitizer plus the
  sandbox are two independent layers; a sanitizer bug still leaves script
  execution blocked. Links open in new tabs (`noopener`); the reader does not
  intercept/rewrite link URLs beyond scheme validation.
- **Attack surface of sanitization** is the client-side allowlist in `Mail.tsx`
  (DOMParser + allowlist rebuild), tested in the UI smoke with scripts, event
  handlers, `javascript:` links, forms, iframes, SVG, `@import` and `javascript:`
  CSS. Any future tag/attribute addition should come with a sanitizer test.
  Emails are rendered per message in an isolated document; the reader does not
  sanitize `bodyHtml` on the server, so the DTO still contains the raw HTML for
  API/agent consumers (the agent API already exposed raw `bodyHtml`; the reader
  is the only renderer and sanitizes it).
- **Internal-avatar visibility / privacy.** Any session with `mailboxes.read`
  can ask for the avatar of any address that matches an internal account or
  alias (image bytes only, no identity data). That is intentional: the image is
  already embedded in that account's outgoing signatures and is visible to
  recipients. Disabled accounts keep resolving to their uploaded image.
- **External cache staleness.** A changed Gravatar or favicon is not seen until
  the TTL expires (7 days positive / 1 day negative); an operator can clear the
  table (or the TTL env) to force a refresh. Internal avatars are fresh; the
  browser may cache a successful internal avatar for 60 s and external ones for
  24 h (the server validates on refetch).
- **Multi-brand signature logo.** The public `/api/branding/avatar` URL embedded
  in outgoing HTML signatures still serves the installation-wide (default
  account) image, as before; the new per-account lookup is for sender avatars in
  the app. If a non-default account's HTML signature must show its own logo, the
  signature-send path needs a versioned per-account public URL (out of scope of
  this task, would change `send/identity.ts` and existing branding tests).
- **Storage/size.** `body_html` roughly doubles the HTML part's storage for HTML
  mail (the raw MIME is still canonical); list/search payloads do not carry it.
  Legacy extraction is bounded and cached once. Very long HTML frames are capped
  at `min(72vh, 900px)` with an internal scrollbar; some old email clients'
  fixed-width tables wider than the reader may scroll horizontally inside the
  frame (`max-width:100%` on tables helps where the email permits it).
- **Restore/backup.** `body_html` is an ordinary column (backups/restores are
  schema-adaptive); `sender_avatar_cache` is created at boot so a fresh restore
  target accepts backups containing cached avatars. Backups from an older build
  restore into the newer schema with `body_html` left `NULL` (extracted lazily on
  first read).
- **Workers.** The endpoint is implemented with fixed-host `fetch`, Node
  `crypto` MD5 and the shared SQL adapter, so it stays portable; the Node entry
  and the Durable Object both mount `extra-routes`. No new dependencies were
  added (`postal-mime`, `node:crypto`, `node:sqlite` were already present).

## Deploy notes

- No manual migration or new dependency: opening the store adds `body_html` if
  missing; `sender_avatar_cache` is created at boot. Deploy the app build as
  usual (the lead will redeploy production).
- Optional env knobs: `SENDER_AVATAR_TTL_MS`, `SENDER_AVATAR_NEGATIVE_TTL_MS`,
  `SENDER_AVATAR_TIMEOUT_MS`, `SENDER_AVATAR_MAX_BYTES`; test/mirror overrides
  `SENDER_AVATAR_GRAVATAR_BASE`, `SENDER_AVATAR_FAVICON_BASE`. In production the
  defaults are the fixed public hosts (`secure.gravatar.com`,
  `icons.duckduckgo.com`), so the server needs outbound HTTPS for those two
  hosts; when they are unreachable, avatars fall back to initials without
  blocking mail.
- Smoke commands (from `app/`):

  ```sh
  pnpm build
  node scripts/mail-view-smoke.mjs
  node scripts/mail-view-ui-smoke.mjs
  ```

  The UI smoke regenerates `../docs/screens/mail-html.png` and
  `../docs/screens/mail-avatars.png` and expects Chrome at the default macOS
  path (override with `CHROME_PATH`).
