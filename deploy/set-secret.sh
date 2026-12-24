#!/bin/bash
# Set one of the site's secrets. Run as root on the server, in your own terminal:
#
#   bash /home/build/Sloptail/deploy/set-secret.sh anthropic-api-key
#   bash /home/build/Sloptail/deploy/set-secret.sh bar-token
#
# It asks for the value without showing it, saves it in a root-only file, and
# restarts the service if it is installed. To see the bar token:  cat /etc/sloptail/bar-token
set -euo pipefail

NAME=sloptail
which="${1:-}"
case "$which" in
  anthropic-api-key | bar-token) ;;
  *) echo "Usage: $0 anthropic-api-key|bar-token" >&2; exit 1 ;;
esac
[ "$(id -u)" = 0 ] || { echo "Run this as root." >&2; exit 1; }

read -r -s -p "New $which: " value; echo
value="$(printf '%s' "$value" | sed -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//')"
[ "${#value}" -ge 8 ] || { echo "That looks too short. Nothing was changed." >&2; exit 1; }
if printf '%s' "$value" | LC_ALL=C grep -q '[^!-~]'; then
  echo "Use only plain letters, digits and punctuation, no spaces. Nothing was changed." >&2; exit 1
fi

install -d -m 700 /etc/$NAME
tmp=$(mktemp "/etc/$NAME/$which.XXXXXX")
chmod 600 "$tmp"
printf '%s\n' "$value" > "$tmp"
mv "$tmp" "/etc/$NAME/$which"
echo "Saved /etc/$NAME/$which"

if systemctl is-enabled "$NAME" >/dev/null 2>&1; then
  systemctl restart "$NAME"
  for i in $(seq 1 30); do
    if curl -fsS http://127.0.0.1:8047/healthz >/dev/null 2>&1; then echo "Service restarted and healthy."; exit 0; fi
    sleep 0.5
  done
  echo "Saved, but the service did not come back." >&2
  journalctl -u "$NAME" -n 20 --no-pager >&2
  exit 1
fi
