#!/bin/sh
set -e

PUID="${PUID:-0}"
PGID="${PGID:-0}"

mkdir -p "$REFHUNTER_CONFIG"
if [ "$PUID" != "0" ]; then
  chown -R "$PUID:$PGID" "$REFHUNTER_CONFIG"
  if [ -d "$REFHUNTER_NOFV" ] && [ -z "$(ls -A "$REFHUNTER_NOFV")" ]; then
    chown "$PUID:$PGID" "$REFHUNTER_NOFV" || true
  fi
fi

(
  while true; do
    su-exec "$PUID:$PGID" node /opt/refhunter/server/index.js || true
    echo "RefHunter-Dienst beendet, Neustart in 5 Sekunden" >&2
    sleep 5
  done
) &

exec /docker-entrypoint.sh "$@"
