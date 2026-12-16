# Deploying DinoMail on controlpanel (mail.staticlabs.ro)

> **Naming:** the product is now **DinoMail**, but the live production
> identifiers keep their pre-rename names so the running deployment, cron jobs
> and secrets stay valid: stack `morrow`, services `morrow_app`/`morrow_caddy`,
> image `morrow:0.1.0`, volume `morrow_morrow-data`, secrets
> `morrow_session_secret`/`morrow_resend_api_key`/`morrow_cloudflare_api_token`,
> checkout `/opt/morrow-src`, config dir `/etc/morrow`, and the hostname
> `mail.staticlabs.ro`. The repo URL is now
> `https://github.com/AdrianTuci1/dino-mail`.

> **Live since 2026-12-15.** The stack runs on `controlpanel` at
> **https://mail.staticlabs.ro** (web, IMAP 993/143, submission 465/587,
> inbound SMTP 25), with a Let's Encrypt certificate renewed by cron and
> outbound through Resend from `hello@staticlabs.ro`.
>
> **Mail for `staticlabs.ro` was moved off Google Workspace on 2026-12-15:**
> the MX now points to `mail.staticlabs.ro` (priority 10), replacing
> `smtp.google.com`. A catch-all alias `*@staticlabs.ro` routes every address
> to the `hello@staticlabs.ro` account until dedicated accounts exist, and a
> DMARC monitor record (`p=none`, reports to `hello@staticlabs.ro`) was added.
> The owner account is `hello@staticlabs.ro`; the setup password was issued at
> deploy time and should be changed in Settings.
>
> **Sender identity (2026-12-15):** Settings → Sender identity & signature holds
> display name `Staticlabs`, footer text, and the Staticlabs profile image
> (uploaded; served publicly at `/api/branding/avatar`). Outgoing mail is
> `From: Staticlabs <hello@staticlabs.ro>` with a text footer and an HTML
> signature block carrying the logo (`docs/send.md`). Calendar events can list
> invitees and send iTIP invitations (`Invitation: …`, `invite.ics`, METHOD:REQUEST;
> updates bump SEQUENCE; deletions/removals send METHOD:CANCEL).
>
> **DNS/Resend in the UI:** Admin → Domains shows each domain's MX/SPF/DKIM/
> DMARC records with Copy / Copy all, an **Apply records** button that writes
> them straight to Cloudflare through the API (no CLI/agent needed), **Check
> DNS**, **Open Cloudflare ↗** (direct DNS page), and **Open Resend ↗** links in
> Admin → Sending. Multiple receiving domains can be added; mailboxes can be
> created on the primary domain or any added domain (Admin → New mailbox →
> Domain), and aliases/catch-alls route mail per domain.
>
> **Forms (2026-12-15):** live form *Contact staticlabs.ro* (`public_token`
> `contact`, recipient `hello@staticlabs.ro`, origins `https://staticlabs.ro` +
> `https://www.staticlabs.ro`, success redirect `https://staticlabs.ro/contact`,
> email field `email`, active + store on) → public endpoint
> `https://mail.staticlabs.ro/api/forms/contact`. Notifications land in the
> `hello@staticlabs.ro` Inbox with `Reply-To` = visitor; submissions are read and
> answered from **Admin → Forms → Submissions** (reply sends from the acting
> account and marks the submission replied). The reworked staticlabs React site
> (`staticaugust/lonai`, `/contact`) posts the matching form; the old live build
> still targets `/api/contact`, so the site must be deployed for the browser form
> to work in production. Rate limit is in-memory per process (5/min, 20/hour per
> form+IP); no Turnstile yet.
>
> **2026-12-16 UX batch (live):** Admin now shows Mailboxes/Domains as lists
> with separate detail views (`/admin?mailbox=<id>`, `/admin/domains?domain=<id>`,
> Back + reload/back/forward); Settings is split into deep-linkable views
> (`/settings?view=profile|mail|appearance|signature|password|app-passwords|agent-tokens|advanced`,
> Change password under **Password**); the mail list defaults to the
> **Gmail-style single column** (`GET/PUT /api/settings/mail`, per mailbox; Split
> option in Settings → Mail), with multi-select + bulk actions
> (`POST /api/mail/batch`), Load more pagination (50/page), and a mobile
> master/detail shell; the Calendar has **Month / Week / Day** views, event
> content templates + invitation note, delete/cancel confirmations, and the
> booking page has editable **Title / Description / Location** plus availability
> (duration, per-day hours, weekdays via a visual week-grid picker) —
> `GET/PATCH /api/calendar/settings`; form notifications are auto-tagged under
> **Mail → Categories** (`forms` + `form-<token>`, default `form-contact`) with
> `POST /api/admin/forms/<id>/tag-existing` to file older notifications.
> Production settings applied: booking title "Book a call with Staticlabs",
> description, location "Google Meet", 30-min Mon–Fri 09:00–17:00; live
> `contact` form category `form-contact`.
>
> **Deploy note:** the app publishes host-mode ports, so `update_config.order`
> must stay `stop-first` — a start-first roll fails with "host-mode port already
> in use". Redeploy an existing stack with
> `docker service update --force --image morrow:0.1.0 morrow_app` after building.

This is the Swarm stack for the production mail host. It follows the
`core-infra` Swarm conventions (pin to the manager, named volume, docker
secrets, json-file logging), with one deliberate exception: the hostname is
**not** behind the Cloudflare Tunnel.

## Why not the tunnel

`mail.staticlabs.ro` has to answer on 25/143/993/587/465 for Apple Mail and for
incoming mail. Cloudflare's proxy and Tunnel only carry HTTP(S), and a proxied
record would resolve IMAP/SMTP clients to Cloudflare's edge. The hostname is
therefore a **DNS-only A record** to the manager's public IP, and Caddy serves
the web UI with the same Let's Encrypt certificate the mail listeners use.

The trade-off: the web login is reachable directly on the internet (the app has
its own auth; no Cloudflare Access), and ports 25/143/993/587/465/80/443 are
open on the manager. That is a change from the "no public ports" default of
the other stacks — documented here on purpose.

## What exists on the server

| Item | Path / name |
| --- | --- |
| Source checkout (for the image build) | `/opt/morrow-src` |
| Image | `morrow:0.1.0` (built from `/opt/morrow-src/app`) |
| Stack file | `/root/swarm/stacks/morrow.yml` (copied from this directory) |
| Caddyfile | `/etc/morrow/Caddyfile` |
| Let's Encrypt cert | `/etc/morrow/letsencrypt/live/mail.staticlabs.ro/{fullchain,privkey}.pem` |
| Certbot DNS-01 credentials | `/etc/morrow/cloudflare.ini` (mode 600, not in git) |
| Data volume | `morrow_morrow-data` (SQLite + attachment chunks) |
| Secrets | `morrow_session_secret`, `morrow_resend_api_key`, `morrow_cloudflare_api_token` |

## First deploy

1. **DNS**: A `mail.staticlabs.ro` → `185.185.83.154`, **proxied off**.
   (The Resend records for `staticlabs.ro` — DKIM + `send`/`rsend` CNAME already
   exist; outbound through Resend works with a send-only key.)

2. **Image**:

   ```bash
   ssh controlpanel
   git clone --depth 1 https://github.com/AdrianTuci1/dino-mail /opt/morrow-src
   cd /opt/morrow-src/app && docker build -t morrow:0.1.0 .
   ```

3. **Secrets** (once):

   ```bash
   openssl rand -hex 32 | ssh controlpanel 'docker secret create morrow_session_secret -'
   printf '%s' "$RESEND_API_KEY" | ssh controlpanel 'docker secret create morrow_resend_api_key -'
   ```

4. **Certificate** (Let's Encrypt DNS-01 via Cloudflare; the token needs
   `Zone → DNS → Edit` on `staticlabs.ro`):

   ```bash
   # /etc/morrow/cloudflare.ini: dns_cloudflare_api_token = <token>
   docker run --rm \
     -v /etc/morrow/letsencrypt:/etc/letsencrypt \
     -v /etc/morrow/cloudflare.ini:/cloudflare.ini:ro \
     certbot/dns-cloudflare certonly --dns-cloudflare \
       --dns-cloudflare-credentials /cloudflare.ini \
       -d mail.staticlabs.ro --agree-tos -m adrian@tuci.dev --non-interactive
   ```

5. **Files and stack**:

   ```bash
   scp deploy/controlpanel/Caddyfile controlpanel:/etc/morrow/Caddyfile
   scp deploy/controlpanel/morrow.yml controlpanel:/root/swarm/stacks/morrow.yml
   ssh controlpanel 'cd /root/swarm/stacks && docker stack deploy -c morrow.yml morrow'
   ```

   First start seeds the account `hello@staticlabs.ro`; open
   `https://mail.staticlabs.ro` and complete the setup screen, or call
   `POST /api/setup` with `{email, password}`.

6. **MX** — inbound mail for `@staticlabs.ro` requires replacing the current
   Google Workspace MX with `mail.staticlabs.ro`. Do this only when you accept
   that existing `@staticlabs.ro` mail stops going to Google:

   ```
   staticlabs.ro  MX 10 mail.staticlabs.ro.
   ```

   Without the MX change the web UI, IMAP and outbound (Resend) work, but
   incoming mail to `@staticlabs.ro` still lands at Google.

## Apple Mail

Create an app password in **Settings → App passwords**, then add the account:

| Field | Value |
| --- | --- |
| Email | `you@staticlabs.ro` |
| IMAP server | `mail.staticlabs.ro`, port 993, TLS/SSL |
| SMTP server | `mail.staticlabs.ro`, port 465, TLS/SSL (or 587 + STARTTLS) |
| Username | full address |
| Password | the app password |

Outbound from Apple Mail goes to the submission listener, which relays through
Resend using the authenticated account's address as From — the account must be
on a domain verified in Resend (`staticlabs.ro` is).

## Testing

```bash
curl -s https://mail.staticlabs.ro/api/health
# {"ok":true,"service":"DinoMail","runtime":"node"}

# IMAP/SMTP from the outside:
openssl s_client -connect mail.staticlabs.ro:993 -servername mail.staticlabs.ro -quiet </dev/null
openssl s_client -connect mail.staticlabs.ro:465 -servername mail.staticlabs.ro -quiet </dev/null
```

A real send test through the app: sign in, **Admin → Sending → Send test**, or
`POST /api/agent/send` with a scoped token.

## Certificate renewal

Let's Encrypt certificates last 90 days. Use a cron entry on the manager that
renews with DNS-01 and restarts both services (the app reads the PEM files at
startup; Caddy also loads them at startup):

```cron
17 4 * * * /usr/local/bin/morrow-cert-renew.sh >> /var/log/morrow-cert-renew.log 2>&1
```

The script (`deploy/controlpanel/cert-renew.sh`) runs certbot DNS-01 and restarts
`morrow_app` + `morrow_caddy` **only when `fullchain.pem` actually changed**
(compares SHA-256 before/after). An unconditional restart after `certbot renew`
caused a brief daily 502 window even when the certificate was not due; the log
now records either "certificate renewed … restarting" or "certificate not due;
services not restarted".

## Security hardening (2026-12-16)

See the repository [`SECURITY.md`](../../SECURITY.md) for the full summary.
On this host we applied:

- SSH key-only (`/etc/ssh/sshd_config.d/99-dino-hardening.conf`; the cloud-init
  `50-cloud-init.conf` is changed to `PasswordAuthentication no` and
  `/etc/cloud/cloud.cfg.d/99-ssh.cfg` has `ssh_pwauth: 0`). Test a **new** SSH
  session before closing the old one after any sshd change.
- UFW active (default deny incoming): 22 (rate-limited), 25, 80, 143, 443, 465,
  587, 993. Swarm 2377/7946, app 3000 and Caddy 2019 are not internet-reachable.
- fail2ban `sshd` jail (5 failures / 10 min -> 1 h ban, systemd backend).
- App + Caddy `cap_drop: [ALL]`, `cap_add: [NET_BIND_SERVICE]` from `morrow.yml`,
  plus `NoNewPrivileges=true`: Docker Swarm ignores compose `security_opt`, so
  run `deploy/controlpanel/harden-services.sh` (installed as
  `/usr/local/bin/morrow-harden-services.sh`) after every `docker stack deploy`.
  Verify with
  `docker exec $(docker ps -q -f name=morrow_app | head -1) grep NoNewPrivs /proc/1/status`
  → `NoNewPrivs: 1` and `CapEff: 0000000000000400` (only `CAP_NET_BIND_SERVICE`).
- `/etc/morrow/Caddyfile` sets HSTS, CSP, X-Frame-Options, nosniff,
  Referrer-Policy, Permissions-Policy and `request_body { max_size 128MB }`;
  the app also sets headers/body limits per route.
- DNS: apex SPF (`include:_spf.forge.rmta.net ~all`), DMARC
  `p=quarantine; pct=100; ...`, TLS-RPT `_smtp._tls`, CAA on
  `mail.staticlabs.ro` only (issue/issuewild `letsencrypt.org`, iodef). Keep
  `send.staticlabs.ro` SPF/DKIM and `resend._domainkey` untouched.
- Monitoring: `/usr/local/bin/morrow-healthcheck.sh` (from
  `deploy/controlpanel/healthcheck.sh`, cron every 10 min) checks
  health/replicas/mail TLS/backup age/cert days/disk/UFW/fail2ban and emails
  `hello@staticlabs.ro` through Resend on new/persistent failures and recovery.
  Pair it with an external uptime check (host-down cannot self-report).
- OS: 74 pending packages (kernel 6.8.0-155, Docker 29.10.2) were installed and
  the host rebooted on 2026-12-16; `pending=0`. The reboot rolls Swarm tasks; if
  a non-Morrow service exits on boot (`Complete`, 0/1), force-restart it with
  `docker service update --force <stack>_<service>` and verify 1/1.
- Certificate renewal: `/usr/local/bin/morrow-cert-renew.sh` (from
  `deploy/controlpanel/cert-renew.sh`, cron 04:17) restarts app + Caddy only
  when `fullchain.pem` actually changes; verify with
  `tail /var/log/morrow-cert-renew.log` (expect "certificate not due").

## Backups

**In the app:** the owner sees the automatic backups in **Settings → Backup**
(archives list, latest age, download encrypted archive, portable NDJSON export,
and **Create backup now**; non-owners get 403 / no nav item). The app mounts
`/var/backups/morrow` read-only and `/var/lib/morrow-backup-control` at
`/run/morrow-backup`; `/etc/cron.d/morrow-backup-trigger` runs
`/usr/local/bin/morrow-backup-trigger.sh` every minute and executes
`morrow-backup.sh` when the app writes `request.json`, recording
`status.json` for the UI. Both scripts share `/var/lock/morrow-backup.lock`, so
on-demand and scheduled runs never overlap.

Daily encrypted backup on the manager:

```bash
/usr/local/bin/morrow-backup.sh            # installed from deploy/controlpanel/backup.sh
# /etc/cron.d/morrow-backup: 17 3 * * * root /usr/local/bin/morrow-backup.sh >> /var/log/morrow-backup.log 2>&1
ls -la /var/backups/morrow                 # 0700 dir, 0600 encrypted archives, 14 kept
```

The script snapshots SQLite with `VACUUM INTO` in the running container, checks
`PRAGMA integrity_check`, packs `mail.db` + `manifest.json` (deployed git
revision + SHA-256), and encrypts with AES-256-CBC/PBKDF2 using
`/etc/morrow/backup.key` (root-only, generated once). **The key is not in the
archive and not in git** — escrow it in your password manager/offline safe, and
copy the encrypted archives offsite (e.g. `rsync -a root@controlpanel:/var/backups/morrow/ ~/dino-mail-backups/`).
A backup contains all mail, password/token hashes and provider credentials.

Restore drill:

```bash
ssh controlpanel
T=$(mktemp -d); chmod 700 "$T"
openssl enc -d -aes-256-cbc -pbkdf2 -iter 200000 -pass file:/etc/morrow/backup.key \
  -in /var/backups/morrow/morrow-backup-<stamp>.tar.gz.enc | tar -xzf - -C "$T"
python3 -c "import sqlite3;print(sqlite3.connect('$T/mail.db').execute('pragma integrity_check').fetchone())"
# Disaster restore (brief downtime): stop app, replace the volume DB, start app.
docker service scale morrow_app=0
cp "$T/mail.db" /var/lib/docker/volumes/morrow_morrow-data/_data/mail.db
rm -f /var/lib/docker/volumes/morrow_morrow-data/_data/mail.db-wal /var/lib/docker/volumes/morrow_morrow-data/_data/mail.db-shm
chmod 600 /var/lib/docker/volumes/morrow_morrow-data/_data/mail.db
docker service scale morrow_app=1
```

## Health monitoring

`/etc/cron.d/morrow-healthcheck` runs `/usr/local/bin/morrow-healthcheck.sh`
every 10 minutes (`/var/log/morrow-healthcheck.log`). It sends via Resend and
dedupes state in `/var/lib/morrow-healthcheck/state`:

- new failure → email; same failure → silent for 6 h, then re-alert;
- recovery → "RECOVERED" email and state cleared;
- manual test: `HEALTHCHECK_TEST=1 /usr/local/bin/morrow-healthcheck.sh`
  (sends a TEST alert without touching the state file);
- simulated failure: `HEALTHCHECK_INSECURE=1 ...` (alerts; exit 1).
- optional external ping: export `HEALTHCHECK_PING_URL=...` (currently unset).

## Operational notes

- Logs: `docker service logs morrow_app`, `docker service logs morrow_caddy`.
  `IMAP_DEBUG=1` (command names + safe summaries) or `IMAP_DEBUG=2` (raw
  incoming chunks, passwords redacted) can be added temporarily via
  `docker service update --env-add IMAP_DEBUG=1 morrow_app` for Apple Mail /
  IMAP client debugging; remove it afterwards (it logs addresses/command names).
- Data: named volume `morrow_morrow-data`; manual export via `cd app && pnpm
  backup` or the owner-only admin NDJSON export (`GET /api/admin/backup`).
- The stack uses host-mode published ports pinned to the manager; worker2 never
  runs a DinoMail task and opens no mail ports.
- The `app` service rolls **stop-first** (host-mode ports cannot overlap on the
  single task); `docker service update --force --image morrow:0.1.0 morrow_app`
  briefly interrupts serving while the image swaps.
