#!/bin/sh
# Smoke test of the base image: start it with the smoke adapter and synthetic secrets, and wait until the cell is healthy (the
# gateway took a heartbeat through the real signal-cli and the proxy). Then start a second cell in the same container, with
# its own folder and ports, and check it too. Last, send SIGTERM to a cell during its start and check that its signal-cli is
# stopped before the process ends. Usage: runtime/smoke/run.sh <image>
set -eu
IMAGE="$1"
HERE="$(cd "$(dirname "$0")" && pwd)"
NAME="signal-gateway-smoke-$$"
WORK="$(mktemp -d)"
trap 'docker rm -f "$NAME" >/dev/null 2>&1 || true; rm -rf "$WORK"' EXIT
mkdir -p "$WORK/secrets"
printf 'synthetic-credential' > "$WORK/secrets/credential"
head -c 48 /dev/urandom | base64 | tr -d '\n' > "$WORK/secrets/sender-ref-key"
chmod 0644 "$WORK/secrets/"*
docker run -d --name "$NAME" \
  -v "$HERE/adapter.js:/app/adapter/index.js:ro" \
  -v "$WORK/secrets:/run/secrets:ro" \
  -e BACKEND_URL=https://backend.invalid \
  -e GATEWAY_CREDENTIAL_FILE=/run/secrets/credential \
  -e SENDER_REF_KEY_FILE=/run/secrets/sender-ref-key \
  "$IMAGE" >/dev/null

healthy() { docker exec "$NAME" env "$@" bun /app/runtime/healthcheck.js; }
wait_healthy() {
  i=0
  until healthy "$@"; do
    i=$((i + 1))
    if [ "$i" -gt 60 ]; then docker logs "$NAME" 2>&1 | tail -40; echo "smoke: cell not healthy ($*)" >&2; exit 1; fi
    sleep 2
  done
}
wait_healthy CELL_ID=default
echo "smoke: default cell healthy"

# The volume layout: keys and account data in the cell folder, owned by the bun user, mode 0700.
docker exec "$NAME" sh -c 'test -d /data/cells/default/signal-cli/data && stat -c "%U %a" /data/cells/default' | grep -qx 'bun 700'
echo "smoke: cell folder owned by bun, mode 0700"

# A second cell in the same container: its own CELL_ID, folder and ports.
docker exec -d -u 0 \
  -e CELL_ID=second -e CELL_DATA_DIR=/data/cells/second -e CELL_BRIDGE_PORT=9081 -e CELL_PROXY_PORT=9080 \
  "$NAME" /app/runtime/start.sh
wait_healthy CELL_ID=second
docker exec "$NAME" test -d /data/cells/second/signal-cli/data
echo "smoke: second cell healthy in the same container"

# The proxy refuses a call without the token; signal-cli is not reachable from outside loopback.
code="$(docker exec "$NAME" bun -e 'const r = await fetch("http://127.0.0.1:8080/api/v1/rpc", { method: "POST", body: "{}" }); console.log(r.status)')"
test "$code" = "401"
echo "smoke: proxy refuses a call without the bridge token"

# A SIGTERM during the start must stop signal-cli before the process exits (Bun.spawn children outlive the parent). The smoke
# adapter answers the link check with "unreachable" for this cell, so the cell stays in its start until the SIGTERM.
# pids_of <pattern>: the PIDs whose command line matches. The [x] trick keeps this shell and grep out of the match.
pids_of() { docker exec "$NAME" sh -c 'for p in /proc/[0-9]*; do tr "\0" " " < "$p/cmdline" 2>/dev/null | grep -q -- "$1" && echo "${p#/proc/}"; done; true' _ "$1"; }
# alive <pid>: the process exists and is not a zombie.
alive() { docker exec "$NAME" sh -c 'test -r "/proc/$1/status" && ! grep -q "^State:.*Z" "/proc/$1/status"' _ "$1"; }
CLI="[-]-config /data/cells/third/signal-cli"
docker exec -d -u 0 \
  -e CELL_ID=third -e CELL_DATA_DIR=/data/cells/third -e CELL_BRIDGE_PORT=9091 -e CELL_PROXY_PORT=9090 -e SMOKE_LINK_UNREACHABLE=true \
  "$NAME" /app/runtime/start.sh
i=0
until [ -n "$(pids_of "$CLI")" ] && docker exec "$NAME" bun -e 'const r = await fetch("http://127.0.0.1:9091/api/v1/check"); process.exit(r.ok ? 0 : 1)' >/dev/null 2>&1; do
  i=$((i + 1))
  if [ "$i" -gt 60 ]; then echo "smoke: third cell's signal-cli did not start" >&2; exit 1; fi
  sleep 2
done
CLI_PID="$(pids_of "$CLI" | head -n1)"
CELL_PID="$(docker exec "$NAME" sh -c 'sed -n "s/^PPid:[[:space:]]*//p" "/proc/$1/status"' _ "$CLI_PID")"
test -n "$CELL_PID"
# The cell is in its link-check retry now (the third cell never becomes healthy).
if healthy CELL_ID=third 2>/dev/null; then echo "smoke: third cell finished its start; the check needs a cell in its start" >&2; exit 1; fi
docker exec -u 0 "$NAME" sh -c 'kill -TERM "$1"' _ "$CELL_PID"
i=0
while alive "$CELL_PID"; do
  i=$((i + 1))
  if [ "$i" -gt 30 ]; then echo "smoke: the cell process did not end after SIGTERM" >&2; exit 1; fi
  sleep 1
done
if [ -n "$(pids_of "$CLI")" ] || alive "$CLI_PID"; then echo "smoke: signal-cli of the third cell is still running after SIGTERM" >&2; exit 1; fi
pids_of "[-]-config /data/cells/second/signal-cli" | grep -q .
echo "smoke: SIGTERM during the start stops signal-cli; the second cell still runs"
