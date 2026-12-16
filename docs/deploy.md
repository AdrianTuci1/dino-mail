# Deploying DinoMail

One codebase, two deploy targets, one command each. The UI and the Hono API are
shared (`app/src/server/app.ts`); only the runtime entry differs.

```
app/src/server/node.ts      VPS target   HTTP + SMTP + IMAP + submission (ports)
app/src/server/worker.ts    Worker target assets + API in a Durable Object + Email Routing
```

| | `pnpm ship vps` | `pnpm ship worker` |
|---|---|---|
| UI + API | ✅ | ✅ |
| Store | SQLite file on a volume | Durable Object SQLite |
| Mail inbound | your SMTP listener (MX → your IP, port 25) | Cloudflare Email Routing → Worker |
| Mail outbound | SMTP relay or Resend | Resend |
| IMAP / SMTP submission (Apple Mail) | ✅ 993/143 IMAP + 465/587 submission (TLS) | ❌ no TCP listeners on Workers |
| Phone | native Mail apps via IMAP | the web app (PWA) |
| Scaling | one process | single DO serializes API traffic (fine for one team) |
| Cost | VPS | Free plan friendly (Workers + DO SQLite + Email Routing) |

Pick the VPS target when people use native mail clients; pick the Worker target
when the web UI is enough. Do not split the store between the two: one runtime
owns the data.

---

## One-command install from a GitHub Release

The [release page](https://github.com/AdrianTuci1/dino-mail/releases/latest)
ships the source archives, `install.sh` and `SHA256SUMS`. `install.sh` is the
recommended way to stand up a new install:

```bash
# VPS (root, Docker Compose v2, domain pointing at this host, ports 25/80/143/443/465/587/993 free)
curl -fsSL https://github.com/AdrianTuci1/dino-mail/releases/latest/download/install.sh \
  | sudo bash -s -- --domain mail.example.com --email you@example.com --admin-email you@example.com

# Cloudflare Workers (Node 22+, pnpm, wrangler login or CLOUDFLARE_API_TOKEN + CLOUDFLARE_ACCOUNT_ID)
curl -fsSL https://github.com/AdrianTuci1/dino-mail/releases/latest/download/install.sh \
  | bash -s -- worker

install.sh --dry-run   # print the plan without changing anything
install.sh --help      # all flags (--no-tls, --local, --no-start, --dir, --version, ...)
```

The VPS flow verifies the release checksum, writes `.env` (generated
`SESSION_SECRET`/`INGEST_SECRET`), obtains a Let's Encrypt certificate with
certbot HTTP-01 and mounts `/etc/letsencrypt` into Caddy + the app
(`docker-compose.tls.yml` + `deploy/vps/Caddyfile`) so IMAP/SMTP share it,
starts the stack, installs encrypted daily backups (`/var/backups/dino-mail`,
key `/etc/dino-mail/backup.key`) and certificate-renewal cron, runs a first
backup and prints the DNS steps. Use `--no-tls` for a web-only/HTTP-test host or
`--local` for a localhost test. On Workers, `install.sh worker` builds and
deploys the Worker, writes `SESSION_SECRET`/`INGEST_SECRET` (and
`RESEND_API_KEY` when provided) with `wrangler secret put`, and prints the URL
plus Email Routing steps. The **Deploy to Cloudflare** button in the README is
the dashboard equivalent.

## First login

A fresh install has no password: the first visit shows the **Setup** screen
(`POST /api/setup`) and the first account becomes the owner (email, optional
name, password ≥ 8 characters). No invite or mail delivery is required for this
step. After setup `/setup` reports `needsSetup:false` and the same page is the
normal sign-in form. If 2FA is enabled, login is a challenge followed by a
TOTP/recovery-code step. Other accounts join via **Admin → Accounts →
Invite/Reset** one-time links (24 h, single use); there is no anonymous
forgot-password flow — a signed-in owner/admin issues the reset link. Apple
Mail/iPhone use an app password from **Settings → App passwords**, not the web
password.

## One command (manual)

From the repository root:

```bash
pnpm ship vps      # build UI + typecheck + docker compose up -d --build
pnpm ship worker   # build UI + wrangler deploy
pnpm ship          # same as vps (or set DEPLOY_TARGET=worker)

pnpm ship vps --dry-run     # typecheck + `docker compose config -q`
pnpm ship worker --dry-run  # bundle with `wrangler deploy --dry-run`
```

The command always rebuilds the client first, so a stale `dist/client` cannot be
deployed. `pnpm ship vps` runs locally by default; set `VPS_HOST` to build on a
remote machine instead:

```bash
VPS_HOST=root@mail.example.com pnpm ship vps
# packs the repo (no node_modules/dist/data), copies it over SSH,
# then runs `docker compose up -d --build` there
```

---

## VPS target

Requirements: Docker + Compose on the host, a domain with DNS control.

1. `cp .env.example .env` (the ship script does it for you on first run) and edit
   at least:
   - `APP_URL=https://mail.example.com`
   - `SESSION_SECRET` (`openssl rand -hex 32`)
   - `ADMIN_EMAIL`
   - `APP_DOMAIN` (used by Caddy)
2. `pnpm ship vps`
3. DNS:
   - `MX` for the mail domain → the host (`mail.example.com`)
   - A/AAAA for the web UI and for `imap.`/`smtp.` if you use those hostnames
   - Publish the DKIM/SPF/DMARC records the Admin → Domains screen shows
4. First visit: open `https://…` and create the owner account (setup screen).
5. Native clients (Apple Mail, iPhone, Thunderbird): IMAP 993 (implicit TLS) /
   143 (STARTTLS), submission 465 (implicit TLS) / 587 (STARTTLS), password
   from Admin → App passwords. For TLS you need a certificate for the mail
   hostname, e.g. Let's Encrypt DNS-01:

   ```bash
   # on the host (or once locally, then copy the PEM pair next to the stack)
   certbot certonly --dns-cloudflare --dns-cloudflare-credentials ~/.secrets/cloudflare.ini \
     -d mail.example.com --config-dir ./certs --work-dir ./certs/work --logs-dir ./certs/logs
   ```

   Mount `fullchain.pem`/`privkey.pem` and set `IMAP_TLS_KEY`/`IMAP_TLS_CERT`
   (submission and inbound SMTP reuse that pair via `*_TLS_*` fallback; see
   [`imap.md`](imap.md#submission-tls-smtp-for-apple-mail)). `docker-compose.yml`
   publishes 25/143/993/587/465 and sets `IMAP_TLS_MODE=both`,
   `SUBMISSION_TLS_MODE=both`. Details in `docs/imap.md`.

Data lives in the `mail-data` volume (`/app/data/mail.db`). Back it up by copying
the file (stop the container first, or use SQLite's backup API).

---

## Worker target

Requirements: a Cloudflare account, `wrangler login` (or
`CLOUDFLARE_API_TOKEN` + `CLOUDFLARE_ACCOUNT_ID` with Workers Scripts:Edit), a
domain on Cloudflare.

Fastest path: the **Deploy to Cloudflare** button in the README
([`deploy.workers.cloudflare.com`](https://deploy.workers.cloudflare.com/?url=https://github.com/AdrianTuci1/dino-mail/tree/main/app))
or `install.sh worker`. Manual steps:

1. `cd app && pnpm install` (wrangler runs `pnpm build` from
   `wrangler.jsonc`'s `build.command` before bundling; `pnpm exec vite build`
   alone is not needed)
2. Secrets:
   ```bash
   pnpm exec wrangler secret put SESSION_SECRET   # openssl rand -hex 32
   pnpm exec wrangler secret put INGEST_SECRET   # openssl rand -hex 32 (Email Routing auth)
   pnpm exec wrangler secret put RESEND_API_KEY  # outbound; only for SEND_PROVIDER=resend
   ```
3. `pnpm ship worker` (or `cd app && pnpm exec wrangler deploy`) — this applies
   the SQLite Durable Object migration (`new_sqlite_classes: ["MailStore"]`).
4. Inbound mail: Cloudflare dashboard → Email → Email Routing → route the mail
   domain to this Worker. The `email()` handler posts the raw message to the DO
   ingest endpoint authenticated with `INGEST_SECRET`; no MX/TCP server needed.
5. Outbound mail: Resend (HTTP). Configure the API key and `MAIL_FROM` in
   `app/wrangler.jsonc` vars or with `wrangler secret put`.
6. First visit: `https://<worker-url>` → setup screen. When `APP_URL` is left
   at the localhost default, the Worker derives the public origin from each
   request (`*.workers.dev` or custom domain); set it to the canonical origin in
   `app/wrangler.jsonc` if you want links to use a custom domain. Admin →
   Quicklinks has a **Cloudflare Workers** shortcut (exact account URL when
   `CLOUDFLARE_ACCOUNT_ID` is set).

Local Worker dev:

```bash
cd app
pnpm dev:worker     # wrangler dev, http://localhost:8787
```

State is kept in `app/.wrangler/state` (delete it for a clean database).

Notes and limitations for this target are in [`workers.md`](workers.md): no
IMAP/SMTP listeners, no nodemailer SMTP provider, DKIM keys must be secrets
(no file paths), expunge/rate-limit state is per-isolate, and there is no
migration tool from a Node `mail.db` into the Durable Object.

---

## Security and operations

Security posture, applied hardening and open risks: [`SECURITY.md`](../SECURITY.md)
and [`security.md`](security.md). 2FA (TOTP + recovery codes) is in Settings →
Two-factor. Release/version history: [`CHANGELOG.md`](../CHANGELOG.md). For the
reference Swarm host, `deploy/controlpanel/` contains the hardened stack file,
`backup.sh`, `cert-renew.sh`, `healthcheck.sh` (on-host alerts via Resend) and
`harden-services.sh` (capability drop + NoNewPrivileges after deploy).

## Security defaults (both targets)

The Hono app sets the security headers itself (CSP, HSTS over HTTPS only,
`X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, `Referrer-Policy`,
`Permissions-Policy`), enforces CSRF (`Origin` / `Sec-Fetch-Site` +
`application/json` on cookie-authenticated mutations and on setup/login/invite/
reset), and caps request bodies (64 KB on auth/booking, 16 MB default, restore
exempt). The Worker applies the same headers to static assets it serves. Caddy
mirrors the header block and adds a coarse `request_body` cap; note the
production Caddyfile's 128 MB cap is below the 2 GiB `RESTORE_MAX_BYTES` default,
so very large restores need it raised. The booking endpoint is rate limited per
IP+slug and capped at 180 days ahead. Two-factor authentication (TOTP +
single-use recovery codes) is available per account from Settings → Two-factor;
it needs no extra env var or secret (the TOTP secret and challenge rows live in
the same `mail.db` / Durable Object SQLite storage, so protect DB backups), and
Admin → Accounts → Reset 2FA is the lost-device recovery. Details, exemptions
and verification commands: [`security.md`](security.md).

---

## Local development (no deploy)

```bash
cd app
pnpm dev          # Vite (5173) + Node API/HTTP (3000) + SMTP 2525 + IMAP 1143 + submission 2587
pnpm typecheck
pnpm build        # Node target: dist/client + dist/server
```

`AUTH_DISABLED=1` skips login in development. `pnpm dev:worker` runs the Worker
target locally when you need to test that runtime.

## Troubleshooting

- `pnpm` warning about ignored build scripts (`@astryxdesign/core`, `esbuild`,
  `workerd`): harmless; the ship script runs pnpm with `verifyDepsBeforeRun`
  off. Approve them with `pnpm approve-builds` if you prefer a clean install.
- `wrangler deploy` fails with a Durable Object migration error: the class list
  changed — add a new migration tag in `app/wrangler.jsonc` instead of renaming
  the existing one, and never delete the SQLite class (it owns the data).
- `docker compose` complains about a missing `.env`: run `pnpm ship vps` once
  (it creates it from `.env.example`) or copy it manually.
- Worker returns `node_runtime_required` or a 502 on send: that path needs the
  Node runtime (SMTP provider) or a Resend key. Use the VPS target for IMAP/SMTP.
- Apple Mail says the outgoing server "cannot be verified" / refuses login on
  port 587: no certificate is configured for submission, or the client is forced
  to plaintext. Set `IMAP_TLS_KEY`/`IMAP_TLS_CERT` (or `SUBMISSION_TLS_*`) and use
  port 465 with TLS/SSL or 587 with STARTTLS.
