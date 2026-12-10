#!/bin/sh
# Everything on one laptop, for people on the same network: the model server
# (if apps/server/.dev.vars points at Ollama on this machine), the Worker on
# all interfaces, and the print bridge.
#
#   npm run local                              # printer address from /admin
#   npm run local -- --printer <ip>  # extra arguments go to the print bridge
#
# Ctrl-C stops everything this script started.
set -eu
cd "$(dirname "$0")/.."

VARS=apps/server/.dev.vars
[ -f "$VARS" ] || { echo "Missing $VARS. Copy apps/server/.dev.vars.example and fill it in."; exit 1; }
get() { grep "^$1=" "$VARS" | tail -1 | cut -d= -f2-; }
TOKEN=$(get BAR_TOKEN)
MODEL=$(get OPENROUTER_MODEL)
BASE=$(get LLM_BASE_URL)
PORT=${PORT:-8787}
[ -n "$TOKEN" ] || { echo "BAR_TOKEN is not set in $VARS."; exit 1; }

pids=""
cleanup() {
  trap - INT TERM EXIT
  [ -n "$pids" ] && kill $pids 2>/dev/null
  wait 2>/dev/null
}
trap cleanup INT TERM EXIT

# Wait until a URL answers, or give up after $2 seconds.
up() {
  i=0
  until curl -s -m 2 -o /dev/null "$1"; do
    i=$((i + 1))
    [ "$i" -lt "$2" ] || { echo "$1 didn't come up."; exit 1; }
    sleep 1
  done
}

case "$BASE" in
  *localhost:11434* | *127.0.0.1:11434*)
    command -v ollama >/dev/null || { echo "LLM_BASE_URL points at Ollama, which isn't installed (brew install ollama)."; exit 1; }
    if ! curl -s -m 2 -o /dev/null http://localhost:11434/api/version; then
      echo "Starting Ollama..."
      OLLAMA_FLASH_ATTENTION=1 OLLAMA_KV_CACHE_TYPE=q8_0 ollama serve >/dev/null 2>&1 &
      pids="$pids $!"
      up http://localhost:11434/api/version 30
    fi
    ollama list | grep -q "^$MODEL[[:space:]]" || ollama pull "$MODEL"
    # Load the model now and keep it loaded, so no guest waits for that.
    echo "Loading $MODEL..."
    curl -s -m 300 -o /dev/null http://localhost:11434/api/generate -d "{\"model\":\"$MODEL\",\"keep_alive\":-1}"
    ;;
esac

npm run build --silent
(cd apps/server && exec npx wrangler dev --ip 0.0.0.0 --port "$PORT" --show-interactive-dev-session=false) &
pids="$pids $!"
up "http://localhost:$PORT/api/health" 60

BAR_TOKEN="$TOKEN" node --disable-warning=ExperimentalWarning apps/print-bridge/src/main.ts --url "http://localhost:$PORT" "$@" &
pids="$pids $!"

IP=$(ipconfig getifaddr "$(route -n get default 2>/dev/null | awk '/interface:/ {print $2}')" 2>/dev/null || true)
echo
echo "Guests:  http://${IP:-localhost}:$PORT"
echo "Bar:     http://${IP:-localhost}:$PORT/bar   (token: BAR_TOKEN in $VARS)"
echo "Admin:   http://${IP:-localhost}:$PORT/admin"
echo
wait
