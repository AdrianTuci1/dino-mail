# Security hardening: headers, CSRF, body limits, 2FA, public endpoints

This page describes the HTTP/API hardening applied in the security-fix wave and
the two-factor authentication design, and how to verify them. The implementation lives in
[`app/src/server/security-middleware.ts`](../app/src/server/security-middleware.ts)
(mounted first in [`app/src/server/app.ts`](../app/src/server/app.ts)) and in the
route-level guards listed below; 2FA lives in
[`app/src/server/auth/two-factor.ts`](../app/src/server/auth/two-factor.ts) and
[`two-factor-routes.ts`](../app/src/server/auth/two-factor-routes.ts). The same middleware runs for the Node/VPS and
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
`/api/auth/2fa/verify`, `/api/auth/accept-invite`, `/api/auth/reset-password` —
always require
`Content-Type: application/json` (`415` otherwise), which blocks login CSRF via
text/plain/urlencoded forms (a cross-origin JSON `fetch` needs a CORS preflight,
which this app never grants). The admin/self password endpoints
(`POST /api/admin/accounts/:id/password|invite|password-reset`) and the 2FA
endpoints are covered by the cookie-authenticated JSON rule; `/2fa/verify` is
additionally listed as JSON-only because its challenge is unauthenticated.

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
| `POST /api/setup`, `/api/auth/*`, `/api/admin/accounts/:id/password`, `…/invite`, `…/password-reset`, `…/2fa/reset`, `/api/book/*`, `/api/app-passwords*`, `/api/agent-tokens*` | 64 KB |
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

## Two-factor authentication (TOTP + recovery codes)

Accounts can add a second sign-in factor: TOTP (RFC 6238: 6 digits, 30-second
step, HMAC-SHA-1, ±1 step of clock tolerance) and ten single-use recovery codes.
Implementation: [`auth/two-factor.ts`](../app/src/server/auth/two-factor.ts)
(crypto + store), [`auth/two-factor-routes.ts`](../app/src/server/auth/two-factor-routes.ts)
(HTTP), `auth/routes.ts` (login step-up), `auth/account-routes.ts` (reset/invite
never bypass 2FA) and `auth/schema.ts` (boot migration). No new server
dependency and no new environment variable or secret: only `node:crypto`
(`createHmac`, `createHash`, `randomBytes`, `timingSafeEqual`) and the existing
SQLite store are used, so the same code runs on Node and inside the Workers
Durable Object.

### Storage

Two tables, created idempotently at boot by `migrateAuthSchema()` (and lazily on
first use by the module, like `password_tokens`):

| Table | Columns | Notes |
| --- | --- | --- |
| `account_totp` | `account_id` PK, `secret`, `enabled` 0/1, `created_at`, `confirmed_at`, `last_used_step`, `recovery_codes` | One row per account, pending (`enabled=0`) or confirmed (`enabled=1`). `secret` is a 160-bit base32 TOTP key (needed server-side to verify codes; never returned after setup). `last_used_step` is the last TOTP time step spent. `recovery_codes` is a JSON array of salted SHA-256 hashes (`sha256$<salt>$<hash>`, per-code random salt). |
| `totp_challenges` | `id` PK (SHA-256 of the opaque challenge id), `account_id`, `created_at`, `expires_at`, `attempts`, `used_at` | Short-lived login challenges (5 minutes, 5 attempts). The raw challenge id handed to the client is never stored, like session tokens and password-reset links. Expired rows are purged lazily on create/verify/boot. |

The TOTP secret is a shared secret stored in the database (a backup contains
it, like password hashes), so protect `mail.db`/the Durable Object storage and
backups accordingly. Recovery codes are stored only as salted hashes; the
plaintext codes are shown exactly once at setup/regeneration.

### Endpoints

All responses are JSON; machine-readable codes are listed in the `error` field.

| Method & path | Auth | Body | Success |
| --- | --- | --- | --- |
| `GET /api/auth/2fa/status` | Cookie session | — | `{enabled, pending, recoveryCodesRemaining, confirmedAt}` |
| `POST /api/auth/2fa/setup` | Cookie session + **current password** | `{password}` | `{secret, otpauthUri, recoveryCodes}` (pending; not armed yet) |
| `POST /api/auth/2fa/enable` | Cookie session | `{code}` (TOTP) | `{ok: true}` (confirms the pending secret) |
| `POST /api/auth/2fa/disable` | Cookie session + password + code | `{password, code}` (TOTP or unused recovery code) | `{ok: true}` |
| `POST /api/auth/2fa/recovery-codes` | Cookie session + password + code | `{password, code}` (TOTP or unused recovery code) | `{ok: true, recoveryCodes}` (10 new codes; the old set dies) |
| `POST /api/auth/2fa/verify` | None (challenge) | `{challenge, code}` (TOTP or recovery code) | Same payload as a successful login: `{id, email, role, mustChangePassword}` + session cookie |
| `POST /api/admin/accounts/:id/2fa/reset` | Cookie session + `admin.access` | `{}` | `{ok: true, id, email, hadTwoFactor, wasEnabled, sessionsRevoked}` |

`otpauthUri` is
`otpauth://totp/DinoMail:<email>?secret=<base32>&issuer=DinoMail&algorithm=SHA1&digits=6&period=30`.

Error codes: `unauthenticated` (401), `invalid_password` (401; wrong current
password), `invalid_code` (401; wrong TOTP/recovery code), `invalid_challenge`
(401; unknown/expired/superseded challenge), `too_many_attempts` (429; IP
limiter or the 5-attempt challenge cap), `already_enabled` / `not_enabled` /
`setup_required` (409), `owner_protected` / `self_reset_forbidden` / `forbidden`
(403), `account_not_found` (404), `invalid_request` (400). `invalid_code` and
the 429 carry `attemptsLeft` where applicable.

### Enrolment and disabling

- **Setup requires the current password**, owner and admin included: a stolen
  session cookie alone cannot enrol a new authenticator. A successful setup
  stores a **pending** row (`enabled=0`) and returns the secret, otpauth URI and
  ten recovery codes once. Re-running setup before confirmation replaces the
  pending secret and codes, so nothing from an abandoned setup survives. Setup
  on an already-enabled account answers `409 already_enabled` and never
  replaces a live secret.
- **Nothing is armed until a valid TOTP code confirms it** (`/2fa/enable`):
  wrong code → `401 invalid_code`; no pending setup → `409 setup_required`;
  already enabled → `409 already_enabled`. Confirmation records
  `confirmed_at` and `last_used_step`.
- **Disable requires the current password and a current TOTP code or an unused
  recovery code.** Disabling deletes the `account_totp` row and the account's
  challenges, **signs out every other session** and gives the current browser a
  fresh session (the old cookie is dead; this browser stays signed in).
  Password, app passwords and agent tokens are kept; revoke them separately.
- **Regenerating recovery codes** requires the current password and a TOTP or
  unused recovery code, replaces all ten hashes and invalidates the old set
  immediately. A recovery code used to authorise regeneration is consumed.
- TOTP replay protection: `last_used_step` is recorded on enable and after every
  successful login. **Login** requires the matched step to be strictly newer than
  `last_used_step`, so an observed code cannot be replayed against a second
  challenge (the DB update is conditional, closing a concurrent race). The
  authenticated step-up checks (enable, disable, regenerate) additionally prove
  the password on a live session and accept the current ±1 window even if the
  same step was already spent.
  Because enabling records the spent step, a login started with the same
  30-second code immediately afterwards is treated as a replay: wait for the
  next code (the UI's setup hint says so).

### Login step-up

1. `POST /api/auth/login` verifies the password exactly as before. If 2FA is
   **disabled**, the response and session are unchanged. If enabled, **no
   session is created or cleared**: the answer is
   `{twoFactorRequired: true, challenge}` (HTTP 200, no session cookie). Wrong
   passwords still answer `401 invalid_credentials` and never reveal whether
   2FA is on or off; the existing account-disabled check is unchanged.
2. A challenge is 32 random bytes (base64url; only its SHA-256 is stored),
   valid for **5 minutes**, and a new login supersedes the account's previous
   unused challenge. A dead/elapsed/forged challenge answers
   `401 invalid_challenge`.
3. `POST /api/auth/2fa/verify` checks the challenge and then:
   - rejects when the **existing login rate limiter** has the IP blocked
     (`429 too_many_attempts` + `Retry-After`): `/2fa/verify` shares the
     `rate-limit.ts` 10-failures-per-minute-per-IP window with password login,
     so 6-digit codes cannot be brute-forced across challenges;
   - verifies a 6-digit TOTP code (±1 step, strict `last_used_step` replay
     guard) or a recovery code (normalised: case-insensitive, hyphens/spaces
     ignored; salted-hash compare in constant time; the matched entry is removed
     with a conditional UPDATE so a code works exactly once);
   - on failure: records one login failure for the IP, increments the
     challenge's attempts and answers `401 {error: 'invalid_code',
     attemptsLeft}`. The 5th wrong code retires the challenge and answers
     `429 {error: 'too_many_attempts', attemptsLeft: 0}`; further attempts on
     that challenge answer `invalid_challenge`;
   - on success: atomically marks the challenge used, clears the IP's login
     failures, starts the session and returns the same payload as a password
     login (`{id, email, role, mustChangePassword}`), including the forced
     password-change flag when an admin handed out a temporary password.

The challenge id lives only in the login component's React state (never
`localStorage`/`sessionStorage`), so a page reload restarts the password step.
The login UI keeps a single code field that accepts either a 6-digit TOTP code
or a recovery code, shows `attemptsLeft` on a wrong code, and returns to the
password form on Back or when the challenge expires/is rate-limited.

### Password reset, invite and admin password set never bypass 2FA

- **Admin password set** (`POST /api/admin/accounts/:id/password` for another
  account) changes the password and ends the target's sessions, but the
  enrolment stays; the target's next login still requires the second factor,
  and `mustChangePassword` is only reported after a successful second step.
- **Reset-link and invite-link redemption** (`/api/auth/reset-password`,
  `/api/auth/accept-invite`) still replace the password, revoke outstanding
  tokens, app passwords, agent tokens and sessions exactly as before, but when
  the account has 2FA enabled they return
  `{twoFactorRequired: true, challenge}` instead of a session. The login UI
  continues to the code step. A password reset alone therefore cannot take over
  a 2FA-protected account.
- **Admin password reset does not remove 2FA**, so an admin recovering a user
  whose authenticator is lost must also press **Reset 2FA** in Admin → Accounts.

### Lost-device recovery (Reset 2FA)

`POST /api/admin/accounts/:id/2fa/reset` is the lost-device path:

- Requires `admin.access` (owner/admin) and honours `ownerProtectionError`: a
  non-owner admin cannot reset the `owner` account (`403 owner_protected`); the
  owner may reset any non-owner account.
- **Self-reset through this endpoint is refused** (`403 self_reset_forbidden`):
  a signed-in owner/admin disables their own 2FA from Settings with password +
  code, so a stolen session cookie alone cannot strip the second factor.
- Deletes the target's `account_totp` row and challenges, and **revokes all of
  the target's sessions**. The password, app passwords and agent tokens are
  kept; revoke them separately if the device is lost. The response reports
  `hadTwoFactor`, `wasEnabled` and `sessionsRevoked`; it is idempotent.
- The target can then sign in with the unchanged password and re-enrol.

**Break-glass for a single-owner installation:** because the owner account is
protected from non-owner admins, a sole owner who loses both the authenticator
and the recovery codes cannot be reset from the app (by design: an admin must
never be able to take over the owner account). An operator with direct access
to the store can remove the enrolment/challenges and end sessions with SQL
(or restore a backup):

```sql
DELETE FROM account_totp WHERE account_id = (SELECT id FROM accounts WHERE email = 'owner@example.com');
DELETE FROM totp_challenges WHERE account_id = (SELECT id FROM accounts WHERE email = 'owner@example.com');
DELETE FROM sessions WHERE account_id = (SELECT id FROM accounts WHERE email = 'owner@example.com');
```

### Limitations and runtime notes

- **2FA protects app sign-in only.** IMAP/SMTP app passwords, agent bearer
  tokens (Settings → Agent access) and API session cookies obtained before 2FA
  was enabled are independent credentials: app passwords and agent tokens are
  not gated by TOTP. Revoke them when a device is lost. Enabling 2FA does not
  sign out existing sessions; disabling or resetting 2FA does.
- **TOTP depends on the server clock.** Keep NTP enabled on the host; the ±1
  step window tolerates ~30 seconds of client/server skew.
- **In-memory limiter.** `/2fa/verify` uses the same process-local login limiter
  as password login (resets on restart, per-process on Node, per-isolate in the
  Workers Durable Object). The per-challenge 5-attempt cap is persisted in
  SQLite and is the primary brute-force bound; the IP limiter is an additional
  layer. See the residual notes below.
- **No passkeys/WebAuthn** and no `remember this device` bypass: every login of
  a 2FA-enabled account needs a code.
- **UI QR code**: the browser generates the QR data URL locally with the small
  `qrcode` npm package from the otpauth URI (no external service, no secret
  leaves the page); CSP's existing `img-src data:` covers it. The manual setup
  key and `otpauth://` link remain available if the canvas/QR fails.
- **Worker compatibility:** the 2FA tables live in the same Durable Object
  SQLite database as the rest of the store; no new bindings/secrets are needed.
  `pnpm build:worker` bundles the module, the server smoke also runs the worker
  dry-run build, and setup/enable/login/recovery/disable were exercised under
  `wrangler dev` against the local Durable Object storage.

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
node scripts/security-2fa-smoke.mjs      # TOTP/recovery/challenge/admin-reset API + worker build
node scripts/security-2fa-ui-smoke.mjs   # login step-up, Settings setup/disable, Admin reset (Chrome)
```

`security-api-smoke.mjs` starts a disposable server with `APP_URL=https://…`
and covers: headers (HSTS over HTTPS only, CSP, XFO/nosniff/Referrer/
Permissions, 404/SPA), text/plain & urlencoded & missing Content-Type on
setup/login (415), JSON login, Origin/`Sec-Fetch-Site`/Content-Type CSRF rules,
exemptions (forms/book/restore), 64 KB / 16 MB / chunked body limits, booking
horizon + rate limit + atomic booking, member/viewer guards, viewer credential
restrictions and error-message sanitization.

`security-2fa-smoke.mjs` starts a disposable server and covers the whole 2FA
surface: setup requires a session + current password (owner included); pending
vs enabled; wrong/valid enable codes; status; password-only login for accounts
without 2FA; challenge-not-session login; forged/expired/superseded challenges;
wrong-code attempts + 5-code cap; shared IP limiter on `/2fa/verify`; valid TOTP
starting a session; TOTP replay rejection; single-use recovery codes
(normalisation); recovery-code regeneration; disable with password + TOTP and
with a recovery code (other sessions revoked, this browser kept); admin Reset 2FA
(owner protection, self-reset refusal, target sessions revoked, password/app
passwords kept, idempotent); admin password set + reset/invite redemption never
bypassing 2FA (including `mustChangePassword` surviving the second step); and
`pnpm build:worker`. `security-2fa-ui-smoke.mjs` drives the built client in
headless Chrome: password-only login, Settings setup (QR/manual secret/codes,
wrong-password and wrong-code errors, enable), disable, member login step-up
(autofocus, Enter submit, wrong code + attempts left, valid TOTP, recovery code,
Back, no challenge in web storage), Admin → Accounts 2FA badge + Reset 2FA
action + notice + session revocation + post-reset password-only login, with zero
CSP violations or page errors.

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
  `/api/auth/2fa/verify` shares the login limiter; the per-challenge attempt cap
  in SQLite survives restarts.
- **2FA coverage boundary**: app passwords (IMAP/SMTP) and agent bearer tokens
  are not gated by TOTP; Reset 2FA deliberately keeps them. Revoke them when a
  device is lost (Settings → App passwords / Agent access). The TOTP secret is
  stored in the DB (needed to verify codes); treat DB backups as secrets.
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
