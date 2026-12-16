#!/usr/bin/env bash
# DinoMail on-host health check + Resend alert (cron every 10 minutes).
#
# Covers what the app cannot report about itself:
#   - HTTPS /api/health, app+caddy service replicas, IMAP 993 + submission 465 TLS
#   - backup freshness (daily cron), certificate expiry (<14 days), disk (>90%)
#   - UFW + fail2ban active
# Sends a Resend email to ALERT_TO on a new/ongoing failure (deduped, re-alert
# every 6 h), plus a recovery email when it clears. If the host itself is down
# no email can be sent, so pair this with an external uptime check.
# Optional: HEALTHCHECK_PING_URL (e.g. healthchecks.io) is pinged on success.
set -uo pipefail

URL=${HEALTH_URL:-https://mail.staticlabs.ro/api/health}
ALERT_TO=${ALERT_TO:-hello@staticlabs.ro}
ALERT_FROM=${ALERT_FROM:-hello@staticlabs.ro}
BACKUP_DIR=${BACKUP_DIR:-/var/backups/morrow}
MAX_BACKUP_AGE_H=${MAX_BACKUP_AGE_H:-26}
MIN_CERT_DAYS=${MIN_CERT_DAYS:-14}
MAX_DISK_PCT=${MAX_DISK_PCT:-90}
STATE_DIR=${STATE_DIR:-/var/lib/morrow-healthcheck}
ALLOW_INSECURE=${HEALTHCHECK_INSECURE:-0}
LOG=${HEALTHCHECK_LOG:-/var/log/morrow-healthcheck.log}
HOST=$(hostname)
NOW=$(date -u +%s)

mkdir -p "$STATE_DIR"
chmod 700 "$STATE_DIR"
failures=()
ok=()

# 1) HTTP health + service replicas
health=$(curl -fsS -m 10 "$URL" 2>/dev/null || true)
if printf '%s' "$health" | grep -q '"ok":true'; then ok+=("health: ok"); else failures+=("HTTP health failed: $URL -> ${health:-<no response>}"); fi
for svc in morrow_app morrow_caddy; do
  rep=$(docker service ls --filter "name=$svc" --format '{{.Replicas}}' 2>/dev/null | head -1)
  if [ "$rep" = "1/1" ]; then ok+=("$svc: 1/1"); else failures+=("service $svc replicas: ${rep:-not found}"); fi
done

# 2) mail TLS listeners (993 implicit TLS, 465 implicit TLS, 143 STARTTLS)
if echo | openssl s_client -connect mail.staticlabs.ro:993 -servername mail.staticlabs.ro 2>/dev/null | grep -q "Verify return code: 0 (ok)"; then ok+=("imap 993: TLS ok"); else failures+=("IMAP 993 TLS check failed"); fi
if echo | openssl s_client -connect mail.staticlabs.ro:465 -servername mail.staticlabs.ro 2>/dev/null | grep -q "Verify return code: 0 (ok)"; then ok+=("submission 465: TLS ok"); else failures+=("submission 465 TLS check failed"); fi

# 3) backup freshness
latest=$(ls -1t "$BACKUP_DIR"/morrow-backup-*.tar.gz.enc 2>/dev/null | head -1 || true)
if [ -z "$latest" ]; then
  failures+=("no backup archive in $BACKUP_DIR")
else
  age_h=$(( (NOW - $(stat -c %Y "$latest")) / 3600 ))
  if [ "$age_h" -le "$MAX_BACKUP_AGE_H" ]; then ok+=("backup age: ${age_h}h"); else failures+=("latest backup is ${age_h}h old (max ${MAX_BACKUP_AGE_H}h): $latest"); fi
fi

# 4) certificate expiry
end=$(echo | openssl s_client -connect mail.staticlabs.ro:443 -servername mail.staticlabs.ro 2>/dev/null | openssl x509 -noout -enddate 2>/dev/null | cut -d= -f2-)
if [ -n "$end" ]; then
  end_s=$(date -d "$end" +%s 2>/dev/null || echo 0)
  days=$(( (end_s - NOW) / 86400 ))
  if [ "$days" -ge "$MIN_CERT_DAYS" ]; then ok+=("cert: ${days}d"); else failures+=("TLS certificate expires in ${days}d (<${MIN_CERT_DAYS}d): $end"); fi
else
  failures+=("could not read TLS certificate expiry on :443")
fi

# 5) disk
pct=$(df -P / | awk 'NR==2{gsub(/%/,"",$5); print $5}')
if [ -n "$pct" ] && [ "$pct" -le "$MAX_DISK_PCT" ]; then ok+=("disk: ${pct}%"); else failures+=("disk usage ${pct:-?}% > ${MAX_DISK_PCT}%"); fi

# 6) firewall / brute-force protection
if ufw status 2>/dev/null | grep -q "Status: active"; then ok+=("ufw: active"); else failures+=("UFW is not active"); fi
if fail2ban-client ping 2>/dev/null | grep -q "pong"; then ok+=("fail2ban: active"); else failures+=("fail2ban is not running"); fi

if [ "$ALLOW_INSECURE" = "1" ]; then failures+=("simulated test failure (HEALTHCHECK_INSECURE=1)"); fi
if [ "${HEALTHCHECK_TEST:-0}" = "1" ]; then failures+=("test alert (HEALTHCHECK_TEST=1)"); fi

# Resend alert helper -------------------------------------------------------
resend_key() {
  local c
  c=$(docker ps -q -f name=morrow_app 2>/dev/null | head -1)
  [ -n "$c" ] && docker exec "$c" sh -lc 'cat /run/secrets/morrow_resend_api_key 2>/dev/null' 2>/dev/null | tr -d '\r\n'
}
send_mail() { # subject, body
  local subject=$1 body=$2 key payload response
  key=$(resend_key)
  if [ -z "$key" ]; then echo "$(date -u +%FT%TZ) alert not sent (no Resend key): $subject"; return 1; fi
  payload=$(mktemp)
  python3 - "$ALERT_FROM" "$ALERT_TO" "$subject" "$body" > "$payload" <<'PY'
import json, sys
print(json.dumps({"from": f"DinoMail Alerts <{sys.argv[1]}>", "to": [sys.argv[2]], "subject": sys.argv[3], "text": sys.argv[4]}))
PY
  response=$(curl -sS -m 20 -X POST "https://api.resend.com/emails" -H "Authorization: Bearer $key" -H 'Content-Type: application/json' --data-binary @"$payload" 2>&1 || true)
  rm -f "$payload"
  if printf '%s' "$response" | grep -q '"id"'; then echo "$(date -u +%FT%TZ) alert sent: $subject"; return 0; fi
  echo "$(date -u +%FT%TZ) alert FAILED to send: $subject -> ${response:0:200}"; return 1
}

STATE_FILE="$STATE_DIR/state"
prev_sig=""; prev_at=0
if [ -f "$STATE_FILE" ]; then prev_sig=$(sed -n '1p' "$STATE_FILE" 2>/dev/null || true); prev_at=$(sed -n '2p' "$STATE_FILE" 2>/dev/null || true); fi
case "$prev_at" in ''|*[!0-9]*) prev_at=0 ;; esac

if [ "${#failures[@]}" -eq 0 ]; then
  echo "$(date -u +%FT%TZ) OK ${ok[*]}"
  if [ "$ALLOW_INSECURE" != "1" ] && [ "${HEALTHCHECK_TEST:-0}" != "1" ] && [ -n "${HEALTHCHECK_PING_URL:-}" ]; then curl -fsS -m 5 "$HEALTHCHECK_PING_URL" >/dev/null 2>&1 || true; fi
  if [ -n "$prev_sig" ]; then
    send_mail "[DinoMail] RECOVERED — $HOST" "DinoMail health check is healthy again.

$(printf '%s\n' "${ok[@]}")" || true
    rm -f "$STATE_FILE"
  fi
  exit 0
fi

body="DinoMail health check FAILED on $HOST at $(date -u +%FT%TZ)

Failures:
$(printf ' - %s\n' "${failures[@]}")

Checks OK:
$(printf ' - %s\n' "${ok[@]}")

Inspect: ssh controlpanel 'docker service ps morrow_app; tail -50 /var/log/morrow-backup.log; docker service logs --tail 80 morrow_app'"
subject="[DinoMail] ALERT on $HOST: ${failures[0]}"
sig=$(printf '%s\n' "${failures[@]}" | sha256sum | awk '{print $1}')
echo "$(date -u +%FT%TZ) FAIL ${failures[*]}"
# Re-alert on a new failure signature, or every 6h while it persists.
if [ -n "${HEALTHCHECK_TEST:-}" ] && [ "$HEALTHCHECK_TEST" = "1" ]; then subject="[DinoMail] TEST alert — monitoring works"; send_mail "$subject" "$body"; exit 0; fi
if [ "$sig" != "$prev_sig" ] || [ $((NOW - prev_at)) -ge 21600 ]; then
  if send_mail "$subject" "$body"; then printf '%s\n%s\n' "$sig" "$NOW" > "$STATE_FILE"; fi
fi
exit 1
