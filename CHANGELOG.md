# Changelog

All notable changes to DinoMail. Dates are UTC.

## [1.1.1] — 2026-12-16

### Fixed

- Settings → Backup intro copy no longer reads "every daily at 03:17 server time".
- `scripts/release.sh --publish` now pushes the current branch before tagging, so
  a release tag and `main` always point at the same commit (v1.1.0's tag was
  correct, but `main` had to be pushed separately).

## [1.1.0] — 2026-12-16

### Added

- **Settings → Backup (owner-only)**: the host's encrypted daily backups are now
  visible in the app — schedule/retention, latest archive with age and size,
  archive list with streaming downloads, **Create backup now** with live status
  polling (host cron trigger, 30 s rate limit, no overwrite of a queued request),
  key-path + escrow reminder, warnings for missing/stale backups, and the
  portable NDJSON export (`GET /api/admin/backup`) with a restore hint. Hidden
  from non-owners (owner-only notice on deep link); reports `available:false` on
  Workers where the export still works.
  API: `GET /api/admin/backup/status`, `GET /api/admin/backup/archives/:name`,
  `POST /api/admin/backup/run` (all `backup.manage`; archive names validated;
  key contents never read; see `docs/storage.md#settings--backup`).
- **On-demand backup trigger**: `deploy/controlpanel/backup-trigger.sh` (prod,
  cron every minute, `/var/lib/morrow-backup-control`) and
  `deploy/vps/backup-trigger.sh` (installer, `/var/lib/dino-mail-backup-control`);
  the Swarm/Compose stacks mount the encrypted archive dir read-only and the
  control dir read-write. Daily and on-demand runs share a `flock` lock.
- **First-login documentation**: README + `docs/deploy.md` now explain the
  `/setup` owner flow (first account = owner, no invite/mail needed), 2FA
  step-up, invite/reset links, lost-password break-glass, and Apple Mail app
  passwords.
- Installer/compose wiring for `BACKUP_DIR`, `BACKUP_KEY_PATH`,
  `BACKUP_SCHEDULE`, `BACKUP_ARCHIVES_KEEP`, the read-only archive mount and the
  on-demand control dir; `docs/screens/settings-backup.png` + `backup-view-smoke`
  (51 checks) and `backup-ui-smoke` (30 checks); `settings-views-smoke` now
  covers 10 owner tabs / 9 member tabs.

## [1.0.0] — 2026-12-16

First public DinoMail release (the codebase was previously released as Morrow
v0.1.0). Self-hosted mail, calendar, booking, forms and admin in one product;
one codebase targets a VPS (Docker) or Cloudflare Workers.

### Added

- **One-command install** from a GitHub Release:
  `curl -fsSL https://github.com/AdrianTuci1/dino-mail/releases/latest/download/install.sh | sudo bash -s -- --domain mail.example.com --email you@example.com`.
  The installer verifies the release SHA-256, configures `.env` and secrets,
  obtains a Let's Encrypt certificate (certbot HTTP-01, shared with
  Caddy/IMAP/SMTP), starts the Docker Compose stack, installs encrypted daily
  backups + certificate-renewal cron, runs a first backup and prints DNS steps.
  `install.sh worker` (or the **Deploy to Cloudflare** quicklink) deploys the
  Workers target.
- **Two-factor authentication (TOTP)**: RFC 6238 (6 digits, 30 s, SHA-1, ±1
  step) + ten single-use recovery codes per account; enrolment in Settings →
  Two-factor with QR code, manual key and downloadable codes; two-step login
  (challenge, not a session, until the code verifies); replay protection;
  login-rate-limited verify; Admin → Accounts → Reset 2FA for lost devices
  (owner-protected, revokes target sessions); password resets/invites never
  bypass 2FA.
- **Cloudflare Workers quicklinks**: Admin → Quicklinks now includes
  Cloudflare Workers & Pages (exact account URL when `CLOUDFLARE_ACCOUNT_ID` is
  set), README has a **Deploy to Cloudflare** button and CLI flow, and the
  Worker derives `APP_URL` from the request when it is left at the localhost
  default (so `*.workers.dev` and custom-domain deploys work without a config
  round-trip). `wrangler.jsonc` builds the client before deploy.
- **On-host monitoring** (`deploy/controlpanel/healthcheck.sh`, cron every
  10 min): HTTP health, app/Caddy replicas, IMAP 993 + submission 465 TLS,
  backup freshness, certificate expiry, disk, UFW and fail2ban; emails via
  Resend on new/ongoing failures (deduped, 6 h re-alert) and on recovery.
- **CAA** for `mail.staticlabs.ro` (Let's Encrypt only, with `iodef`),
  alongside the previously added apex SPF, DMARC `p=quarantine` and TLS-RPT.
- **Release tooling**: `scripts/install.sh`, `scripts/release.sh`,
  `deploy/vps/` helpers (Caddyfile + TLS overlay + backup/cert-renew scripts),
  `deploy/controlpanel/healthcheck.sh`, `CHANGELOG.md` and release notes.

### Security hardening

- Owner-account protection (`owner_protected`, `last_owner`): non-owner admins
  cannot set/reset/invite/disable/delete the owner; backup export and restore
  are owner-only (`backup.manage`); self password changes require the current
  password; any password set/reset/invite revokes app passwords and agent
  tokens.
- Folder-scoped grants enforced on threads, attachment list/download/inline/
  raw/stream and draft routes (404 outside the grant).
- CSRF: cookie-authenticated mutations validate `Origin`/`Sec-Fetch-Site` and
  require `application/json`; unauthenticated setup/login/reset/invite POSTs
  require JSON. Body limits (64 KB auth/booking, 16 MB API, 2 GiB owner-only
  restore), booking rate limit + 180-day horizon + atomic slot insert.
- Security headers + CSP (Hono Node/Worker, mirrored by Caddy), HSTS. Viewer
  accounts cannot mint app passwords or write-capable agent tokens;
  `GET /api/admin/mailboxes` and `POST /api/send/test` are admin-only; generic
  500 responses; `@hono/node-server` upgraded to 2.1.13.
- IMAP/SMTP: `LOGINDISABLED` + `[PRIVACYREQUIRED]` before STARTTLS; auth
  throttling shared by IMAP and submission; pre-auth timeout and
  line/literal/connection/queue limits; submission refuses plaintext AUTH;
  inbound SMTP connection/message-rate limits; reserved `forms`/`form-*` plus
  tags ignored.
- Apple Mail compatibility: `AUTH=PLAIN`/`SASL-IR`, `SPECIAL-USE`, `LITERAL+`,
  RFC 3501 `INTERNALDATE`, auto-created standard folders, `\Junk` mapping.
- Operations: SSH key-only + fail2ban + UFW (22/25/80/143/443/465/587/993),
  container `cap_drop: ALL` + `CAP_NET_BIND_SERVICE` + `NoNewPrivileges`
  (`harden-services.sh`), encrypted daily backups + integrity check, data
  volume `0700`, cert renewal only restarts services when the cert changed,
  OS/kernel upgrades + reboot, CAA/DMARC/SPF/TLS-RPT.

### Fixed

- Certificate renewal cron restarted app + Caddy every day even when the
  certificate was not due (brief daily 502 window); it now compares the
  certificate hash and restarts only on a real renewal.
- Empty-Trash, mobile/split layout, compose resize and mailbox-image fixes from
  the 0.1.x line are included.

### Known limitations

- No WebAuthn/passkeys and no step-up re-authentication for backup/restore or
  token creation; TOTP/app passwords/agent tokens are independent (2FA covers
  app sign-in, not IMAP/SMTP app passwords or agent bearer tokens); the TOTP
  secret is stored in the SQLite database (protect backups); a sole owner who
  loses both authenticator and recovery codes needs the documented DB
  break-glass.
- Inbound mail is not SPF/DKIM/DMARC-verified by DinoMail itself (use an
  authenticating MTA such as Rspamd/OpenDMARC in front of port 25 for
  anti-spoofing).
- No at-rest encryption (SQLite/attachments), no audit log, no MTA-STS yet;
  container still runs as root (capabilities dropped); remote email images load
  by default; no external uptime monitoring is bundled (the on-host healthcheck
  cannot alert if the host itself is down); backups are encrypted locally and
  need manual key escrow + offsite copy.
- Workers target has no IMAP/SMTP listeners and no migration from a Node
  `mail.db`; see `docs/workers.md`.
