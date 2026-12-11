#!/usr/bin/env bash
# All-in-one setup script for ChatCMD Bridge on Linux Mint
# Run this directly from the mounted Windows folder:
#   bash setup-linux-mint.sh

set -euo pipefail

SRC_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DEST_ROOT="$HOME/chatcmd-bridge"
DEST_DIR="$DEST_ROOT/server"

echo "=== 1/5: Copy ChatCMD Bridge sang ${DEST_DIR} ==="
mkdir -p "$DEST_DIR" "$DEST_ROOT/research" "$HOME/stickman-shorts"

if [ "$SRC_DIR" != "$DEST_DIR" ]; then
  for f in server.mjs cua.mjs research.mjs telegram.mjs restart-bridge-linux.sh setup-linux-mint.sh README-LINUX.md .token .env state.json; do
    if [ -f "$SRC_DIR/$f" ]; then
      cp -f "$SRC_DIR/$f" "$DEST_DIR/$f"
    fi
  done
  echo "  Đã copy toàn bộ file cầu nối (giữ nguyên .token, .env, state.json)."
else
  echo "  Đang chạy sẵn trong ${DEST_DIR}."
fi

chmod +x "$DEST_DIR/restart-bridge-linux.sh" "$DEST_DIR/setup-linux-mint.sh" 2>/dev/null || true
[ -f "$DEST_DIR/.token" ] && chmod 600 "$DEST_DIR/.token" || true

echo ""
echo "=== 2/5: Cài đặt công cụ cơ bản & Node.js 22 (nếu thiếu) ==="
sudo apt-get update -qq
sudo apt-get install -y -qq curl ca-certificates psmisc mesa-utils

NEED_NODE=1
if command -v node >/dev/null 2>&1; then
  NODE_MAJOR="$(node -p "process.versions.node.split('.')[0]")"
  if [ "$NODE_MAJOR" -ge 20 ]; then
    echo "  Node.js đã sẵn sàng: $(node -v)"
    NEED_NODE=0
  fi
fi
if [ "$NEED_NODE" -eq 1 ]; then
  echo "  Đang cài Node.js 22..."
  curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
  sudo apt-get install -y nodejs
  echo "  Đã cài Node.js: $(node -v)"
fi

echo ""
echo "=== 3/5: Kiểm tra & cài đặt Tailscale ==="
if ! command -v tailscale >/dev/null 2>&1; then
  echo "  Đang cài Tailscale..."
  curl -fsSL https://tailscale.com/install.sh | sh
fi

TS_STATE="$(tailscale status --json 2>/dev/null | node -e "const d=JSON.parse(require('fs').readFileSync(0,'utf8')); console.log(d.BackendState||'');" 2>/dev/null || true)"
if [ "$TS_STATE" != "Running" ]; then
  echo "  Đang kết nối Tailscale (trình duyệt hoặc link đăng nhập sẽ hiện ra)..."
  sudo tailscale up
fi

echo ""
echo "=== 4/5: Kiểm tra nhanh iGPU AMD Radeon 840M trên Linux Mint ==="
glxinfo -B 2>/dev/null | grep -iE "Device|OpenGL vendor|OpenGL renderer|OpenGL version" || echo "  (Không đọc được glxinfo - có thể đang chạy ngoài X11/Wayland)"

echo ""
echo "=== 5/5: Khởi động ChatCMD Bridge & Self-Test kết nối công khai ==="
bash "$DEST_DIR/restart-bridge-linux.sh"

TS_DNS="$(tailscale status --json 2>/dev/null | node -e "const d=JSON.parse(require('fs').readFileSync(0,'utf8')); console.log((d.Self&&d.Self.DNSName||'').replace(/\.$/,''));" 2>/dev/null || true)"
echo ""
echo "=================================================================="
if [ "$TS_DNS" = "laptop-38lf800m.tail535032.ts.net" ]; then
  echo "HOÀN TẤT! Tên máy Tailscale khớp y nguyên URL cũ — bạn quay lại Gemini nhắn ngay là thông!"
else
  echo "HOÀN TẤT! Chọn 1 trong 2 cách để Gemini kết nối vào Linux Mint:"
  echo "  Cách A (Nhanh nhất - dùng lại URL cũ không cần sửa Gemini):"
  echo "    1. Vào https://login.tailscale.com/admin/machines đổi tên máy Windows cũ (hoặc xóa)."
  echo "    2. Chạy: sudo tailscale set --hostname=laptop-38lf800m && sudo tailscale funnel --bg 9998"
  echo "  Cách B (Giữ tên máy Linux mới):"
  echo "    Dán dòng 'MCP URL' in ở trên vào cài đặt MCP connector của Gemini."
fi
echo "=================================================================="
