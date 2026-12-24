#!/bin/bash
# Build a release from this checkout. Run as the build user, never as root:
#
#   bash deploy/build.sh
#
# Installs dependencies, runs the tests, builds the web app, then assembles
# release/ with only what the server needs to run (no compilers, no wrangler).
set -euo pipefail

SRC="$(cd "$(dirname "$0")/.." && pwd)"
cd "$SRC"
[ "$(id -u)" != 0 ] || { echo "Don't build as root." >&2; exit 1; }

echo "== Installing dependencies"
npm ci --no-audit --no-fund

echo "== Testing"
npm test

echo "== Building the web app"
npm run build --silent

echo "== Assembling release/"
rm -rf release
mkdir -p release/apps/web release/apps/print-bridge release/apps/server
cp package.json package-lock.json release/
cp -R packages release/packages
cp apps/web/package.json release/apps/web/
cp -R apps/web/dist release/apps/web/dist
cp apps/print-bridge/package.json release/apps/print-bridge/
cp apps/server/package.json release/apps/server/
cp -R apps/server/src apps/server/node release/apps/server/
find release -name '*.test.ts' -delete
# Runtime dependencies only, and no install scripts.
(cd release && npm ci --omit=dev --ignore-scripts --no-audit --no-fund)
git rev-parse --short HEAD > release/COMMIT 2>/dev/null || true
echo "Release ready in $SRC/release"
