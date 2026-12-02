#!/bin/sh
# Starts ONE cell. A volume is often mounted owned by root, so as root this script makes the cell folder, gives it to the
# `bun` user with mode 0700, and drops to `bun` before it starts the gateway. Keys and account data are written only there.
set -eu
: "${CELL_DATA_DIR:?CELL_DATA_DIR is required}"
case "$CELL_DATA_DIR" in
  /*) ;;
  *) echo '{"event":"cell.start-failed","code":"CELL_DATA_DIR-not-absolute"}' >&2; exit 1 ;;
esac
if [ "$(id -u)" = "0" ]; then
  install -d -m 0700 -o bun -g bun "$CELL_DATA_DIR"
  exec setpriv --reuid=bun --regid=bun --init-groups --inh-caps=-all -- bun /app/runtime/main.js
fi
exec bun /app/runtime/main.js
