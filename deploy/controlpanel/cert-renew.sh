#!/bin/sh
# Renew the mail.staticlabs.ro certificate (DNS-01) and restart the services
# that read the PEM files ONLY when the certificate actually changed.
#
# The previous version unconditionally ran `docker service update --force` on
# app+caddy after `certbot renew`, so even when the cert was not due it caused a
# brief daily restart/502 window at 04:17. Compare the fullchain hash instead.
set -e
CERT=/etc/morrow/letsencrypt/live/mail.staticlabs.ro/fullchain.pem
BEFORE=$(sha256sum "$CERT" | awk '{print $1}')
docker run --rm \
  -v /etc/morrow/letsencrypt:/etc/letsencrypt \
  -v /etc/morrow/cloudflare.ini:/cloudflare.ini:ro \
  certbot/dns-cloudflare renew --quiet
AFTER=$(sha256sum "$CERT" | awk '{print $1}')
if [ "$BEFORE" != "$AFTER" ]; then
  echo "$(date -u +%FT%TZ) certificate renewed (${BEFORE:0:12} -> ${AFTER:0:12}); restarting morrow_app + morrow_caddy"
  docker service update --force morrow_app >/dev/null
  docker service update --force morrow_caddy >/dev/null
else
  echo "$(date -u +%FT%TZ) certificate not due; services not restarted"
fi
