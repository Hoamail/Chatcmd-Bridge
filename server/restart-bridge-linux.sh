#!/usr/bin/env bash
# Cleanly starts/restarts ChatCMD Bridge (server.mjs) on Linux Mint / Ubuntu
# Usage:
#   bash restart-bridge-linux.sh
#   WORKSPACE="$HOME/stickman-shorts" bash restart-bridge-linux.sh

set -euo pipefail

SERVER_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PORT="${PORT:-9998}"
WORKSPACE="${WORKSPACE:-$HOME}"
RESEARCH_DIR="${RESEARCH_DIR:-$HOME/chatcmd-bridge/research}"
BASE="http://127.0.0.1:${PORT}"

mkdir -p "$WORKSPACE" "$RESEARCH_DIR"

if ! command -v node >/dev/null 2>&1; then
  echo "ERROR: Node.js (>= 20) chưa được cài. Chạy 'bash setup-linux-mint.sh' để tự động cài."
  exit 1
fi

NODE_MAJOR="$(node -p "process.versions.node.split('.')[0]")"
if [ "$NODE_MAJOR" -lt 20 ]; then
  echo "ERROR: Cần Node.js >= 20 (hiện tại là $(node -v))."
  exit 1
fi

export PORT WORKSPACE RESEARCH_DIR
export CUA="${CUA:-1}"
export CUA_DRIVER_BIN="${CUA_DRIVER_BIN:-$SERVER_DIR/cua-driver-linux.py}"
export KEEP_AWAKE="${KEEP_AWAKE:-1}"
export NODE_OPTIONS="${NODE_OPTIONS:+$NODE_OPTIONS }--dns-result-order=ipv4first"
export KEEP_AWAKE_WHAT="${KEEP_AWAKE_WHAT:-sleep:idle:handle-lid-switch}"

# 1. Prefer systemd --user service when installed (auto-restart on crash/reboot)
if [ "${USE_SYSTEMD:-1}" != "0" ] && [ "${KEEP_AWAKE}" = "1" ] && [ "${PORT}" = "9998" ] && systemctl --user list-unit-files chatcmd-bridge.service 2>/dev/null | grep -q chatcmd-bridge.service; then
  systemctl --user restart chatcmd-bridge.service
  sleep 0.5
  BRIDGE_PID="$(systemctl --user show -p MainPID --value chatcmd-bridge.service 2>/dev/null || echo 0)"
else
  systemctl --user stop chatcmd-bridge.service 2>/dev/null || true
  if command -v pkill >/dev/null 2>&1; then
    pkill -f "node.*server\.mjs" 2>/dev/null || true
  fi
  if command -v fuser >/dev/null 2>&1; then
    fuser -k "${PORT}/tcp" 2>/dev/null || true
  fi
  sleep 0.5
  cd "$SERVER_DIR"
  nohup node "$SERVER_DIR/server.mjs" > "$SERVER_DIR/server.out.log" 2> "$SERVER_DIR/server.err.log" < /dev/null &
  BRIDGE_PID=$!
fi

# 3. Wait until /api/activity/v1/status responds
READY=0
for _ in $(seq 1 30); do
  if curl -fsS --max-time 2 "${BASE}/api/activity/v1/status" >/dev/null 2>&1; then
    READY=1
    break
  fi
  sleep 0.3
done

if [ "$READY" -ne 1 ]; then
  echo "ERROR: ChatCMD Bridge không khởi động được (PID ${BRIDGE_PID}). Log lỗi:"
  tail -n 25 "$SERVER_DIR/server.err.log" 2>/dev/null || true
  exit 1
fi

TOKEN="$(tr -d '\r\n' < "$SERVER_DIR/.token" 2>/dev/null || true)"
echo ""
echo "[OK] ChatCMD Bridge (Linux) đang chạy!"
echo "  PID          : ${BRIDGE_PID}"
echo "  Port         : ${PORT}"
echo "  Workspace    : ${WORKSPACE}"
echo "  Research Dir : ${RESEARCH_DIR}"
echo "  Keep-Awake   : ${KEEP_AWAKE} (${KEEP_AWAKE_WHAT})"

# 4. Enable Tailscale Funnel & self-test public MCP URL
if command -v tailscale >/dev/null 2>&1; then
  TS_DNS="$(tailscale status --json 2>/dev/null | node -e "const d=JSON.parse(require('fs').readFileSync(0,'utf8')); console.log((d.Self&&d.Self.DNSName||'').replace(/\.$/,''));" 2>/dev/null || true)"
  if [ -n "$TS_DNS" ]; then
    tailscale funnel --bg "$PORT" >/dev/null 2>&1 || sudo tailscale funnel --bg "$PORT" >/dev/null 2>&1 || true
    sleep 1
    MCP_URL="https://${TS_DNS}/mcp/${TOKEN}"
    echo "  Tailscale    : https://${TS_DNS}"
    echo "  MCP URL      : ${MCP_URL}"
    if [ -n "$TOKEN" ]; then
      HTTP_CODE="$(curl -sS -o /tmp/mcp_selftest.out -w '%{http_code}' --max-time 10 \
        -X POST "$MCP_URL" \
        -H 'Content-Type: application/json' \
        -H 'Accept: application/json, text/event-stream' \
        -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"linux-selftest","version":"1.0"}}}' 2>/dev/null || echo '000')"
      if [ "$HTTP_CODE" = "200" ]; then
        echo "  Public Test  : [PASS] HTTP 200 — Gemini có thể kết nối ngay!"
      else
        echo "  Public Test  : [WARN] HTTP ${HTTP_CODE} — Kiểm tra 'tailscale funnel status' (có thể cần bật Funnel trong Tailscale Admin Console)."
      fi
    fi
  else
    echo "  Tailscale    : Chưa đăng nhập. Chạy 'sudo tailscale up' rồi chạy lại script này."
  fi
else
  echo "  Tailscale    : Chưa cài. Chạy 'bash setup-linux-mint.sh'."
fi
