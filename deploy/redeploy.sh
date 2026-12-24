#!/bin/bash
# Update the live site to the latest pushed commit. Run as root on the server:
#
#   bash /home/build/Sloptail/deploy/redeploy.sh
#
# It pulls as the build user, runs the tests and builds, and only then installs
# and restarts. Orders, ingredients and feedback are kept. Add --no-pull to
# redeploy what is already checked out.
#
# The braces make bash read the whole script before running it, because the pull
# may replace this very file.
{
set -euo pipefail

SRC="${SRC:-$(cd "$(dirname "$0")/.." && pwd)}"
[ "$(id -u)" = 0 ] || { echo "Run this as root." >&2; exit 1; }
as_build() { runuser -u build -- env HOME=/home/build "$@"; }

before=$(as_build git -C "$SRC" rev-parse --short HEAD)
if [ "${1:-}" != "--no-pull" ]; then
  echo "== Pulling"
  as_build git -C "$SRC" pull --ff-only
fi
after=$(as_build git -C "$SRC" rev-parse --short HEAD)
if [ "$before" = "$after" ]; then echo "Already at $after."; else echo "Updated $before -> $after."; fi

log=$(mktemp)
if ! as_build bash "$SRC/deploy/build.sh" >"$log" 2>&1; then
  tail -n 60 "$log"; rm -f "$log"
  echo "Tests or build failed. Nothing was installed; the live site is unchanged." >&2
  exit 1
fi
rm -f "$log"
echo "Tests passed, release built."

echo "== Installing"
bash "$SRC/deploy/install.sh"
echo "Live site is now at $after. Open pages need a reload."
exit 0
}
