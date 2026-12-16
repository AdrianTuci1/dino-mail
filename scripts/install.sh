#!/usr/bin/env bash
# DinoMail one-command installer.
#
#   VPS (Docker + Caddy + certbot, root):
#     curl -fsSL https://github.com/AdrianTuci1/dino-mail/releases/latest/download/install.sh \
#       | sudo bash -s -- --domain mail.example.com --email you@example.com --admin-email you@example.com
#
#   Cloudflare Workers (Node 22+, wrangler auth):
#     curl -fsSL https://github.com/AdrianTuci1/dino-mail/releases/latest/download/install.sh \
#       | bash -s -- worker
#
# Everything can also be configured with environment variables: DOMAIN/APP_DOMAIN,
# APP_URL, ADMIN_EMAIL, ADMIN_NAME, MAIL_FROM, LETSENCRYPT_EMAIL, RESEND_API_KEY,
# CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID, CLOUDFLARE_ZONE_ID, DINO_MAIL_DIR.
# Run with --help for all flags. --dry-run prints the plan without changing anything.
set -Eeuo pipefail

REPO="AdrianTuci1/dino-mail"
RELEASES="https://github.com/${REPO}/releases"
DOCS="https://github.com/${REPO}"

TARGET="${DEPLOY_TARGET:-vps}"
VERSION="${DINO_MAIL_VERSION:-latest}"
DIR="${DINO_MAIL_DIR:-$HOME/dino-mail}"
DOMAIN="${APP_DOMAIN:-}"
URL="${APP_URL:-}"
EMAIL="${LETSENCRYPT_EMAIL:-${ADMIN_EMAIL:-}}"
ADMIN_EMAIL="${ADMIN_EMAIL:-}"
ADMIN_NAME="${ADMIN_NAME:-}"
MAIL_FROM="${MAIL_FROM:-}"
MAIL_FROM_NAME="${MAIL_FROM_NAME:-}"
RESEND_KEY="${RESEND_API_KEY:-}"
CF_TOKEN="${CLOUDFLARE_API_TOKEN:-}"
CF_ACCOUNT="${CLOUDFLARE_ACCOUNT_ID:-}"
CF_ZONE="${CLOUDFLARE_ZONE_ID:-}"
NO_START=0
DRY_RUN=0
NO_TLS=0
LOCAL=0
DOMAIN_FLAG=0
URL_FLAG=0
ADMIN_FLAG=0

log() { printf '\033[1;36m==>\033[0m %s\n' "$*"; }
warn() { printf '\033[1;33mwarning:\033[0m %s\n' "$*" >&2; }
die() { printf '\033[1;31merror:\033[0m %s\n' "$*" >&2; exit 1; }

usage() {
  cat <<'EOF'
DinoMail installer

USAGE
  install.sh [vps|worker] [options]

TARGETS
  vps       Docker Compose stack on this machine (default). Needs root, Docker
            with Compose v2, a domain, and ports 25/80/143/443/465/587/993 free.
            By default obtains a Let's Encrypt certificate with certbot (HTTP-01,
            port 80) and wires it into Caddy + IMAP/SMTP; installs encrypted daily
            backups and certificate-renewal cron jobs.
  worker    Cloudflare Workers + Durable Object SQLite (web UI + API + Email
            Routing). Needs Node 22+, pnpm and wrangler auth (wrangler login, or
            CLOUDFLARE_API_TOKEN + CLOUDFLARE_ACCOUNT_ID). No IMAP/SMTP listeners.

OPTIONS
  --domain HOST        Public mail/web hostname, e.g. mail.example.com
  --url URL            Public origin (default https://<domain>)
  --email EMAIL        Let's Encrypt account email (default: --admin-email)
  --admin-email EMAIL  Owner mailbox / From address (default admin@<domain>)
  --admin-name NAME    Owner display name (default "DinoMail")
  --from EMAIL         From address for outgoing mail (default: admin email)
  --dir DIR            Install directory (default ~/dino-mail)
  --version TAG        Release tag to install (default: latest)
  --no-tls             VPS: skip certbot/TLS overlay (web via Caddy auto-HTTPS,
                       mail listeners stay plain TCP — not for production mail)
  --local              VPS: local test (APP_URL=http://localhost:3000, no TLS)
  --no-start           VPS: unpack and write .env but do not run certbot/start/cron
  --dry-run            Print the resolved plan and exit
  -h, --help           This help

ENVIRONMENT
  APP_DOMAIN, APP_URL, ADMIN_EMAIL, ADMIN_NAME, MAIL_FROM, MAIL_FROM_NAME,
  LETSENCRYPT_EMAIL, RESEND_API_KEY, CLOUDFLARE_API_TOKEN,
  CLOUDFLARE_ACCOUNT_ID, CLOUDFLARE_ZONE_ID, DINO_MAIL_DIR, DINO_MAIL_VERSION,
  DINO_MAIL_TARBALL (local tarball for tests), DEPLOY_TARGET, DOCKER_HOST.

EXAMPLES
  curl -fsSL https://github.com/AdrianTuci1/dino-mail/releases/latest/download/install.sh \
    | sudo bash -s -- --domain mail.example.com --email you@example.com --admin-email you@example.com

  curl -fsSL https://github.com/AdrianTuci1/dino-mail/releases/latest/download/install.sh \
    | sudo APP_DOMAIN=mail.example.com ADMIN_EMAIL=you@example.com bash

  curl -fsSL https://github.com/AdrianTuci1/dino-mail/releases/latest/download/install.sh \
    | bash -s -- worker

After install open https://<domain> (or the printed workers.dev URL) to create the
owner account, then publish the MX/SPF/DKIM/DMARC records shown in Admin → Domains.
EOF
}

while [ $# -gt 0 ]; do
  case "$1" in
    vps|worker) TARGET="$1"; shift ;;
    --vps) TARGET="vps"; shift ;;
    --worker) TARGET="worker"; shift ;;
    --domain) [ $# -ge 2 ] || die "--domain needs a value"; DOMAIN="$2"; DOMAIN_FLAG=1; shift 2 ;;
    --url) [ $# -ge 2 ] || die "--url needs a value"; URL="$2"; URL_FLAG=1; shift 2 ;;
    --email) [ $# -ge 2 ] || die "--email needs a value"; EMAIL="$2"; shift 2 ;;
    --admin-email) [ $# -ge 2 ] || die "--admin-email needs a value"; ADMIN_EMAIL="$2"; ADMIN_FLAG=1; [ -z "$EMAIL" ] && EMAIL="$2"; shift 2 ;;
    --admin-name) [ $# -ge 2 ] || die "--admin-name needs a value"; ADMIN_NAME="$2"; shift 2 ;;
    --from) [ $# -ge 2 ] || die "--from needs a value"; MAIL_FROM="$2"; shift 2 ;;
    --dir) [ $# -ge 2 ] || die "--dir needs a value"; DIR="$2"; shift 2 ;;
    --version) [ $# -ge 2 ] || die "--version needs a value"; VERSION="$2"; shift 2 ;;
    --no-tls) NO_TLS=1; shift ;;
    --local) LOCAL=1; NO_TLS=1; shift ;;
    --no-start) NO_START=1; shift ;;
    --dry-run) DRY_RUN=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) die "unknown argument: $1 (try --help)" ;;
  esac
done

[ "$TARGET" = "vps" ] || [ "$TARGET" = "worker" ] || die "unknown target '$TARGET' (use vps or worker)"
case "$DIR" in "~"/*) DIR="$HOME/${DIR#~/}" ;; esac

need_cmd() { command -v "$1" >/dev/null 2>&1 || die "missing required command: $1"; }
sha256_file() {
  if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | awk '{print $1}';
  elif command -v shasum >/dev/null 2>&1; then shasum -a 256 "$1" | awk '{print $1}';
  else die "need sha256sum or shasum"; fi
}
env_get() { # file key
  [ -f "$1" ] || return 0
  sed -n "s/^$2=//p" "$1" | tail -1
}
env_set() { # file key value
  python3 - "$1" "$2" "$3" <<'PY'
import sys
path, key, value = sys.argv[1], sys.argv[2], sys.argv[3]
lines = open(path).read().splitlines() if __import__('os').path.exists(path) else []
done = False
out = []
for line in lines:
    if line.startswith(key + '=') or line.startswith('# ' + key + '=') or line.startswith('#' + key + '='):
        if not done:
            out.append(f'{key}={value}')
            done = True
    else:
        out.append(line)
if not done:
    out.append(f'{key}={value}')
open(path, 'w').write('\n'.join(out) + '\n')
PY
}

# Resolve the public origin/domain.
if [ "$LOCAL" = "1" ]; then
  URL="${URL:-http://localhost:3000}"
  NO_TLS=1
fi
if [ -n "$DOMAIN" ] && [ -z "$URL" ]; then URL="https://$DOMAIN"; fi
if [ -z "$DOMAIN" ] && [ -n "$URL" ] && [ "$URL" != "http://localhost:3000" ]; then
  DOMAIN=$(printf '%s' "$URL" | sed -E 's#^https?://##; s#/.*$##; s#:.*$##')
fi

if [ "$DRY_RUN" = "1" ]; then
  USE_TLS=0
  if [ "$TARGET" = "vps" ] && [ "$NO_TLS" != "1" ] && [ -n "$DOMAIN" ] && [ "$DOMAIN" != "localhost" ] && [ "$NO_START" != "1" ]; then USE_TLS=1; fi
  cat <<EOF
DinoMail install plan (dry run — nothing is changed)
  target:        $TARGET
  version:       $VERSION
  install dir:   $DIR
  domain:        ${DOMAIN:-<none>}
  public URL:    ${URL:-<auto>}
  admin email:   ${ADMIN_EMAIL:-<prompt/default admin@domain>}
  mail from:     ${MAIL_FROM:-<admin email>}
  tls (certbot): $([ "$USE_TLS" = "1" ] && echo "yes (HTTP-01 on port 80, /etc/letsencrypt)" || echo "no")
  start stack:   $([ "$NO_START" = "1" ] && echo "no (--no-start)" || echo "yes")
EOF
  if [ "$TARGET" = "vps" ]; then
    echo "  steps: download+verify release, write $DIR/.env, certbot (if TLS), docker compose up -d --build,"
    echo "         install /usr/local/bin/dino-mail-{backup,cert-renew}.sh + /etc/cron.d entries, run first backup"
  else
    echo "  steps: download+verify release, pnpm install in app/, generate/read .env.worker secrets,"
    echo "         wrangler secret put SESSION_SECRET/INGEST_SECRET[/RESEND_API_KEY], wrangler deploy, print URL"
  fi
  exit 0
fi

# ---------------------------------------------------------------------------
# Download + unpack the release
# ---------------------------------------------------------------------------
if [ "$TARGET" = "vps" ] && [ "$NO_START" != "1" ] && [ "$EUID" -ne 0 ]; then
  die "VPS install must run as root (ports 25/80/443, /etc/letsencrypt, cron). Re-run with: curl ... | sudo bash -s -- ..."
fi
if [ "$TARGET" = "vps" ]; then
  need_cmd curl; need_cmd python3; need_cmd openssl
  if [ "$NO_START" != "1" ]; then
    need_cmd docker
    docker info >/dev/null 2>&1 || die "cannot talk to the Docker daemon (is Docker running, and are you root/in the docker group?)"
    docker compose version >/dev/null 2>&1 || die "Docker Compose v2 is required ('docker compose version' failed)"
  fi
else
  need_cmd node; need_cmd curl; need_cmd tar; need_cmd python3
  NODE_MAJOR=$(node -p 'process.versions.node.split(".")[0]')
  [ "$NODE_MAJOR" -ge 22 ] || die "Node 22+ is required for the Worker install (found $(node -v))"
  if ! command -v pnpm >/dev/null 2>&1; then
    if command -v corepack >/dev/null 2>&1; then corepack enable >/dev/null 2>&1 || true; fi
    command -v pnpm >/dev/null 2>&1 || die "pnpm is required (enable corepack or install pnpm 11)"
  fi
fi

TMP=$(mktemp -d "${TMPDIR:-/tmp}/dino-install.XXXXXX")
trap 'rm -rf "$TMP"' EXIT

if [ -n "${DINO_MAIL_TARBALL:-}" ] && [ -f "${DINO_MAIL_TARBALL}" ]; then
  log "Using local tarball $DINO_MAIL_TARBALL"
  cp "$DINO_MAIL_TARBALL" "$TMP/dino-mail.tar.gz"
else
  if [ "$VERSION" = "latest" ]; then
    BASE="$RELEASES/latest/download"; ASSET="dino-mail.tar.gz"
  else
    BASE="$RELEASES/download/$VERSION"; ASSET="dino-mail-$VERSION.tar.gz"
  fi
  log "Downloading $ASSET from GitHub Releases…"
  curl -fsSL --retry 3 --connect-timeout 15 "$BASE/$ASSET" -o "$TMP/$ASSET" \
    || die "could not download $BASE/$ASSET — check the release exists at $RELEASES"
  EXPECTED=""
  if curl -fsSL --retry 2 --connect-timeout 15 "$BASE/SHA256SUMS" -o "$TMP/SHA256SUMS" 2>/dev/null; then
    EXPECTED=$(awk -v f="$ASSET" '$2==f || $2=="*"f {print $1}' "$TMP/SHA256SUMS" | head -1)
  fi
  ACTUAL=$(sha256_file "$TMP/$ASSET")
  if [ -n "$EXPECTED" ]; then
    [ "$EXPECTED" = "$ACTUAL" ] || die "SHA-256 mismatch for $ASSET (expected $EXPECTED, got $ACTUAL)"
    log "Checksum OK ($ASSET)"
  else
    warn "SHA256SUMS not available; skipping checksum verification"
  fi
fi
need_cmd tar; need_cmd gzip
mkdir -p "$TMP/src"
tar -xzf "$TMP/dino-mail.tar.gz" -C "$TMP/src"
[ -f "$TMP/src/docker-compose.yml" ] && [ -d "$TMP/src/app" ] || die "release archive is missing docker-compose.yml/app"

# Preserve user config/secrets across upgrades.
mkdir -p "$DIR"
for f in .env .env.worker; do [ -f "$DIR/$f" ] && cp -p "$DIR/$f" "$TMP/keep-$f"; done
cp -a "$TMP/src/." "$DIR/"
for f in .env .env.worker; do [ -f "$TMP/keep-$f" ] && cp -p "$TMP/keep-$f" "$DIR/$f"; done
log "Unpacked release into $DIR"

# ===========================================================================
# VPS target
# ===========================================================================
install_vps() {
  cd "$DIR"
  local envfile="$DIR/.env"
  local existing=0
  [ -f "$envfile" ] && existing=1

  if [ "$existing" = "1" ]; then
    log "Keeping existing $envfile"
    [ "$DOMAIN_FLAG" = "1" ] && env_set "$envfile" APP_DOMAIN "$DOMAIN"
    [ "$URL_FLAG" = "1" ] && env_set "$envfile" APP_URL "$URL"
    [ "$ADMIN_FLAG" = "1" ] && env_set "$envfile" ADMIN_EMAIL "$ADMIN_EMAIL"
    DOMAIN=$(env_get "$envfile" APP_DOMAIN)
    URL=$(env_get "$envfile" APP_URL)
    if [ -z "$URL" ] && [ -n "$DOMAIN" ]; then URL="https://$DOMAIN"; env_set "$envfile" APP_URL "$URL"; fi
    [ -z "$(env_get "$envfile" SESSION_SECRET)" ] && env_set "$envfile" SESSION_SECRET "$(openssl rand -hex 32)"
    [ -z "$(env_get "$envfile" ADMIN_EMAIL)" ] && env_set "$envfile" ADMIN_EMAIL "${ADMIN_EMAIL:-admin@${DOMAIN:-localhost}}"
  else
    if [ -t 0 ] && [ -z "$DOMAIN" ] && [ "$LOCAL" != "1" ]; then
      read -r -p "Public mail/web hostname (e.g. mail.example.com, blank for local test): " DOMAIN
      [ -n "$DOMAIN" ] && URL="${URL:-https://$DOMAIN}"
    fi
    if [ -z "$DOMAIN" ] && [ "$LOCAL" != "1" ]; then
      warn "no --domain given: installing in local test mode (http://localhost:3000). Mail TLS will be off."
      LOCAL=1; URL="http://localhost:3000"; NO_TLS=1
    fi
    if [ -z "$ADMIN_EMAIL" ]; then if [ -t 0 ]; then read -r -p "Owner email [admin@${DOMAIN:-localhost}]: " ADMIN_EMAIL; fi; fi
    ADMIN_EMAIL="${ADMIN_EMAIL:-admin@${DOMAIN:-localhost}}"
    MAIL_FROM="${MAIL_FROM:-$ADMIN_EMAIL}"
    ADMIN_NAME="${ADMIN_NAME:-DinoMail}"
    MAIL_FROM_NAME="${MAIL_FROM_NAME:-DinoMail}"
    URL="${URL:-https://$DOMAIN}"
    {
      echo "# DinoMail install config — generated by scripts/install.sh on $(date -u +%FT%TZ)."
      echo "# Keep this file private: it contains SESSION_SECRET. See .env.example for all options."
      echo "APP_URL=$URL"
      echo "APP_DOMAIN=${DOMAIN:-localhost}"
      echo "SESSION_SECRET=$(openssl rand -hex 32)"
      echo "INGEST_SECRET=$(openssl rand -hex 32)"
      echo "ADMIN_EMAIL=$ADMIN_EMAIL"
      echo "ADMIN_NAME=$ADMIN_NAME"
      echo "MAIL_FROM=$MAIL_FROM"
      echo "MAIL_FROM_NAME=$MAIL_FROM_NAME"
      echo "MAIL_DB_PATH=./data/mail.db"
      echo "SEND_PROVIDER=$([ -n "$RESEND_KEY" ] && echo resend || echo local)"
      [ -n "$RESEND_KEY" ] && echo "RESEND_API_KEY=$RESEND_KEY"
      [ -n "$CF_TOKEN" ] && echo "CLOUDFLARE_API_TOKEN=$CF_TOKEN"
      [ -n "$CF_ZONE" ] && echo "CLOUDFLARE_ZONE_ID=$CF_ZONE"
      [ -n "$CF_ACCOUNT" ] && echo "CLOUDFLARE_ACCOUNT_ID=$CF_ACCOUNT"
    } > "$envfile"
    chmod 600 "$envfile"
    log "Wrote $envfile (SESSION_SECRET generated)"
  fi

  APP_DOMAIN="$(env_get "$envfile" APP_DOMAIN)"
  APP_URL="$(env_get "$envfile" APP_URL)"
  [ -n "$APP_DOMAIN" ] || APP_DOMAIN="${DOMAIN:-localhost}"
  [ -n "$APP_URL" ] || APP_URL="https://$APP_DOMAIN"
  [ -n "$ADMIN_EMAIL" ] || ADMIN_EMAIL="$(env_get "$envfile" ADMIN_EMAIL)"
  local use_tls=0
  if [ "$NO_TLS" != "1" ] && [ -n "$APP_DOMAIN" ] && [ "$APP_DOMAIN" != "localhost" ] && [ "$APP_DOMAIN" != "127.0.0.1" ]; then use_tls=1; fi
  if [ "$NO_START" = "1" ]; then
    use_tls=0
    log "--no-start: wrote code + .env in $DIR; skipping certbot/compose/cron."
    echo "Next: cd $DIR && docker compose up -d --build"
    return 0
  fi

  # ---- TLS certificate (certbot standalone HTTP-01, shared with mail) ----
  if [ "$use_tls" = "1" ]; then
    log "TLS: issuing/reusing Let's Encrypt certificate for $APP_DOMAIN"
    mkdir -p /etc/letsencrypt /var/lib/letsencrypt
    local cert="/etc/letsencrypt/live/$APP_DOMAIN/fullchain.pem"
    local email_args=(--register-unsafely-without-email)
    [ -n "$EMAIL" ] && email_args=(--email "$EMAIL")
    if [ -s "$cert" ] && openssl x509 -checkend $((7*86400)) -noout -in "$cert" 2>/dev/null; then
      log "Existing certificate valid (>7 days): $cert"
    else
      docker compose -f docker-compose.yml stop caddy >/dev/null 2>&1 || true
      if docker run --rm -p 80:80 \
          -v /etc/letsencrypt:/etc/letsencrypt \
          -v /var/lib/letsencrypt:/var/lib/letsencrypt \
          certbot/certbot certonly --standalone --non-interactive --agree-tos --no-eff-email \
          --keep-until-expiring "${email_args[@]}" -d "$APP_DOMAIN"; then
        log "Certificate issued: $cert"
      else
        warn "certbot failed (DNS A record for $APP_DOMAIN pointing here? port 80 free?). Continuing without mail TLS; web will try Caddy auto-HTTPS."
        use_tls=0
      fi
    fi
  else
    echo "--no-tls/local: skipping certbot; mail listeners will be plain TCP." >&2
  fi

  # ---- Build + start ----
  local compose=(docker compose -f docker-compose.yml)
  [ "$use_tls" = "1" ] && compose+=(-f docker-compose.tls.yml)
  log "Building and starting DinoMail (first build takes a few minutes)…"
  "${compose[@]}" up -d --build || die "docker compose up failed"

  local ok=0 i
  for i in $(seq 1 45); do
    if curl -fsS -m 5 http://127.0.0.1:3000/api/health 2>/dev/null | grep -q '"ok":true'; then ok=1; break; fi
    sleep 2
  done
  if [ "$ok" != "1" ]; then
    warn "health check did not pass; recent app logs:"
    "${compose[@]}" logs --tail 60 app >&2 || true
    die "DinoMail did not become healthy"
  fi
  log "App is healthy"

  # ---- Backup + certificate renewal cron ----
  mkdir -p /etc/dino-mail /var/backups/dino-mail /var/lib/dino-mail-backup-control
  chmod 700 /etc/dino-mail /var/backups/dino-mail /var/lib/dino-mail-backup-control
  {
    echo "# DinoMail VPS install config (generated by install.sh)"
    echo "DINO_MAIL_DIR=$DIR"
    echo "APP_DOMAIN=$APP_DOMAIN"
    echo "APP_URL=$APP_URL"
    echo "USE_TLS=$use_tls"
  } > /etc/dino-mail/install.conf
  chmod 600 /etc/dino-mail/install.conf
  if [ ! -s /etc/dino-mail/backup.key ]; then
    openssl rand -base64 48 > /etc/dino-mail/backup.key
    chmod 600 /etc/dino-mail/backup.key
    log "Generated backup encryption key: /etc/dino-mail/backup.key (ESCROW IT — without it backups are unrecoverable)"
  fi
  install -m 700 "$DIR/deploy/vps/backup.sh" /usr/local/bin/dino-mail-backup.sh
  install -m 700 "$DIR/deploy/vps/backup-trigger.sh" /usr/local/bin/dino-mail-backup-trigger.sh
  install -m 700 "$DIR/deploy/vps/cert-renew.sh" /usr/local/bin/dino-mail-cert-renew.sh
  cat > /etc/cron.d/dino-mail-backup <<'CRON'
# DinoMail encrypted daily backup (03:17 server time) + on-demand trigger (every minute).
17 3 * * * root /usr/local/bin/dino-mail-backup.sh >> /var/log/dino-mail-backup.log 2>&1
* * * * * root /usr/local/bin/dino-mail-backup-trigger.sh >> /var/log/dino-mail-backup.log 2>&1
CRON
  if [ "$use_tls" = "1" ]; then
    cat > /etc/cron.d/dino-mail-cert <<'CRON'
# DinoMail certificate renewal (04:17 server time); restarts services only when the cert changed.
17 4 * * * root /usr/local/bin/dino-mail-cert-renew.sh >> /var/log/dino-mail-cert-renew.log 2>&1
CRON
  fi
  chmod 644 /etc/cron.d/dino-mail-backup /etc/cron.d/dino-mail-cert 2>/dev/null || true

  /usr/local/bin/dino-mail-backup.sh >> /var/log/dino-mail-backup.log 2>&1 || warn "initial backup failed; check /var/log/dino-mail-backup.log"

  # ---- Summary ----
  local published_ip
  published_ip=$(curl -fsS -m 5 https://api.ipify.org 2>/dev/null || true)
  cat <<EOF

DinoMail is installed and running.

  URL:            $APP_URL
  First visit:    $APP_URL  → create the owner account (email: $ADMIN_EMAIL)
  Code:           $DIR  (docker compose logs -f app; docker compose ps)

DNS to publish (Admin → Domains shows the exact records):
  A    @ / $APP_DOMAIN  → ${published_ip:-<this server's public IP>}
  MX   your mail domain → $APP_DOMAIN  (priority 10)
  SPF, DKIM, DMARC: create in Admin → Domains (Cloudflare token optional).

Mail clients (Apple Mail / iPhone / Thunderbird):
  IMAP 993 TLS, submission 465 TLS (also 143/587 STARTTLS), user mailbox +
  an app password from Settings → App passwords.
  $([ "$use_tls" = "1" ] && echo "TLS certificate: /etc/letsencrypt/live/$APP_DOMAIN (renewed by /etc/cron.d/dino-mail-cert)" || echo "WARNING: mail TLS is NOT configured (certbot skipped/failed); do not use native mail clients until it is.")

Backups:
  /var/backups/dino-mail (encrypted daily 03:17), key /etc/dino-mail/backup.key
  Escrow the key offline and copy the archives offsite — without the key they
  cannot be decrypted. Restore steps: deploy/controlpanel/README.md → Backups.

Optional: configure Resend/Cloudflare in Admin → Sending / Domains. See
$DOCS and SECURITY.md.
EOF
}

# ===========================================================================
# Cloudflare Workers target
# ===========================================================================
install_worker() {
  cd "$DIR/app"
  log "Installing JavaScript dependencies…"
  pnpm install --frozen-lockfile

  # Worker secrets are persisted locally (0600, gitignored) so re-runs keep the
  # same session signing key.
  local secrets_file="$DIR/.env.worker"
  if [ ! -f "$secrets_file" ]; then
    {
      echo "# DinoMail Worker secrets (generated by install.sh; 0600)"
      echo "SESSION_SECRET=$(openssl rand -hex 32)"
      echo "INGEST_SECRET=$(openssl rand -hex 32)"
    } > "$secrets_file"
    chmod 600 "$secrets_file"
  fi
  local session_secret ingest_secret resend
  session_secret=$(env_get "$secrets_file" SESSION_SECRET)
  ingest_secret=$(env_get "$secrets_file" INGEST_SECRET)
  [ -n "$session_secret" ] || { session_secret=$(openssl rand -hex 32); env_set "$secrets_file" SESSION_SECRET "$session_secret"; }
  [ -n "$ingest_secret" ] || { ingest_secret=$(openssl rand -hex 32); env_set "$secrets_file" INGEST_SECRET "$ingest_secret"; }
  resend="${RESEND_KEY:-$(env_get "$secrets_file" RESEND_API_KEY)}"
  [ -n "$resend" ] && env_set "$secrets_file" RESEND_API_KEY "$resend"
  [ -z "$MAIL_FROM" ] && [ -n "$ADMIN_EMAIL" ] && MAIL_FROM="$ADMIN_EMAIL"

  # Auth: wrangler login or API token.
  if [ -n "$CF_TOKEN" ]; then
    export CLOUDFLARE_API_TOKEN="$CF_TOKEN"
    [ -n "$CF_ACCOUNT" ] && export CLOUDFLARE_ACCOUNT_ID="$CF_ACCOUNT"
    if [ -z "$CF_ACCOUNT" ]; then
      die "CLOUDFLARE_API_TOKEN is set but CLOUDFLARE_ACCOUNT_ID is not; set both (dashboard → Workers → account id)."
    fi
  fi
  if [ -z "$CF_TOKEN" ]; then
    if ! pnpm exec wrangler whoami >/dev/null 2>&1; then
      die "wrangler is not authenticated. Run: (cd \"$DIR/app\" && pnpm exec wrangler login), or export CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID, then re-run."
    fi
  else
    log "Using CLOUDFLARE_API_TOKEN for account $CF_ACCOUNT"
  fi

  # Public origin / From defaults written into wrangler.jsonc vars. When APP_URL
  # is left at the localhost default the Worker derives the real origin from
  # each request (workers.dev or custom domain).
  if [ -n "$URL" ]; then cf_set_var "$DIR/app/wrangler.jsonc" APP_URL "$URL"; fi
  if [ -n "$MAIL_FROM" ]; then cf_set_var "$DIR/app/wrangler.jsonc" MAIL_FROM "$MAIL_FROM"; fi
  if [ -n "$resend" ]; then cf_set_var "$DIR/app/wrangler.jsonc" SEND_PROVIDER resend; else cf_set_var "$DIR/app/wrangler.jsonc" SEND_PROVIDER local; fi

  log "Uploading Worker secrets (SESSION_SECRET, INGEST_SECRET$([ -n "$resend" ] && echo ', RESEND_API_KEY'))…"
  printf '%s' "$session_secret" | pnpm exec wrangler secret put SESSION_SECRET >/dev/null
  printf '%s' "$ingest_secret" | pnpm exec wrangler secret put INGEST_SECRET >/dev/null
  if [ -n "$resend" ]; then printf '%s' "$resend" | pnpm exec wrangler secret put RESEND_API_KEY >/dev/null; fi

  log "Building and deploying the Worker (wrangler deploy)…"
  local deploy_log="$TMP/worker-deploy.log"
  if ! pnpm exec wrangler deploy 2>&1 | tee "$deploy_log"; then
    die "wrangler deploy failed (see output above). Common causes: token lacks Workers Scripts:Edit, or the Worker name is taken."
  fi
  local worker_url
  worker_url=$(grep -oE 'https://[A-Za-z0-9._-]+\.workers\.dev' "$deploy_log" | head -1 || true)
  [ -n "$worker_url" ] || worker_url="$APP_URL"

  cat <<EOF

DinoMail is deployed on Cloudflare Workers.

  URL:            ${worker_url:-see wrangler output above}
  First visit:    ${worker_url:-<worker-url>} → create the owner account.
  Secrets:        ${secrets_file} (SESSION_SECRET, INGEST_SECRET$([ -n "$resend" ] && echo ', RESEND_API_KEY')); re-run
                  'printf %s <secret> | pnpm exec wrangler secret put NAME' in $DIR/app to rotate.
  Redeploy:       cd $DIR && pnpm ship worker  (or: cd $DIR/app && pnpm exec wrangler deploy)

Next steps in the Cloudflare dashboard:
  1. Email → Email Routing: enable for your mail domain and route to this Worker
     (action: Send to a Worker → dino-mail). No MX/SMTP server needed.
  2. Outbound mail: set RESEND_API_KEY and a verified MAIL_FROM (Resend); APP_URL
     is derived from the request unless you set it in app/wrangler.jsonc.
  3. Custom domain (optional): Workers & Pages → dino-mail → Settings → Domains
     & Routes → add custom domain; set APP_URL in wrangler.jsonc + redeploy.
  4. Security: TOTP 2FA is in Settings → Two-factor; backup/export is owner-only;
     see SECURITY.md. Workers have no IMAP/SMTP listeners (VPS target needed for
     Apple Mail/iPhone native Mail).
EOF
}

# Set a scalar string var inside wrangler.jsonc (keeps JSONC comments intact).
cf_set_var() {
  python3 - "$1" "$2" "$3" <<'PY'
import json, re, sys
path, key, value = sys.argv[1], sys.argv[2], sys.argv[3]
text = open(path).read()
pat = re.compile(r'^(\s*)"' + re.escape(key) + r'"\s*:\s*"[^"]*"', re.M)
if pat.search(text):
    text = pat.sub(lambda m: f'{m.group(1)}"{key}": {json.dumps(value)}', text, count=1)
else:
    raise SystemExit(f'{key} not found in {path}')
open(path, 'w').write(text)
PY
}

if [ "$TARGET" = "vps" ]; then install_vps; else install_worker; fi
