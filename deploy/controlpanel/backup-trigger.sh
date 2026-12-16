#!/usr/bin/env bash
# On-demand backup trigger for the production host.
# The app's owner-only POST /api/admin/backup/run writes $CONTROL_DIR/request.json
# (see append-only protocol in deploy/controlpanel/README.md). This script runs
# from cron every minute: if a request is waiting it records "running", calls
# morrow-backup.sh, and writes the result to status.json.
set -euo pipefail
umask 077
CONTROL_DIR=${BACKUP_CONTROL_DIR:-/var/lib/morrow-backup-control}
BACKUP_DIR=${BACKUP_DIR:-/var/backups/morrow}
BACKUP_SCRIPT=${BACKUP_SCRIPT:-/usr/local/bin/morrow-backup.sh}
REQ="$CONTROL_DIR/request.json"
STATUS="$CONTROL_DIR/status.json"
[ -f "$REQ" ] || exit 0
exec 9>/var/lock/morrow-backup-trigger.lock
flock -n 9 || exit 0

write_status() { # state id started finished file error
  python3 - "$STATUS" "$1" "$2" "$3" "$4" "$5" "$6" <<'PY'
import json, os, sys, time
path, state, rid, started, finished, file, error = sys.argv[1:8]
data = {
    "id": rid, "state": state, "startedAt": started or None,
    "finishedAt": finished or None, "file": file or None, "error": error or None,
}
tmp = path + ".tmp"
with open(tmp, "w") as fh:
    json.dump(data, fh)
    fh.write("\n")
os.chmod(tmp, 0o600)
os.replace(tmp, path)
PY
}

read -r REQ_ID REQ_AT <<<"$(python3 - "$REQ" <<'PY'
import json, sys, re
try:
    d = json.load(open(sys.argv[1]))
except Exception:
    print(" invalid -"); raise SystemExit(0)
rid = str(d.get("id") or "")
if not re.fullmatch(r"[A-Za-z0-9._-]{8,80}", rid):
    rid = "invalid"
print(rid, str(d.get("requestedAt") or "-"))
PY
)"
STARTED=$(date -u +%FT%TZ)
# Always consume the request, even if it is malformed, so it cannot loop.
rm -f "$REQ"
if [ "$REQ_ID" = "invalid" ]; then
  echo "$(date -u +%FT%TZ) trigger ignored malformed request"
  write_status error "invalid" "$STARTED" "$(date -u +%FT%TZ)" "" "malformed request"
  exit 0
fi
write_status running "$REQ_ID" "$STARTED" "" "" ""
echo "$(date -u +%FT%TZ) on-demand backup requested (id=$REQ_ID at=$REQ_AT)"
set +e
OUT=$("$BACKUP_SCRIPT" 2>&1)
RC=$?
set -e
FINISHED=$(date -u +%FT%TZ)
if [ "$RC" -eq 0 ]; then
  FILE=$(printf '%s\n' "$OUT" | grep -oE "$BACKUP_DIR/[^ ]+\.tar\.gz\.enc" | tail -1 || true)
  write_status done "$REQ_ID" "$STARTED" "$FINISHED" "$FILE" ""
  echo "$(date -u +%FT%TZ) on-demand backup done: ${FILE:-ok}"
  exit 0
fi
ERR=$(printf '%s\n' "$OUT" | tail -3 | tr '\n' ' ' | cut -c1-400)
write_status error "$REQ_ID" "$STARTED" "$FINISHED" "" "$ERR"
echo "$(date -u +%FT%TZ) on-demand backup FAILED (rc=$RC): $ERR"
exit 1
