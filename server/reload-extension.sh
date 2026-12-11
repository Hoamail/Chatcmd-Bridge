#!/usr/bin/env bash
# Safely syntax-check and remotely reload the ChatCMD Bridge browser extension.
set -euo pipefail

PORT="${PORT:-9998}"
EXT_DIR="${EXT_DIR:-/media/huyhoang/OS/Users/adminn/IELTS/ChatGPT-windows-x64/26.11.18.1702_64/rebuild/extension}"
BASE="http://127.0.0.1:${PORT}"

if [ -d "$EXT_DIR" ]; then
  for f in background.js popup.js content.js; do
    if [ -f "$EXT_DIR/$f" ]; then
      node --check "$EXT_DIR/$f"
    fi
  done
  echo "[OK] Extension JS syntax verified."
fi

RESP="$(curl -fsS --max-time 5 -X POST "${BASE}/api/activity/v1/extension/reload")"
echo "[OK] Reload signal sent: ${RESP}"

# Wait up to 6s for extension WebSocket to reconnect
for _ in $(seq 1 12); do
  sleep 0.5
  SUBS="$(curl -fsS --max-time 2 "${BASE}/api/activity/v1/status" | node -e "const d=JSON.parse(require('fs').readFileSync(0,'utf8')); console.log(d.wsSubscribers||0);" 2>/dev/null || echo 0)"
  if [ "$SUBS" -ge 1 ]; then
    echo "[OK] Extension reconnected (wsSubscribers=${SUBS})."
    exit 0
  fi
done

echo "[WARN] Extension did not reconnect within 6s (wsSubscribers=0). Check Edge extension status."
exit 0
