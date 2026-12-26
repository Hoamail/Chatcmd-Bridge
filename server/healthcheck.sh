#!/usr/bin/env bash
set -u
if curl -sf --max-time 5 http://127.0.0.1:9998/health >/dev/null 2>&1; then
  exit 0
fi
sleep 10
if curl -sf --max-time 5 http://127.0.0.1:9998/health >/dev/null 2>&1; then
  exit 0
fi

systemctl --user restart chatcmd-bridge.service
sleep 3
OK="FAIL"
if curl -sf --max-time 5 http://127.0.0.1:9998/health >/dev/null 2>&1; then
  OK="OK"
fi

ENV_FILE="/home/huyhoang/chatcmd-bridge/server/.env"
if [ -f "$ENV_FILE" ]; then
  BOT_TOKEN=$(grep -E '^TELEGRAM_BOT_TOKEN=' "$ENV_FILE" | head -n1 | cut -d= -f2- | tr -d '"\r ')
  CHAT_ID=$(grep -E '^TELEGRAM_CHAT_ID=' "$ENV_FILE" | head -n1 | cut -d= -f2- | tr -d '"\r ' | cut -d, -f1)
  if [ -n "$BOT_TOKEN" ] && [ -n "$CHAT_ID" ]; then
    curl -s --max-time 10 -X POST "https://api.telegram.org/bot${BOT_TOKEN}/sendMessage" \
      -d "chat_id=${CHAT_ID}" \
      --data-urlencode "text=🩺 Tự động cứu hộ: ChatCMD Bridge không phản hồi nên hệ thống đã tự restart (health=${OK})." >/dev/null 2>&1 || true
  fi
fi
