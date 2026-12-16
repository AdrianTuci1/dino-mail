#!/usr/bin/env bash
# DinoMail encrypted backup (Docker Swarm app container + /etc/morrow/backup.key).
#
# - Consistent SQLite snapshot: VACUUM INTO inside the running app container,
#   then PRAGMA integrity_check on the copy (safe while mail is being served).
# - Attachments live inside mail.db in the default `sqlite` attachments store;
#   if ATTACHMENTS_STORE=fs is ever enabled, add /app/data/attachments below.
# - Packs mail.db + manifest.json, encrypts with AES-256-CBC/PBKDF2 via openssl
#   using /etc/morrow/backup.key (0600, outside git and the backup archive), and
#   rotates the newest KEEP archives. Archives are 0600 in a 0700 directory.
#
# Install: /usr/local/bin/morrow-backup.sh + cron.d/morrow-backup (03:17 daily).
# Restore: see deploy/controlpanel/README.md "Backups".
set -euo pipefail
umask 077
# Serialize daily cron and on-demand trigger backups.
exec 9>/var/lock/morrow-backup.lock
flock -w 120 9 || { echo "ERROR: another backup is running" >&2; exit 1; }

BACKUP_DIR=${BACKUP_DIR:-/var/backups/morrow}
KEY_FILE=${BACKUP_KEY_FILE:-/etc/morrow/backup.key}
KEEP=${BACKUP_KEEP:-14}
CONTAINER=$(docker ps -q -f name=morrow_app | head -1)
if [ -z "$CONTAINER" ]; then
  echo "ERROR: morrow_app container is not running" >&2
  exit 1
fi
if [ ! -s "$KEY_FILE" ]; then
  echo "ERROR: backup key $KEY_FILE is missing; create it with: openssl rand -base64 48 > $KEY_FILE && chmod 600 $KEY_FILE" >&2
  exit 1
fi

mkdir -p "$BACKUP_DIR"
chmod 700 "$BACKUP_DIR"
STAMP=$(date -u +%Y%m%dT%H%M%SZ)
OUT="$BACKUP_DIR/morrow-backup-$STAMP.tar.gz.enc"
WORK=$(mktemp -d "$BACKUP_DIR/.work.XXXXXX")
trap 'rm -rf "$WORK"' EXIT

# 1. Consistent snapshot + integrity verification inside the app container.
docker exec -i "$CONTAINER" node <<'NODE' >/dev/null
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
const value = row ? Object.values(row)[0] : null;
if (value !== 'ok') {
  console.error('integrity_check failed:', row);
  process.exit(1);
}
NODE
docker cp "$CONTAINER":/app/data/.backup-snapshot.db "$WORK/mail.db" >/dev/null
docker exec "$CONTAINER" rm -f /app/data/.backup-snapshot.db >/dev/null

# 2. Manifest (no secrets; checksums + size + deployed revision).
DB_SHA=$(sha256sum "$WORK/mail.db" | awk '{print $1}')
DB_BYTES=$(stat -c%s "$WORK/mail.db")
REV=$(git -C /opt/morrow-src rev-parse --short HEAD 2>/dev/null || echo unknown)
IMG=$(docker inspect -f '{{.Image}}' "$CONTAINER" 2>/dev/null | cut -c1-19 || echo unknown)
cat > "$WORK/manifest.json" <<EOF
{
  "product": "DinoMail",
  "createdAt": "$(date -u +%FT%TZ)",
  "host": "$(hostname)",
  "appRevision": "$REV",
  "appImage": "$IMG",
  "format": "morrow-backup tar.gz (mail.db + manifest.json), encrypted AES-256-CBC/PBKDF2",
  "mailDbSha256": "$DB_SHA",
  "mailDbBytes": $DB_BYTES,
  "attachmentsStore": "sqlite (inside mail.db)"
}
EOF

# 3. Pack + encrypt (openssl reads the key from a file, never argv).
tar -C "$WORK" -czf - mail.db manifest.json \
  | openssl enc -aes-256-cbc -pbkdf2 -iter 200000 -salt -pass "file:$KEY_FILE" -out "$OUT"
chmod 600 "$OUT"

# 4. Rotation.
ls -1t "$BACKUP_DIR"/morrow-backup-*.tar.gz.enc 2>/dev/null \
  | tail -n +$((KEEP + 1)) | xargs -r rm -f

echo "$(date -u +%FT%TZ) backup ok $OUT size=$(stat -c%s "$OUT") dbBytes=$DB_BYTES rev=$REV"
