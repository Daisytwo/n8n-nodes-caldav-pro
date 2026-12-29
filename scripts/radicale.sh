#!/usr/bin/env bash
set -eu
base=$(mktemp -d)
python3 -m radicale --config /dev/null --auth-type none --server-hosts 127.0.0.1:5232 --storage-filesystem-folder "$base" &
server=$!
trap 'kill "$server" 2>/dev/null || true; wait "$server" || true; rm -rf "$base"' EXIT
for n in {1..30}; do
 kill -0 "$server"
 if curl -s http://127.0.0.1:5232/ >/dev/null; then break; fi
 sleep 0.3
done
kill -0 "$server"
node "${1:-scripts/provider.mjs}"
