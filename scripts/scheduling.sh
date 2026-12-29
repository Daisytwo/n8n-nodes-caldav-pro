#!/usr/bin/env bash
# Checks who gets an email from a server that sends invitations.
# Usage: bash scripts/scheduling.sh <folder>/vendor
# after running "composer require --prefer-source sabre/dav:4.7.1" in that folder.
set -eu
export SABRE_VENDOR=$(cd "$1" && pwd)
export SABRE_DATA=$(mktemp -d)
export TEST_DAV_PASSWORD=local-fixture
folder=$(cd "$(dirname "$0")" && pwd)
php "$folder/scheduling-server.php"
touch "$SABRE_DATA/mail.log"
php -S 127.0.0.1:8098 "$folder/scheduling-server.php" >"$SABRE_DATA/server.log" 2>&1 &
server=$!
trap 'kill "$server" 2>/dev/null || true; wait "$server" || true; rm -r "$SABRE_DATA"' EXIT
for n in {1..30}; do
 kill -0 "$server"
 if curl -s http://127.0.0.1:8098/dav/ >/dev/null; then break; fi
 sleep 0.3
done
node "$folder/scheduling.mjs" || { tail -n 20 "$SABRE_DATA/server.log"; exit 1; }
