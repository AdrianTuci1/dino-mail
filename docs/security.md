# Security hardening: headers, CSRF, body limits, public endpoints

This page describes the HTTP/API hardening applied in the security-fix wave and
how to verify it. The implementation lives in
[`app/src/server/security-middleware.ts`](../app/src/server/security-middleware.ts)
(mounted first in [`app/src/server/app.ts`](../app/src/server/app.ts)) and in the
route-level guards listed below. The same middleware runs for the Node/VPS and
Workers targets; the Worker additionally applies the headers to static assets it
serves without going through Hono (`app/src/server/worker.ts`).

## Response headers

Every response from the Hono app — API, `/api/health`, the built SPA/static
files, SPA deep links, 404s and errors — carries:

| Header | Value |
| --- | --- |
| `Content-Security-Policy` | see below |
| `X-Frame-Options` | `DENY` |
| `X-Content-Type-Options` | `nosniff` |
| `Referrer-Policy` | `strict-origin-when-cross-origin` |
| `Permissions-Policy` | `camera=(), microphone=(), geolocation=(), payment=(), usb=()` |
| `Strict-Transport-Security` | `max-age=31536000; includeSubDomains` (HTTPS only, see below) |

`X-Powered-By` is stripped if anything set it. A header already set by a route
is **not** overwritten, so an attachment's own `Content-Security-Policy`,
`Content-Disposition` or `nosniff` survives the middleware.

### HSTS

HSTS is emitted only when the request is HTTPS: `X-Forwarded-Proto: https` from
the reverse proxy, an `https:` request URL (Workers), or an `https://` `APP_URL`
(a production build behind a proxy that does not forward the header). Plain
HTTP localhost dev (`APP_URL=http://localhost:3000`) therefore gets no HSTS and
no local browser/port pinning. Caddy also sends HSTS at the edge.

### Final Content-Security-Policy

```
default-src 'self';
script-src 'self';
style-src 'self' 'unsafe-inline';
img-src 'self' data: blob: https: http:;
font-src 'self' data:;
connect-src 'self';
frame-src 'self';
frame-ancestors 'none';
base-uri 'self';
form-action 'self';
object-src 'none'
```

Why each directive looks like this:

- **`script-src 'self'`** — the SPA is one external module bundle; the built
  `index.html` has no inline script and the bundle uses no `eval`/`new Function`.
  Email scripts never reach the DOM (client sanitizer + sandboxed iframe without
  `allow-scripts`). No `'unsafe-inline'`/`'unsafe-eval'` is needed.
- **`style-src 'self' 'unsafe-inline'`** — React style attributes and the email
  document's sanitized `<style>` blocks / inline styles. No remote stylesheet is
  loaded.
- **`img-src 'self' data: blob: https: http:`** — email HTML keeps remote images
  on by default (the client sanitizer allows `http(s)` image URLs and CSS
  `url(http(s)…)`; `cid:` images resolve to the same-origin attachment endpoint).
  `data:` and `blob:` cover inline images and the booking `.ics` download. The
  `http:` entry is deliberate: blocking it would silently break images in mail
  from older senders; images cannot execute code, and the page itself is HTTPS
  so browsers apply mixed-content handling.
- **`font-src 'self' data:`** — no remote webfonts are used (the theme falls
  back to the system stack). Remote fonts referenced by an email's CSS are
  blocked.
- **`connect-src 'self'`** — every API call is same-origin. The only CORS
  surface is the public form endpoint (`/api/forms/:token`), which third-party
  sites post to rather than fetch from this app.
- **`frame-src 'self'`** — the only frame is the email reader's sandboxed
  `srcdoc` iframe (which inherits this CSP). `about:srcdoc` is allowed by
  `frame-src`; scripts remain blocked by the sandbox and by `script-src`.
- **`frame-ancestors 'none'`** (+ `X-Frame-Options: DENY`) — nothing may embed
  the app. The booking page is a normal top-level page, not an embeddable
  widget.
- **`base-uri 'self'`, `form-action 'self'`, `object-src 'none'`** — no `<base>`
  hijack, no cross-origin form submission, no plugins.

Verified headlessly against the real built client (login, `/mail` with Gmail and
split layouts, HTML email in the sandboxed iframe with a remote `http:` image,
inline CSS and a `data:` image, compose, `/calendar`, `/booking`, `/admin`,
`/admin/accounts`, `/admin/domains`, `/admin/forms`, `/settings`): no
`securitypolicyviolation`, email styles/images render, and all interactive
screens work. See [Verification](#verification).

### Caddy mirror

The production Caddyfile (`deploy/controlpanel/Caddyfile`) sends the same HSTS /
XFO / nosniff / Referrer-Policy / Permissions-Policy headers and a coarse
`request_body { max_size 128MB }`; the app is authoritative for CSP, API
security and body limits (Caddy does not need to duplicate CSP). The root
`Caddyfile` used by `docker-compose.yml` may mirror the full header block too;
the app already sets all of them on every response.

## CSRF defence in depth

`csrfProtection` runs on every `POST`/`PUT`/`PATCH`/`DELETE`.

**Cookie-authenticated requests** (`morrow_session` or `morrow_account` cookie):

- If an `Origin` header is present it must be this app's origin: `APP_URL`, the
  request URL's origin, or `X-Forwarded-Proto`/`Host` (`X-Forwarded-Host` when
  behind Caddy). `Origin: null` and mismatches answer `403
  cross_origin_request`.
- `Sec-Fetch-Site: cross-site` answers `403 cross_origin_request` even when an
  origin would match.
- If the request carries a body or a `Content-Type`, it must be
  `application/json` (parameters such as `; charset=utf-8` are allowed); anything
  else answers `415 unsupported_media_type`. An HTML form (`text/plain`,
  `application/x-www-form-urlencoded`, `multipart/form-data`) can therefore not
  trigger a mutation. Mutations that legitimately send no body and no
  `Content-Type` (`POST /api/send/verify`, `DELETE /api/agent-tokens/:id`, …)
  still work.
- A missing `Origin` is allowed (curl, CLI scripts, smoke tests). Browsers send
  `Origin` on cross-origin and same-origin `POST`/`PUT`/`PATCH`/`DELETE`
  fetches, so the normal browser paths are checked.

**Unauthenticated credential POSTs** — `POST /api/setup`, `/api/auth/login`,
`/api/auth/accept-invite`, `/api/auth/reset-password` — always require
`Content-Type: application/json` (`415` otherwise), which blocks login CSRF via
text/plain/urlencoded forms (a cross-origin JSON `fetch` needs a CORS preflight,
which this app never grants). The admin/self password endpoints
(`POST /api/admin/accounts/:id/password|invite|password-reset`) are covered by
the cookie-authenticated JSON rule.

**Bearer agent API (`/api/agent/*`)** is not cookie-authenticated and has no CSRF
surface; requests carrying a cookie are still origin-checked like any other API
mutation.

### Exemptions

| Path | Origin check | JSON Content-Type | Reason |
| --- | --- | --- | --- |
| `/api/forms/*` | skipped | skipped | Public form endpoint with its own per-form `allowed_origins` CORS/Origin validation and its own 64 KB/urlencoded handling. |
| `/api/book/*` | skipped | skipped | Public booking endpoint; no cookies and the route parses JSON itself. Protected by its own rate limit/horizon (below). |
| `POST /api/admin/restore` | enforced | skipped | Bulk restore streams NDJSON or gzip (`application/x-ndjson`); the route enforces the 2 GiB `RESTORE_MAX_BYTES` cap. A cross-origin cookie request is still `403 cross_origin_request`. |

No other cookie-authenticated mutation accepts a non-JSON body (verified by
inspecting every route; uploads such as compose attachments, avatars,
appearance backgrounds and agent attachments all travel as JSON/base64).

## Request body limits

`bodyLimit` enforces both the declared `Content-Length` (fast reject) and the
actual streamed byte count (so a chunked or under-declared body cannot slip
through). Oversized requests answer `413 {"error":"payload_too_large", …}` in
JSON. The middleware buffers accepted bodies and rebuilds the request with the
real `Content-Length`, so route-level pre-checks (e.g. the agent API's 2 MB /
8 MB limits) also see the true size for chunked requests.

| Surface | Limit |
| --- | --- |
| `POST /api/setup`, `/api/auth/*`, `/api/admin/accounts/:id/password`, `…/invite`, `…/password-reset`, `/api/book/*`, `/api/app-passwords*`, `/api/agent-tokens*` | 64 KB |
| Default API (mail send, compose attachments, drafts, agent API, settings, calendar, domains, forms admin, …) | 16 MB |
| `POST /api/admin/restore` | exempt (route streams with `RESTORE_MAX_BYTES`, 2 GiB decoded) |
| `POST /api/forms/:token` | exempt (router enforces its own 64 KB cap and returns its own `400 body_too_large`, preserving the documented forms contract) |

16 MB is enough for the largest legitimate JSON body: the composer sends at
most 10 files / 5 MiB decoded as base64 (~6.7 MB) plus the envelope; the agent
send/reply route's own 8 MB ceiling sits below it. Verified: a 1.5 MB send is
accepted; a ~4.5 MB attachment (~6 MB of base64 JSON, the composer maximum) is
accepted; 17 MB is `413`; 60 KB login reaches the route while 70 KB (declared or
chunked) is `413`; the agent API's own 8 MB cap still rejects an 8.5 MB chunked
body (`413`) because the middleware rebuilds `Content-Length` from the real
bytes.

## Public endpoint anti-abuse

### Booking (`POST /api/book/:slug`)

- **Rate limit** per trusted client IP (`clientIp()`, the same
  `X-Forwarded-For`-honouring helper as login/forms) + slug: **5 per 10 minutes**
  and **20 per hour** (in-memory sliding window, mirroring the forms/login
  limiters; process-local, resets on restart). The 6th answer is `429
  rate_limited` with `Retry-After` and `retryAfterSeconds`. Every attempt that
  reaches the limiter counts, including ones that fail validation; denied
  attempts are not recorded.
- **Horizon**: bookings may be made at most **180 days** ahead. `GET
  /api/book/:slug?date=…` and `POST` beyond that answer `400 beyond_horizon`.
- **Atomic slot claim**: the conflicting-slot check and the event insert run in
  one SQLite transaction (`BEGIN IMMEDIATE` on Node; the Durable Object
  serializes requests and treats BEGIN/COMMIT as no-ops), so two requests for
  the same slot produce one `201` and one `409 slot_taken`.
- `GET` behaviour for valid days is unchanged; the booking UI only offers the
  next five days.

### Forms (`POST /api/forms/:token`)

Unchanged: per-form CORS/Origin allow-list, 64 KB body cap, honeypot, and a
per-form + IP 5/min + 20/hour in-memory limit with `429` + `Retry-After`. It now
also gets the shared security headers; its own CORS headers are preserved.

## Small API hardening

- **`GET /api/admin/mailboxes`** now requires `admin.access` (was
  `mailboxes.read`), so a member can no longer enumerate every mailbox of the
  installation. Members keep `GET /api/accounts` (own account + shared grants);
  the Admin UI is owner/admin-only and keeps working.
- **`POST /api/send/test`** now requires `admin.access` (it exercises the
  install's outbound provider). Owner/admin keep the Admin → Sending test;
  members/viewers get `403`.
- **Viewers are read-only** (see [`roles.md`](roles.md)): `POST
  /api/app-passwords` answers `403 viewer_read_only` for a viewer session or a
  viewer target account (an app password is a full IMAP + SMTP submission
  credential). `POST /api/agent-tokens` for a viewer account may only use the
  read-only scopes `read` and `calendar`; `send`, `calendar.write`, `delete`
  (and the omitted-scopes default triple, which contains `send`) answer `403
  viewer_read_only` with `allowedScopes: ["read","calendar"]`. Member/owner/
  admin creation is unchanged. Listing/revoking existing credentials still works
  for viewers.
- **Error details are sanitized**:
  - `POST /api/mail/send` provider/SMTP failures now log the full error and
    answer `502 {"error":"send_failed","detail":"The message could not be sent.
    Check the sending configuration and try again."}` (no raw upstream/host
    details).
  - The agent API's unhandled-error path answers `500 {"error":"internal_error",
    "message":"An internal error occurred while handling the request."}` and logs
    the exception server-side.
  - The app-level `onError` answers a generic `500 internal_error` JSON for
    anything unhandled (while preserving `HTTPException` responses such as the
    shared 403 bodies).

## Dependency advisory

`@hono/node-server` was upgraded from `1.19.19` to `2.1.13` (the 2.x line fixes
GHSA-rmxm-3fg6-px4f: double URL-decoding in `serveStatic`). `serveStatic` keeps
the same middleware API; 2.x defaults `allowPercentInPath` to `false`, so a
percent-encoded path is not silently decoded a second time. `pnpm-lock.yaml` and
`app/pnpm-workspace.yaml` (`minimumReleaseAgeExclude` for the freshly published
2.1.13, needed for `pnpm install --frozen-lockfile`) were updated. `pnpm
typecheck`, `pnpm build`, the Node server and the smokes pass on Node 26; the
Docker image uses Node 22, which satisfies the package's `node >= 20` engine.

## Verification

```bash
cd app
pnpm typecheck
pnpm build
node scripts/security-api-smoke.mjs
node scripts/security-ui-smoke.mjs   # headless CSP/headers + screens + email iframe
```

`security-api-smoke.mjs` starts a disposable server with `APP_URL=https://…`
and covers: headers (HSTS over HTTPS only, CSP, XFO/nosniff/Referrer/
Permissions, 404/SPA), text/plain & urlencoded & missing Content-Type on
setup/login (415), JSON login, Origin/`Sec-Fetch-Site`/Content-Type CSRF rules,
exemptions (forms/book/restore), 64 KB / 16 MB / chunked body limits, booking
horizon + rate limit + atomic booking, member/viewer guards, viewer credential
restrictions and error-message sanitization.

The existing smokes remain the regression net for the UI and features
(`mail-select-mobile-smoke`, `admin-ui-smoke`, `settings-views-smoke`,
`mail-view-ui-smoke`, `forms-ui-smoke`, `appearance-ui-smoke`, `tag-ui-smoke`,
`calendar-invites-smoke`, `branding-smoke`, `forms-smoke`, `tags-smoke`,
`mail-batch-smoke`, …). Browser smokes send same-origin `Origin` headers and
JSON bodies, so the CSRF rules are transparent to them; tests that address the
disposable server directly (no `Origin`) are allowed by design.

Run in the hardening wave (all passed on Node 26 with the built client):

- `scripts/security-api-smoke.mjs` and `scripts/security-ui-smoke.mjs`;
- server smokes: `forms-smoke`, `tags-smoke`, `mail-batch-smoke`,
  `calendar-invites-smoke` (booking rate limit included), `branding-smoke`
  (Admin send test + agent tokens), `mail-view-smoke`;
- headless UI smokes: `mail-view-ui-smoke`, `mail-select-mobile-smoke`,
  `admin-ui-smoke`, `settings-views-smoke`, `forms-ui-smoke`,
  `appearance-ui-smoke`, `tag-ui-smoke`, `calendar-ui-smoke`;
- backup/restore CLI over HTTP against the hardened server: `backup.mjs --http`
  (owner cookie, GET export) and `restore.mjs --http --dry-run` (gzip NDJSON
  POST, owner cookie, no `Origin`) both completed; the restore body is exempt
  from the global limit and the JSON Content-Type rule, while a cross-origin
  cookie request is still rejected;
- `pnpm build:worker` bundles the Worker with the new middleware and static
  asset headers.

## Residual notes / follow-ups

- **Caddy `request_body` vs restore**: `deploy/controlpanel/Caddyfile` caps
  requests at 128 MB while `RESTORE_MAX_BYTES` defaults to 2 GiB. Large restores
  go through `scripts/restore.mjs` locally or need the Caddy cap raised.
- **Direct app port**: the app trusts the first `X-Forwarded-For` value (as
  login/forms already did). `docker-compose.yml` publishes `3000:3000`; for
  production behind Caddy, avoid exposing port 3000 publicly (bind it to
  localhost or remove the mapping) so clients cannot spoof the IP used by rate
  limits. Caddy overwrites/appends `X-Forwarded-For`.
- **In-memory limiters** (login, forms, booking) reset on restart and are
  per-process; move to the store if the deployment ever runs replicas.
- **Viewer existing credentials**: the viewer restriction applies to new app
  passwords/tokens. Password changes now revoke derived credentials (fix-authz);
  any viewer token/app password minted before this change should be revoked
  manually (Settings → Agent access / App passwords, or by changing the
  account's password).
- **Not changed here (out of this scope)**: `toApiError()` still returns the
  raw message of an unexpected (non-`SendApiError`) exception for
  `/api/mail/send-with-attachments` and `/api/send/test|verify|dns`; the Domains
  apply warning still includes `error.message`; `/api/admin/restore` error lines
  can include parse details. These are admin/authenticated surfaces only, but
  sanitizing them the same way is a small follow-up.
- **Email iframe remote images** are allowed by design (privacy is a separate
  policy); the CSP only constrains what may execute.
