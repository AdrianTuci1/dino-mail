#!/usr/bin/env bash
# Encrypted daily backup for a VPS install created by scripts/install.sh.
# Reads /etc/dino-mail/install.conf; snapshots SQLite inside the running app
# container with VACUUM INTO + integrity_check, encrypts with openssl using
# /etc/dino-mail/backup.key, keeps the newest KEEP archives in
# /var/backups/dino-mail. Restore: see deploy/vps/README (or deploy/controlpanel/README.md).
set -euo pipefail
umask 077
exec 9>/var/lock/dino-mail-backup.lock
flock -w 120 9 || { echo "ERROR: another backup is running" >&2; exit 1; }
. /etc/dino-mail/install.conf
BACKUP_DIR=${BACKUP_DIR:-/var/backups/dino-mail}
KEY_FILE=${BACKUP_KEY_FILE:-/etc/dino-mail/backup.key}
KEEP=${BACKUP_KEEP:-14}
cd "$DINO_MAIL_DIR"
COMPOSE=(docker compose -f docker-compose.yml)
if [ "${USE_TLS:-0}" = "1" ] && [ -f docker-compose.tls.yml ]; then COMPOSE+=(-f docker-compose.tls.yml); fi
C=$("${COMPOSE[@]}" ps -q app | head -1)
if [ -z "$C" ]; then echo "ERROR: app container is not running in $DINO_MAIL_DIR" >&2; exit 1; fi
if [ ! -s "$KEY_FILE" ]; then echo "ERROR: backup key $KEY_FILE missing (openssl rand -base64 48 > $KEY_FILE; chmod 600)" >&2; exit 1; fi
mkdir -p "$BACKUP_DIR"; chmod 700 "$BACKUP_DIR"
STAMP=$(date -u +%Y%m%dT%H%M%SZ); OUT="$BACKUP_DIR/dino-mail-backup-$STAMP.tar.gz.enc"
WORK=$(mktemp -d "$BACKUP_DIR/.work.XXXXXX"); trap 'rm -rf "$WORK"' EXIT
"${COMPOSE[@]}" exec -T app node <<'NODE' >/dev/null
const {DatabaseSync} = require('node:sqlite');
const fs = require('node:fs');
const dst = '/app/data/.backup-snapshot.db';
fs.rmSync(dst, {force: true});
const db = new DatabaseSync('/app/data/mail.db');
db.exec(`VACUUM INTO '${dst}'`);
db.close();
const check = new DatabaseSync(dst, {readOnly: true});
const row = check.prepare('PRAGMA integrity_check').get();
check.close();
if (!row || Object.values(row)[0] !== 'ok') { console.error('integrity_check failed:', row); process.exit(1); }
NODE
"${COMPOSE[@]}" cp "$C":/app/data/.backup-snapshot.db "$WORK/mail.db" >/dev/null
"${COMPOSE[@]}" exec -T app rm -f /app/data/.backup-snapshot.db >/dev/null
DB_SHA=$(sha256sum "$WORK/mail.db" | awk '{print $1}'); DB_BYTES=$(stat -c%s "$WORK/mail.db")
cat > "$WORK/manifest.json" <<EOF
{
  "product": "DinoMail",
  "createdAt": "$(date -u +%FT%TZ)",
  "host": "$(hostname)",
  "appDomain": "$APP_DOMAIN",
  "format": "dino-mail-backup tar.gz (mail.db + manifest.json), encrypted AES-256-CBC/PBKDF2",
  "mailDbSha256": "$DB_SHA",
  "mailDbBytes": $DB_BYTES,
  "attachmentsStore": "sqlite (inside mail.db)"
}
EOF
tar -C "$WORK" -czf - mail.db manifest.json | openssl enc -aes-256-cbc -pbkdf2 -iter 200000 -salt -pass "file:$KEY_FILE" -out "$OUT"
chmod 600 "$OUT"
ls -1t "$BACKUP_DIR"/dino-mail-backup-*.tar.gz.enc 2>/dev/null | tail -n +$((KEEP + 1)) | xargs -r rm -f
echo "$(date -u +%FT%TZ) backup ok $OUT size=$(stat -c%s "$OUT") dbBytes=$DB_BYTES"
