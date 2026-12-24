#!/bin/bash
# Run as root on the server, from anywhere:  bash /home/build/Sloptail/deploy/install.sh
# Copies the checkout's release/ (made by deploy/build.sh) to /opt/sloptail,
# installs the unit, restarts. The state in /var/lib/sloptail is never touched.
set -euo pipefail

SRC="$(cd "$(dirname "$0")/.." && pwd)"
DEST=/opt/sloptail
NAME=sloptail
PORT=8047

[ "$(id -u)" = 0 ] || { echo "run as root" >&2; exit 1; }
[ -f "$SRC/release/apps/server/node/main.ts" ] && [ -f "$SRC/release/apps/web/dist/index.html" ] || { echo "no release in $SRC/release: run deploy/build.sh as the build user first" >&2; exit 1; }

# The bar token: made once and kept. The bar screen, /admin and the print bridge use it.
install -d -m 700 /etc/$NAME
if [ ! -s /etc/$NAME/bar-token ]; then
  ( umask 077; openssl rand -hex 12 > /etc/$NAME/bar-token )
  echo "New bar token written to /etc/$NAME/bar-token"
fi
if [ ! -s /etc/$NAME/anthropic-api-key ]; then
  echo "No Anthropic API key yet. Run:  bash $SRC/deploy/set-secret.sh anthropic-api-key" >&2
  echo "Nothing was installed." >&2
  exit 1
fi

# New files beside the old, then swap.
rm -rf "$DEST.new" "$DEST.old"
cp -R "$SRC/release" "$DEST.new"
chown -R root:root "$DEST.new"
chmod -R u=rwX,go=rX "$DEST.new"
[ -d "$DEST" ] && mv "$DEST" "$DEST.old"
mv "$DEST.new" "$DEST"
rm -rf "$DEST.old"

install -m 644 "$SRC/deploy/$NAME.service" /etc/systemd/system/$NAME.service
systemctl daemon-reload
systemctl enable "$NAME" >/dev/null 2>&1
systemctl restart "$NAME"

for i in $(seq 1 30); do
  if curl -fsS "http://127.0.0.1:$PORT/healthz" >/dev/null 2>&1; then
    echo "installed and healthy ($(cat "$DEST/COMMIT" 2>/dev/null || echo unknown commit))"
    exit 0
  fi
  sleep 0.5
done
echo "service did not answer on /healthz" >&2
journalctl -u "$NAME" -n 30 --no-pager >&2
exit 1
