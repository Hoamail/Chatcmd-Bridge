#!/usr/bin/env bash
# Send a local file or image to Telegram via ChatCMD Bridge.
# Usage: bash send-telegram-file.sh <file_path> [caption]
set -euo pipefail
FILE_PATH="${1:?Usage: send-telegram-file.sh <file_path> [caption]}"
CAPTION="${2:-}"
PORT="${PORT:-9998}"
PAYLOAD="$(node -e "console.log(JSON.stringify({ path: process.argv[1], caption: process.argv[2] }))" "$FILE_PATH" "$CAPTION")"
curl -fsS --max-time 60 -X POST "http://127.0.0.1:${PORT}/api/activity/v1/telegram/send-file"   -H 'Content-Type: application/json'   -d "$PAYLOAD"
echo ""
