#!/usr/bin/env bash
# Renew the certbot certificate for a VPS install and restart app/Caddy only when
# it actually changed. Certbot runs in standalone mode (HTTP-01), so Caddy is
# stopped briefly and restored via trap. Reads /etc/dino-mail/install.conf.
set -euo pipefail
. /etc/dino-mail/install.conf
[ "${USE_TLS:-0}" = "1" ] || exit 0
cd "$DINO_MAIL_DIR"
COMPOSE=(docker compose -f docker-compose.yml -f docker-compose.tls.yml)
CERT="/etc/letsencrypt/live/$APP_DOMAIN/fullchain.pem"
BEFORE=$(sha256sum "$CERT" | awk '{print $1}')
restore_caddy() { "${COMPOSE[@]}" start caddy >/dev/null 2>&1 || true; }
trap restore_caddy EXIT
"${COMPOSE[@]}" stop caddy >/dev/null
docker run --rm -p 80:80 -v /etc/letsencrypt:/etc/letsencrypt -v /var/lib/letsencrypt:/var/lib/letsencrypt certbot/certbot renew --quiet
restore_caddy; trap - EXIT
AFTER=$(sha256sum "$CERT" | awk '{print $1}')
if [ "$BEFORE" != "$AFTER" ]; then
  echo "$(date -u +%FT%TZ) certificate renewed; restarting app"
  "${COMPOSE[@]}" restart app >/dev/null
else
  echo "$(date -u +%FT%TZ) certificate not due; services not restarted"
fi
