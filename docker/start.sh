#!/bin/sh
set -e

PUID="${PUID:-0}"
PGID="${PGID:-0}"

mkdir -p "$PICHUNTER_PHOTOS" "$PICHUNTER_CONFIG"
if [ "$PUID" != "0" ]; then
  chown -R "$PUID:$PGID" "$PICHUNTER_CONFIG"
fi

(
  while true; do
    su-exec "$PUID:$PGID" node /opt/pichunter/server/index.js || true
    echo "PicHunter-Dienst beendet, Neustart in 5 Sekunden" >&2
    sleep 5
  done
) &

exec /docker-entrypoint.sh "$@"
