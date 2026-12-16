# Security

DinoMail is a self-hosted mail, calendar, booking and forms stack. This page
records the controls we rely on, the hardening applied to the production
instance on **2026-12-16**, and the risks that are still open. It is an
engineering summary, not a certification or a substitute for an independent
penetration test.

## Architecture in one minute

- One Node process (`app/src/server`) serves the web UI/API, SMTP (25),
  IMAP (143 STARTTLS + 993 implicit TLS) and submission (587 STARTTLS + 465
  implicit TLS). SQLite (`mail.db`) is the mail store; attachments use the
  same database in the default `sqlite` store.
- Caddy terminates HTTPS on 80/443 and proxies to the app; both use the same
  Let's Encrypt certificate (certbot DNS-01, `/etc/morrow/letsencrypt`).
- Sessions are opaque 256-bit tokens, stored only as a SHA-256 hash and sent in
  an HMAC-signed `HttpOnly`, `Secure`, `SameSite=Lax` cookie. Passwords and app
  passwords use scrypt; agent tokens and reset/invite tokens are stored hashed.
- Roles: `owner` (domains, owner lifecycle, backup/restore, mailboxes),
  `admin` (mailboxes/accounts/forms/sending except owner lifecycle),
  `member` (own mailbox + grants), `viewer` (read-only where granted; cannot
  create agent tokens or app passwords). Per-folder grants are enforced on
  message, thread, attachment and draft access.
- Email HTML is rebuilt from an allowlist and rendered in a sandboxed iframe
  (`allow-same-origin allow-popups`, no scripts/forms/top-navigation), with a
  `no-referrer` policy; the app never injects `bodyHtml` into its own DOM.

## Hardening applied 2026-12-16

Infrastructure (production `controlpanel`):

- **SSH key-only**: `PermitRootLogin prohibit-password`, `PasswordAuthentication
  no`, `KbdInteractiveAuthentication no`, `MaxAuthTries 4`, X11/agent forwarding
  off (cloud-init `ssh_pwauth: 0` so it does not re-enable passwords on boot).
- **Firewall**: UFW default deny incoming; only 22 (rate-limited), 25, 80, 143,
  443, 465, 587, 993 are open. Docker's Swarm manager/gossip ports
  (2377/7946), the app's internal 3000 and Caddy admin 2019 are not reachable
  from the internet.
- **fail2ban** (`sshd` jail: 5 failures / 10 min → 1 h ban, systemd backend).
  The host had seen ~134k failed SSH attempts in a week before this.
- **Monitoring** (`deploy/controlpanel/healthcheck.sh`, installed as
  `/usr/local/bin/morrow-healthcheck.sh`, cron every 10 min): checks the HTTPS
  health endpoint, app/Caddy replicas, IMAP 993 + submission 465 TLS, backup
  freshness (26 h), certificate expiry (14 days), disk (90 %), UFW and fail2ban;
  emails `hello@staticlabs.ro` through Resend on a new/ongoing failure (deduped,
  re-alert every 6 h) and on recovery. It runs on the host, so a host-level
  outage still needs an external uptime check.
- **OS maintenance (2026-12-16)**: 74 pending packages upgraded (kernel
  6.8.0-155, Docker/containerd 29.10.2/2.4.3, OpenSSL/libc etc.), host rebooted;
  `pending=0`, `reboot-required` clear. The reboot rolled Swarm services; the
  few non-Morrow stacks that exited were force-restarted and verified 1/1.
- **Certificate renewal**: `/usr/local/bin/morrow-cert-renew.sh` (cron 04:17)
  restarts app + Caddy only when `fullchain.pem` actually changes; the previous
  unconditional restart caused a brief daily 502 window.
- **Container capabilities**: `app` and `caddy` run with `cap_drop: [ALL]`,
  `cap_add: [NET_BIND_SERVICE]` and `NoNewPrivileges=true`. Docker Swarm ignores
  compose `security_opt`, so the repo ships
  `deploy/controlpanel/harden-services.sh` (installed as
  `/usr/local/bin/morrow-harden-services.sh`) and it is run after every stack
  deploy; `CapEff` is `0000000000000400` (only `CAP_NET_BIND_SERVICE`). They
  still run as root (root-owned data volume/TLS key); a non-root image user is
  a follow-up.
- **Data volume** is `0700` (database/WAL/SHM `0600`), root-owned.
- **Backups**: `/usr/local/bin/morrow-backup.sh` runs daily at 03:17 from
  `/etc/cron.d/morrow-backup` and writes encrypted archives to
  `/var/backups/morrow` (`0700`, archives `0600`, 14 kept). It snapshots SQLite
  with `VACUUM INTO`, verifies `PRAGMA integrity_check`, packs a manifest with
  SHA-256 + deployed git revision, and encrypts with AES-256-CBC/PBKDF2 using
  `/etc/morrow/backup.key` (0600, root-only). See deploy/controlpanel/README.md
  → Backups.
- **Edge headers**: Caddy sets HSTS (`max-age=31536000; includeSubDomains`),
  `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`,
  `Referrer-Policy: strict-origin-when-cross-origin`, `Permissions-Policy`,
  CSP (`default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline';
  img-src 'self' data: blob: https: http:; …; frame-ancestors 'none'`), and caps
  request bodies (128 MB; the app applies tighter per-route limits, with an
  owner-only 2 GiB cap for restore). The app repeats the headers so the
  Worker/direct paths are covered too.
- **Email authentication**: apex SPF `v=spf1 include:_spf.forge.rmta.net ~all`,
  DMARC `p=quarantine; pct=100; rua=mailto:hello@staticlabs.ro; adkim=r;
  aspf=r`, TLS-RPT `_smtp._tls` to `hello@staticlabs.ro`. Resend DKIM
  (`resend._domainkey`) and `send.staticlabs.ro` SPF were already in place.
  CAA was added for `mail.staticlabs.ro` only (issue + issuewild
  `letsencrypt.org`, `iodef mailto:hello@staticlabs.ro`); the apex/other
  subdomains are untouched so other services' CAs are not constrained. MTA-STS
  is still not configured (needs a policy host/cert).

Application (see commits around 2026-12-16):

- Folder-scoped grants are enforced on `GET /api/mail/thread/:id`, attachment
  list/download/inline/raw routes and draft reads.
- Non-owner admins cannot set/reset/invite/disable/delete the `owner` account;
  the last enabled owner cannot be disabled/deleted. Backup export and restore
  are owner-only. Self-service password changes require the current password.
- Any password set/reset/invite redemption revokes the account's app passwords
  and agent tokens.
- **Two-factor authentication** (TOTP RFC 6238 + 10 single-use recovery codes)
  is available per account from Settings → Two-factor. Login is a two-step
  challenge (no session until the TOTP/recovery code verifies; codes are
  replay-protected and rate-limited through the login limiter); admin password
  sets and reset/invite redemption never bypass it. Admin → Accounts → Reset 2FA
  (owner-protected; self-reset refused) is the lost-device path, revoking the
  target's sessions while keeping password/app passwords. TOTP secrets live in
  the SQLite store — protect backups; IMAP/SMTP app passwords and agent tokens
  are not gated by 2FA and should be revoked separately on device loss.
- State-changing API requests with auth cookies are checked against `Origin` /
  `Sec-Fetch-Site`; JSON mutations require `application/json` (blocks
  same-site/text-plain CSRF). Body limits and login/booking/IMAP/SMTP auth
  throttling were added; IMAP refuses plaintext LOGIN/AUTHENTICATE when TLS is
  configured, caps pre-auth literals/lines/connections and closes unauth
  sockets; SMTP inbound is connection/rate limited; plus-addressing can no
  longer set reserved `forms` / `form-*` categories.
- IMAP: `AUTH=PLAIN`/`SASL-IR`, `SPECIAL-USE`, `LITERAL+`, RFC 3501
  `INTERNALDATE`, standard folders auto-created on login, `\Junk` mapping.
- `@hono/node-server` upgraded past the `serveStatic` double-decode advisory
  (GHSA-rmxm-3fg6-px4f) — see `app/package.json`.
- `GET /api/admin/mailboxes` and `POST /api/send/test` require admin; `viewer`
  cannot mint agent tokens or app passwords; 500 responses return generic
  messages instead of raw `error.message`.
- **Backup visibility** is owner-only (`backup.manage`):
  `GET /api/admin/backup/status`, `GET /api/admin/backup/archives/:name` and
  `POST /api/admin/backup/run` (Settings → Backup). Only regular files matching
  `(morrow|dino-mail)-backup-<UTC>.tar.gz.enc` in the read-only `BACKUP_DIR`
  mount are listed/served (traversal, symlinks and junk names → 404); downloads
  stream as `application/octet-stream` attachment with `private, no-store` +
  `nosniff`. The app never reads the encryption key — only its path is shown
  with an escrow warning. On-demand runs are JSON/CSRF-protected, rate-limited
  (30 s per owner → 429 + `Retry-After`), refuse to overwrite a queued request
  (409), and are written to the host control dir; a root cron trigger runs
  `morrow-backup.sh` and records status. Non-owners get 403 and no nav item.

## Open risks / recommended next steps

1. **No WebAuthn/passkeys and no step-up re-authentication** for
   backup/restore/token creation. TOTP + recovery codes now cover app sign-in,
   but IMAP/SMTP app passwords and agent bearer tokens are not gated by 2FA, the
   TOTP secret is stored in the SQLite DB, and a sole owner who loses both
   authenticator and recovery codes needs the documented DB break-glass.
   Sessions last 30 days without idle timeout or a session-management UI — still
   the largest remaining application risk for an account controlling mail,
   domains and forms.
2. **Inbound mail is not SPF/DKIM/DMARC-verified** by DinoMail itself. A direct
   SMTP sender can forge an internal `From` (and, if a form token is known, the
   `X-DinoMail-Form*` headers), which is a phishing/mislabeling vector. Add an
   authenticating MTA (e.g. Rspamd/OpenDMARC) in front of port 25 or implement
   verification in ingest and surface "unverified sender".
3. **Data at rest is not encrypted** (SQLite, attachments, sessions, form PII,
   sender-avatar cache) and backups are encrypted but stored on the same host.
   Copy `/etc/morrow/backup.key` to an offline/password-manager escrow and
   copy encrypted archives offsite; without the key archives are unrecoverable.
   Define retention/erasure for forms, logs, trash and ex-employees; add a
   privacy notice (mail is not end-to-end encrypted; owners/admins can read it).
4. **Container runs as root** (with dropped capabilities) and shares the Docker
   host with other stacks. Move to a non-root user with a chowned volume, read-
   only rootfs + tmpfs, and resource limits; keep secrets in files read directly
   rather than exported into `/proc/1/environ`.
5. **Email DNS**: consider MTA-STS (needs `mta-sts.staticlabs.ro` policy +
   cert) and moving DMARC from `p=quarantine` to `p=reject` after monitoring
   reports (reports already arrive at `hello@staticlabs.ro`). CAA for the mail
   host is in place; review before adding CAA on the apex/other subdomains.
6. **No audit log** of admin actions (mailbox changes, resets, backup/restore,
   token minting) despite older docs mentioning one; add an append-only table
   and view.
7. **Remote images load by default** (tracking pixels) and external sender
   avatars send MD5/domain to Gravatar/DuckDuckGo. Add "block remote images"
   default + a proxy opt-in; disclose subprocessors.
8. **Dependency/OS hygiene**: no CI/Dependabot; pin images by digest and add
   `pnpm audit --prod` + tests to CI. The host was patched and rebooted on
   2026-12-16; keep applying kernel/security updates in a maintenance window and
   keep external monitoring on. An independent penetration test is recommended
   before onboarding third-party mailboxes.
9. **Backup key escrow and offsite copy** are manual; no restore drill has been
   scheduled. Rehearse restore quarterly (see deploy README).

## Handling a suspected compromise

1. Rotate the affected account password (this revokes other sessions, app
   passwords and agent tokens for that account); revoke any remaining app
   passwords/agent tokens from Settings. If 2FA may be compromised, reset it via
   Admin → Accounts → Reset 2FA (or Settings → Two-factor) and re-enrol with a
   new authenticator; review recovery codes.
2. If the host may be involved: disable the stack's public ports / UFW, rotate
   `morrow_session_secret`, `morrow_resend_api_key`,
   `morrow_cloudflare_api_token`, the TLS cert/key and `/etc/morrow/backup.key`
   (re-encrypt backups), and inspect `/var/log/auth.log`, fail2ban and
   `docker service logs`.
3. Restore from an encrypted backup only after verifying its SHA-256 and
   `PRAGMA integrity_check`.
