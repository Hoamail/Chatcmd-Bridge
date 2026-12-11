# Chạy ChatCMD Bridge trên Linux Mint

`server.mjs` viết hoàn toàn bằng Node.js thuần (**không cần `npm install`**, chỉ cần **Node.js >= 20**) và đã hỗ trợ sẵn `/bin/sh` trên Linux.

## Bước 1: Copy thư mục `server` sang Linux Mint (khuyến nghị, tránh chạy trực tiếp trên phân vùng NTFS)
Mở ổ Windows từ Linux Mint (thường mount tại `/media/<user>/...` hoặc mount tay), rồi copy thư mục `server` (giữ nguyên file `.token` và `.env`):

```bash
mkdir -p ~/chatcmd-bridge
cp -r "/media/$USER/<WindowsDrive>/Users/adminn/IELTS/ChatGPT-windows-x64/26.11.18.1702_64/rebuild/server" ~/chatcmd-bridge/
chmod +x ~/chatcmd-bridge/server/restart-bridge-linux.sh
```

## Bước 2: Cài Node.js 22 & Tailscale (nếu chưa có)
```bash
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
sudo apt-get install -y nodejs curl
curl -fsSL https://tailscale.com/install.sh | sh
sudo tailscale up
```

## Bước 3: Khởi động Bridge & bật Tailscale Funnel
```bash
cd ~/chatcmd-bridge/server
bash restart-bridge-linux.sh
```

Script sẽ tự tắt CUA Windows (`CUA=0`), mở cổng `9998`, bật `tailscale funnel --bg 9998`, và in ra **MCP URL** dạng:
`https://<ten-may-linux>.tail535032.ts.net/mcp/<token>`

### Lưu ý về URL kết nối với Gemini
- **Cách dễ nhất:** Dán **MCP URL** mới (có tên máy Linux) vào cấu hình MCP connector của Gemini.
- **Nếu muốn dùng y nguyên URL cũ (`laptop-38lf800m.tail535032.ts.net`):** Trong Tailscale Admin Console, đổi tên máy Windows cũ (hoặc tạm xóa/tắt), rồi trên Linux chạy `sudo tailscale up --hostname=laptop-38lf800m` — vì đã copy nguyên file `.token`, URL cũ sẽ thông lại ngay không cần sửa gì trên Gemini.
