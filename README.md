![DinoMail — self-hosted mail, calendar, booking and admin](docs/screens/header.png)

[![License: MIT](https://img.shields.io/badge/license-MIT-black.svg)](LICENSE)
[![GitHub release](https://img.shields.io/github/v/release/AdrianTuci1/dino-mail?sort=semver)](https://github.com/AdrianTuci1/dino-mail/releases/latest)
[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/AdrianTuci1/dino-mail/tree/main/app)

![DinoMail in use: mail thread with categories, calendar and booking](docs/screens/showcase.png)

# DinoMail

Self-hosted mail, calendar, booking and admin in one product. Mail is ours end to
end: our SMTP/IMAP server, our SQLite store, our API — no external mail server.
The same codebase deploys to a VPS (Docker) or to Cloudflare Workers.

- **Mail** — inbox/threads, folders, search, attachments, drafts, compose,
  forwarding, plus-addressing categories (`you+news@`), manual tags. The list
  offers a **Gmail-style single column** (default) or the classic **split list +
  reading pane** (Settings → Mail, per mailbox), **multi-select** (checkboxes,
  Shift-click ranges, select-all, bulk read/star/move/delete), **Load more**
  pagination (50/page, "Showing X of Y") and a mobile master/detail layout
  (opening a conversation swaps the list for the reader inside the content area —
  the shell topbar and sidebar stay visible — with Back; sidebar drawer and
  full-screen compose on phones). **Compose / Reply / Forward** open in a
  bottom-right window that is **resizable from its top-left accent outer curve**
  (drag the 1.5px curve; double-click or Home resets; size is remembered; hidden
  on phones where compose is full-screen). **Empty Trash** is available right
  from the Trash list bar (desktop + mobile) and from the reader toolbar, with an
  in-app confirmation showing the count and mailbox. The topbar mailbox switcher
  shows each mailbox's profile image (or initials).
- **Postbox, not just a client** — real SMTP inbound (+STARTTLS), IMAP4rev1
  (STARTTLS/TLS, QRESYNC, SORT/THREAD, keywords), SMTP submission with
  STARTTLS/implicit TLS for Apple Mail, DKIM, aliases and catch-all.
- **Multiple accounts** — account switcher, per-folder sharing with
  `read` / `read_write` / `manage` grants, invites and password resets.
- **Two-factor authentication** — TOTP (RFC 6238: 6 digits, 30 s, SHA-1, ±1
  step) plus ten single-use recovery codes per account. Enrol/disable/regenerate
  in **Settings → Two-factor**, two-step login (a challenge, not a session,
  until the code verifies), and **Admin → Accounts → Reset 2FA** for a lost
  device (owner-protected; password resets/invites never bypass 2FA). See
  [`docs/security.md`](docs/security.md).
- **Sender identity** — per-account From display name, signature/footer (plain
  text + HTML brand block with the logo) and profile image, editable in
  Settings and applied to composer, Agent API, Apple Mail submission, calendar
  invitations and test sends; env fallbacks `MAIL_FROM_NAME` /
  `MAIL_SIGNATURE_TEXT`.
- **Appearance** — per-mailbox themes in **Settings → Appearance** (Light,
  Dark, Sand, Ocean, Midnight) plus an optional uploaded background image with
  an opacity/dim slider; the theme and background follow the acting account, so
  switching mailboxes switches the look (login stays light). See
  [`docs/appearance.md`](docs/appearance.md).
- **Mail view** — the reader renders safe HTML email (signature logos, inline
  `cid:` images, styled layouts) in a sandboxed iframe with a Plain text/HTML
  toggle; HTML emails always keep a **light email canvas** in dark themes (their
  own page background/CSS is preserved, default text stays dark and readable),
  and sender avatars appear in the inbox list and reader: uploaded profile image
  for internal accounts, Gravatar and domain icon best-effort for external
  senders, initials as fallback. See [`docs/mail-view.md`](docs/mail-view.md).
- **Calendar + booking** — **Month / Week / Day** views, recurrence with
  exceptions and per-occurrence overrides, **event content templates**
  (title/description/location/duration/invitation note; save & reuse) and a
  clear delete-vs-cancel flow (per-event "notify attendees", cancel occurrence
  vs delete series). The public booking page has editable title, description and
  location plus **availability** (duration, hours, weekdays) configured through
  a visual week-grid picker; tokenized ICS feed.
- **Forms** — public `POST /api/forms/<token>` endpoints for static sites:
  per-form CORS allow-list, `_gotcha` honeypot, per-IP rate limit, stored
  submissions, notification email to any account/alias/external recipient with
  **Reply-To = visitor**, and **Admin → Forms** to manage forms, read
  submissions and reply by email (embed snippet included). Each form has an
  **inbox category** (default `form-<token>`, plus `forms`): notifications are
  auto-tagged under **Mail → Categories** so each form's mail is a separate
  list; an idempotent "Tag existing notifications" action files older ones.
- **Admin** — compact hub with headline quicklinks (exact Cloudflare zone DNS
  page, Cloudflare Workers & Pages, Resend domains, Resend API keys) and
  centered overlay menus for
  **Sending** (local / Resend / SMTP relay), **App passwords**, **Aliases**,
  **Add domain** and **New mailbox**. Mailboxes and Domains are clean lists with
  **separate detail views** (`/admin?mailbox=<id>`, `/admin/domains?domain=<id>`,
  with Back) instead of side panels; destructive actions confirm in-app.
  Password resets are emailed one-time links shown in a result popup, and
  accounts with 2FA show a **Reset 2FA** action (the owner account is protected
  from non-owner admins; the last owner cannot be disabled or deleted). Switch the acting mailbox (topbar or Admin → Accounts) and see
  which mailbox is current; domain lists cover MX/SPF/DKIM/DMARC.
  Every mailbox's uploaded profile image (Settings → Signature) is shown in the
  Admin mailboxes list/detail, the Accounts list, the topbar mailbox switcher
  (trigger + popover rows) and the account menu, falling back to initials when
  a mailbox has no image.
- **Settings** — split into deep-linkable views (`/settings?view=…`): Profile,
  Mail (layout), Appearance, Signature, Password (+ Session), Two-factor, App
  passwords, Agent tokens, Advanced and **Backup** (owner-only) — with scrollable
  tabs on mobile. See
  [`docs/settings.md`](docs/settings.md).
- **Agents** — docs and scoped bearer tokens for `/api/agent`, plus a stdio
  **MCP server** (15 tools) for Claude Desktop, Cursor and DeepSeek Harness.
- **Storage adapters** — attachments in SQLite (VPS + Worker), `fs` or R2;
  NDJSON backup/restore; orphan GC and backend migration.
- **Backup in Settings** (owner-only) — **Settings → Backup** shows the host's
  encrypted daily backups: schedule/retention, latest archive + age, archive
  list with streaming downloads, **Create backup now** (host trigger, live
  status), key-path/escrow reminder, and the portable NDJSON export. Hidden from
  non-owners; reports unavailable on Workers (export still works). See
  [`docs/storage.md`](docs/storage.md#settings--backup).
- **One command, two targets** — release installer (`install.sh`) or
  `pnpm ship vps` / `pnpm ship worker`; **Deploy to Cloudflare** quicklink for
  Workers. Docs: [`docs/deploy.md`](docs/deploy.md), [`docs/workers.md`](docs/workers.md).

---

## Screenshots

[mail (Gmail layout)](docs/screens/mail-gmail.png) · [Load more](docs/screens/mail-load-more.png) ·
[multi-select](docs/screens/mail-multiselect.png) · [mail](docs/screens/mail.png) ·
[mobile mail](docs/screens/mobile-mail-list.png) · [mobile reader](docs/screens/mobile-mail-reader.png) ·
[mobile compose](docs/screens/mobile-compose.png) · [resizable compose](docs/screens/compose-resize.png) · [mobile drawer](docs/screens/mobile-drawer.png) ·
[empty trash](docs/screens/trash-empty-list.png) · [empty trash confirm](docs/screens/trash-empty-confirm.png) ·
[classic split layout](docs/screens/mail-split.png) ·
[calendar](docs/screens/calendar.png) · [week view](docs/screens/calendar-week.png) ·
[day view](docs/screens/calendar-day.png) · [availability picker](docs/screens/calendar-availability.png) ·
[content templates](docs/screens/calendar-templates.png) · [booking](docs/screens/booking.png) ·
[booking (custom content)](docs/screens/booking-custom.png) ·
[settings](docs/screens/settings.png) · [settings: mail layout](docs/screens/settings-mail.png) ·
[settings: password](docs/screens/settings-password.png) ·
[settings: two-factor](docs/screens/settings-two-factor.png) · [login: two-factor](docs/screens/login-two-factor.png) ·
[settings: backup](docs/screens/settings-backup.png) ·
[sender identity](docs/screens/settings-identity.png) ·
[appearance](docs/screens/appearance.png) · [dark mail](docs/screens/dark-mail.png) ·
[dark calendar](docs/screens/dark-calendar.png) · [dark admin](docs/screens/dark-admin.png) ·
[Sand theme](docs/screens/theme-sand.png) · [background image](docs/screens/background.png) ·
[HTML mail + logo](docs/screens/mail-html.png) · [sender avatars](docs/screens/mail-avatars.png) ·
[forms](docs/screens/forms.png) · [form categories](docs/screens/forms-categories.png) ·
[form submission + reply](docs/screens/forms-submission.png) ·
[admin](docs/screens/admin.png) · [mailbox detail](docs/screens/admin-mailbox-detail.png) ·
[admin sending modal](docs/screens/admin-sending.png) ·
[domains](docs/screens/domains.png) · [domain detail](docs/screens/domain-detail.png) ·
[accounts](docs/screens/accounts.png) · [password reset result](docs/screens/accounts-reset.png) ·
[admin mobile](docs/screens/admin-mobile.png) ·
[command palette](docs/screens/palette.png) ·
[categories](docs/screens/categories.png) · [agent access](docs/screens/agent-access.png).

---

## Install in one command

The released package is on the [GitHub Releases](https://github.com/AdrianTuci1/dino-mail/releases/latest)
page (source archives + `install.sh` + `SHA256SUMS`). `install.sh` downloads and
verifies the release, configures `.env`/secrets, issues a Let's Encrypt
certificate (HTTP-01, shared by Caddy + IMAP/SMTP), starts the stack, installs
encrypted daily backups + certificate renewal, runs a first backup and prints
the DNS records to publish.

**VPS — one command** (Ubuntu/Debian, root, Docker + Compose v2; ports
25/80/143/443/465/587/993 free):

```bash
curl -fsSL https://github.com/AdrianTuci1/dino-mail/releases/latest/download/install.sh \
  | sudo bash -s -- --domain mail.example.com --email you@example.com --admin-email you@example.com
```

Then open `https://mail.example.com` to create the owner account and publish
MX/SPF/DKIM/DMARC from Admin → Domains. Mail clients use IMAP 993 / submission
465 with an app password (Settings → App passwords). Useful flags: `--no-tls`,
`--local`, `--no-start`, `--dry-run`, `--dir`, `--version`; run the script with
`--help` or read [`scripts/install.sh`](scripts/install.sh).

**Cloudflare Workers — one command** (Node 22+, pnpm, wrangler auth):

```bash
curl -fsSL https://github.com/AdrianTuci1/dino-mail/releases/latest/download/install.sh \
  | bash -s -- worker
```

or click the **Deploy to Cloudflare** quicklink above
([`deploy.workers.cloudflare.com`](https://deploy.workers.cloudflare.com/?url=https://github.com/AdrianTuci1/dino-mail/tree/main/app)):
it clones `app/` into your GitHub account, builds it and creates the
`dino-mail` Worker. Set the `SESSION_SECRET`, `INGEST_SECRET` and (for outbound
mail) `RESEND_API_KEY` secrets in the dashboard or with `wrangler secret put`,
then route Email Routing to the Worker. The Worker derives its public URL from
the request when `APP_URL` is left at the localhost default; the Admin →
Quicklinks row has a **Cloudflare Workers** shortcut.

**Manual / development:** clone the repo and use `pnpm ship vps` / `pnpm ship
worker` (see below); the installer just automates that flow.

## First login

- **Fresh install / Workers:** open the printed URL. Until an owner password
  exists, DinoMail shows the **Setup** screen (`/setup`): enter the owner email,
  name and a password (at least 8 characters). The first account becomes the
  **owner** and is signed in immediately — no invite or email is needed. After
  setup, the same page becomes the normal **Sign in** screen (email + password).
  The installer's `--admin-email` only pre-fills the owner email; the password is
  always chosen in this setup form.
- **Invited accounts:** **Admin → Accounts → Invite/Reset** creates a one-time
  link (24 h). Opening it sets the password and signs the user in; invite/reset
  redemption never bypasses 2FA. Invitations can be emailed (when Resend/SMTP is
  configured) or copied from the result popup.
- **2FA:** after signing in, enable it in **Settings → Two-factor** (scan the QR
  or enter the manual key, save the 10 recovery codes). The next sign-in asks for
  the password first and then a 6-digit TOTP code (or one recovery code). Lost
  device: **Admin → Accounts → Reset 2FA** (owner-protected). App passwords
  (IMAP/SMTP) and agent tokens are separate credentials and are not 2FA-gated.
- **Apple Mail / iPhone:** create an app password in **Settings → App passwords**
  and use it in Mail — server `mail.example.com`, IMAP 993 SSL, submission 465
  SSL (or 587 STARTTLS), user = mailbox address, password = app password. Do not
  use the web password in mail clients.
- **Lost password:** there is no unauthenticated “forgot password” form. A
  signed-in owner/admin creates a reset link from **Admin → Accounts**; the owner
  can reset their own password while signed in. If the sole owner is locked out,
  use the server-side break-glass documented in [`SECURITY.md`](SECURITY.md)
  (one-time reset link/DB access) — never send passwords over chat.
- **Production `mail.staticlabs.ro`:** already set up with owner
  `hello@staticlabs.ro`; sign in with the existing password (2FA is currently
  disabled for that account).

## Quick start (VPS, manual)

Requires Node 22+ and Docker. The ship script creates `.env` on first run.

```bash
git clone https://github.com/AdrianTuci1/dino-mail
cd dino-mail

pnpm ship vps        # build UI + typecheck + docker compose up -d --build
```

Then edit `.env` (`SESSION_SECRET`, `APP_URL`, `ADMIN_EMAIL`) and run the same
command again. SMTP 25, IMAP 143, submission 587 and the app on 3000 are exposed
by `docker-compose.yml`; Caddy is included for TLS. **One command per deploy:**
`pnpm ship vps`. On a remote host: `VPS_HOST=root@mail.example.com pnpm ship vps`.

## Deploy to Cloudflare Workers

Workers run the UI + the full API with SQLite in a Durable Object, inbound mail
through **Email Routing** and outbound through **Resend**. There are no TCP
listeners on Workers, so native IMAP/SMTP clients need the VPS target.

- **Quicklink:** [![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/AdrianTuci1/dino-mail/tree/main/app)
  clones `app/`, builds it and creates the `dino-mail` Worker in your account.
  Add the `SESSION_SECRET`, `INGEST_SECRET` and `RESEND_API_KEY` secrets, point
  Email Routing at the Worker, and you are done. (Admin → Quicklinks also has a
  Cloudflare Workers link.)
- **CLI, one command:** `curl -fsSL https://github.com/AdrianTuci1/dino-mail/releases/latest/download/install.sh | bash -s -- worker`
  (after `wrangler login`, or with `CLOUDFLARE_API_TOKEN` +
  `CLOUDFLARE_ACCOUNT_ID`). Add `--domain mail.example.com` to set `APP_URL`.
- **Manual:** `cd app && pnpm install`, set the secrets with
  `pnpm exec wrangler secret put`, then `cd .. && pnpm ship worker` (or
  `cd app && pnpm exec wrangler deploy`). `wrangler.jsonc` builds the client
  (`pnpm build`) before bundling.

`APP_URL` is optional on Workers: when it is unset or still the localhost
default, the Worker derives the public origin from each request (for
`*.workers.dev` or a custom domain) so fresh deploys work without a config
round-trip. Set it to a canonical origin if you attach a custom domain and want
links to use it. Dry-run either target with `pnpm ship worker --dry-run` /
`pnpm ship vps --dry-run`. Full matrix: [`docs/deploy.md`](docs/deploy.md) and
[`docs/workers.md`](docs/workers.md).

## curl

Health check after publishing (no auth):

```bash
curl -s https://mail.example.com/api/health
# {"ok":true,"service":"DinoMail","runtime":"node"}
```

Agent access (create a token in **Settings → Agent access**, scope `read`/`send`):

```bash
export DINO_MAIL=https://mail.example.com
export TOKEN=mm_...

curl -s -H "Authorization: Bearer $TOKEN" "$DINO_MAIL/api/agent/me"
curl -s -H "Authorization: Bearer $TOKEN" "$DINO_MAIL/api/agent/messages?folder=inbox&limit=5"

# send a message
curl -s -X POST "$DINO_MAIL/api/agent/send" \
  -H "Authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d '{"to":"ana@example.com","subject":"Hello from curl","text":"It works."}'

# reply in-thread
curl -s -X POST "$DINO_MAIL/api/agent/reply" \
  -H "Authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d '{"messageId":"<id>","text":"Thanks, noted."}'
```

Sending with an attachment (base64, 10 files / 5 MB total):

```bash
curl -s -X POST "$DINO_MAIL/api/agent/send" \
  -H "Authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d "{\"to\":\"ana@example.com\",\"subject\":\"Report\",\"text\":\"See attached\",
       \"attachments\":[{\"filename\":\"report.txt\",\"mimeType\":\"text/plain\",
       \"contentBase64\":\"$(base64 -i report.txt)\"}]}"
```

Session-cookie endpoints (mail, calendar, admin) are the ones the web UI uses;
the agent API is the scriptable surface, and `mcp/` wraps it for LLMs.

## Security

Hardening applied in 1.0.0 is documented in [`SECURITY.md`](SECURITY.md) and
[`docs/security.md`](docs/security.md): TOTP 2FA + recovery codes, owner
protection, folder-scoped IDOR fixes, CSRF/Origin + JSON checks, body/rate
limits, viewer restrictions, security headers/CSP, IMAP/SMTP TLS-only auth with
brute-force throttling and pre-auth limits, owner-only backup/restore,
encrypted daily backups + restore drill (visible/downloadable/triggerable from
owner-only Settings → Backup; archives stream as attachments, names validated,
key never read by the app), SSH key-only + fail2ban + UFW on the reference
host, container capability drop + `NoNewPrivileges`, SPF/DMARC
quarantine/TLS-RPT/CAA and an on-host health/backup/cert alert script
([`deploy/controlpanel/healthcheck.sh`](deploy/controlpanel/healthcheck.sh)).

Open risks are listed in [`SECURITY.md`](SECURITY.md): no WebAuthn/passkeys or
step-up re-auth yet; IMAP/SMTP app passwords and agent tokens are not gated by
2FA; inbound mail is not SPF/DKIM/DMARC-verified in-app (use an authenticating
MTA for anti-spoofing); no at-rest encryption or audit log; no MTA-STS; the
container runs as root with dropped capabilities; remote images load by default;
external uptime monitoring and backup key escrow/offsite copy remain operator
tasks. Please report vulnerabilities privately to the maintainer.

## Local development

```bash
cd app
pnpm install
pnpm dev          # UI 5173, API 3000, SMTP 2525, IMAP 1143, submission 2587
pnpm typecheck
pnpm build
```

`AUTH_DISABLED=1` skips login in development; `pnpm dev:worker` runs the Worker
runtime locally. Send yourself a test message (no mail server needed):

```bash
node --input-type=module -e "
import nodemailer from 'nodemailer';
const t = nodemailer.createTransport({host:'127.0.0.1', port:2525, secure:false});
await t.sendMail({from:'Ana <ana@example.com>', to:'you@localhost', subject:'Hello', text:'First message'});
"
```

## MCP (agents)

```bash
cd mcp && pnpm install
MORROW_URL=https://mail.example.com MORROW_TOKEN=mm_... node index.mjs   # stdio
```

Claude Desktop / Cursor config and the DeepSeek Harness plugin bundle are in
[`mcp/README.md`](mcp/README.md); tool reference and scopes in
[`docs/mcp.md`](docs/mcp.md) and [`app/docs/agent-api.md`](app/docs/agent-api.md).

## Docs

- [`SECURITY.md`](SECURITY.md) — security posture, applied hardening, open risks, incident checklist
- [`CHANGELOG.md`](CHANGELOG.md) — release history · [v1.1.1](docs/release-notes/1.1.1.md) / [v1.1.0](docs/release-notes/1.1.0.md) / [v1.0.0](docs/release-notes/1.0.0.md) release notes
- [`docs/deploy.md`](docs/deploy.md) — VPS vs Workers, installer, env, DNS, troubleshooting
- [`docs/workers.md`](docs/workers.md) — Workers target, Durable Object SQLite, Email Routing, Deploy-to-Cloudflare
- [`docs/security.md`](docs/security.md) — headers/CSP, CSRF, body/rate limits, 2FA design, verification
- [`docs/architecture.md`](docs/architecture.md) — runtime split, data model, API
- [`docs/imap.md`](docs/imap.md) — IMAP capabilities, Apple Mail settings, keywords
- [`docs/storage.md`](docs/storage.md) — attachment adapters, backup/restore, GC
- [`docs/calendar.md`](docs/calendar.md) · [`docs/send.md`](docs/send.md) · [`docs/domains.md`](docs/domains.md)
- [`docs/forms.md`](docs/forms.md) — public form endpoints, CORS, notifications, replies
- [`docs/appearance.md`](docs/appearance.md) — per-account themes, tokens, background image
- [`docs/mail-view.md`](docs/mail-view.md) — HTML email rendering, sanitizer/sandbox, sender avatars
- [`docs/mail-ui.md`](docs/mail-ui.md) — Gmail/split layout, multi-select + batch API, pagination, mobile shell
- [`docs/settings.md`](docs/settings.md) — Settings views, deep links, per-view behaviour
- [`docs/mcp.md`](docs/mcp.md) · [`app/docs/agent-api.md`](app/docs/agent-api.md)

## Known gaps

- No relational Postgres adapter yet: the store is synchronous (`node:sqlite` /
  DO SQL) and needs an async repository layer; the attachment store already has
  the adapter seam and the roadmap is in [`docs/storage.md`](docs/storage.md).
- Workers has no IMAP/SMTP listeners; the two targets keep separate stores.
- Shared folder grants are web/API-only (IMAP authenticates as an account).
- Drafts don't keep attachments; autosave is last-write-wins across tabs.
- Overrides cover title/time/all-day/cancel only; changing a rule drops them.
- Full-install restore only (merge/replace), not point-in-time/partial.
- IMAP: supports `AUTH=PLAIN`/`SASL-IR` (Apple Mail) and LOGIN; no SCRAM/OAUTH
  and no SEARCH MODSEQ yet.
- 2FA covers app sign-in only: IMAP/SMTP app passwords and agent bearer tokens
  are not gated by TOTP (revoke them separately on device loss); no WebAuthn/
  passkeys or step-up re-auth for backup/restore/token creation; the TOTP secret
  is stored in the SQLite DB (protect backups); a sole owner who loses both
  authenticator and recovery codes needs the documented DB break-glass.
- Inbound mail is not SPF/DKIM/DMARC-verified by DinoMail itself; direct SMTP
  senders can forge an internal `From` (put an authenticating MTA in front of
  port 25 for production anti-spoofing). No at-rest encryption, audit log,
  MTA-STS or non-root container yet; remote email images load by default.
- Sender avatars in Gmail/Apple Mail for unknown senders are client-controlled
  (a brand logo there needs BIMI + a Verified Mark Certificate); the DinoMail
  mark appears in the HTML signature and as the web app's profile image. In
  DinoMail's own reader, external sender images are best-effort (Gravatar +
  domain icon; email does not transmit Gmail/Google profile photos — see
  [`docs/mail-view.md`](docs/mail-view.md#limits-and-risks)).
- HTML email renders in a sandboxed iframe with remote images on by default (so
  signature logos show); senders that hard-code light/dark text colours may not
  follow the theme, and there is no per-message "block images" toggle yet.
- Appearance: one background per mailbox (no crop/position/blur controls, no
  server-side resize); the login page always starts light; the active theme
  lives on `.app[data-theme]` because the design-system wrapper owns
  `html[data-theme]` — see [`docs/appearance.md`](docs/appearance.md).
- Forms: no CAPTCHA/Turnstile and no hosted public form page yet; the form is
  embedded on the site. Rate limiting is in-memory and notification failure
  after storage is not retried — see [`docs/forms.md`](docs/forms.md#gaps-and-limitations).
- Mail list: select-all and Shift-ranges cover loaded rows; search is capped at
  100 matches; browser Back does not close the Gmail-style reader (use Back/Esc).
  See [`docs/mail-ui.md`](docs/mail-ui.md#limits).
- Calendar: booking slots are 09:00–17:00 style windows from the availability
  grid (no multi-window per-day breaks); week/day views render in the event's
  own timezone; see [`docs/calendar.md`](docs/calendar.md).

## Naming and compatibility

The product brand is **DinoMail** (no hyphen; renamed from **Morrow**) and the
repository is [`dino-mail`](https://github.com/AdrianTuci1/dino-mail). The
hyphenated `dino-mail` slug is used only for technical identifiers: the repo
URL/path, package names (`dino-mail`, `dino-mail-mcp`), asset/file names
(`dino-mail-mark.svg`, `dino-mail-design-review.pdf`, `dino-mail-calendar.ics`),
the Worker and R2 names, sample domains (`@dino-mail.app`) and internal
headers/events/paths. Some identifiers keep their pre-rename names so existing
data, sessions, backups and deployments keep working:

- cookies `morrow_session` / `morrow_account` and the `MORROW_*` MCP env vars
  (`MORROW_URL`, `MORROW_TOKEN`, `MORROW_TIMEOUT_MS`);
- database tables/columns, the `morrow-backup` backup format and
  `morrow-backup-<iso>` file names;
- calendar UID suffix `@morrow` and the `X-MORROW-SERIES` ICS property;
- Docker stack/service/secret/volume/image names (`morrow`, `morrow_app`,
  `morrow_session_secret`, `morrow_morrow-data`, `morrow:0.1.0`), the production
  host `mail.staticlabs.ro`, the `Staticlabs` sender identity and the
  `/opt/morrow-src`, `/etc/morrow` paths on the production host, plus the
  `~/morrow` directory used by `pnpm ship vps` on an existing VPS;
- existing domains keep the DKIM selector stored with them; new domains default
  to `dinomail` (the pre-rename default was `morrow`).

The Cloudflare Worker is now named `dino-mail` in `app/wrangler.jsonc` (the
previous name was `morrow`, so the first Worker deploy creates the new Worker
rather than updating the old one), and the internal Email Routing → Durable
Object header is `x-dino-mail-ingest` (both sides ship in the same Worker
version). The R2 example bucket is `dino-mail-attachments`; an existing R2
deployment keeps whatever bucket it already configured.

## License

[MIT](LICENSE) © 2026 Adrian Tucicovenco. Use it, self-host it, fork it, ship it —
just keep the copyright notice. No warranty.
