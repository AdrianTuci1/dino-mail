#!/usr/bin/env bash
# Enforce least-privilege on the morrow Swarm services.
#
# `docker stack deploy` ignores compose `security_opt` for Swarm services (it is
# not mapped to TaskTemplate.ContainerSpec.Privileges.NoNewPrivileges), so run
# this after every deploy (and after changing the stack file). It patches the
# service spec through the Docker API: drop ALL capabilities, keep only
# CAP_NET_BIND_SERVICE (ports 25/80/143/443/465/587/993), and set
# NoNewPrivileges=true. The tasks roll and come back within ~30 s.
set -euo pipefail
SOCK=${DOCKER_SOCK:-/var/run/docker.sock}
for svc in morrow_app morrow_caddy; do
  spec=$(mktemp)
  ver=$(docker service inspect "$svc" --format '{{.Version.Index}}')
  docker service inspect "$svc" --format '{{json .Spec}}' > "$spec"
  python3 - "$spec" <<'PY'
import json, sys
path = sys.argv[1]
spec = json.load(open(path))
cs = spec['TaskTemplate']['ContainerSpec']
cs['CapabilityDrop'] = ['ALL']
cs['CapabilityAdd'] = ['CAP_NET_BIND_SERVICE']
pr = cs.get('Privileges') or {}
pr['NoNewPrivileges'] = True
cs['Privileges'] = pr
json.dump(spec, open(path, 'w'))
PY
  curl -sS --unix-socket "$SOCK" -X POST \
    "http://localhost/services/$svc/update?version=$ver" \
    -H 'Content-Type: application/json' --data-binary @"$spec" >/dev/null
  rm -f "$spec"
  echo "patched $svc"
done
for i in $(seq 1 30); do
  ok=1
  for svc in morrow_app morrow_caddy; do
    c=$(docker ps -q -f "name=$svc" | head -1)
    if [ -z "$c" ] || ! docker exec "$c" grep -q 'NoNewPrivs:[[:space:]]*1' /proc/1/status 2>/dev/null; then ok=0; fi
  done
  [ "$ok" = 1 ] && { echo "both services running with NoNewPrivs=1"; exit 0; }
  sleep 3
done
echo "WARNING: services did not converge to NoNewPrivs=1 in time" >&2
exit 1
