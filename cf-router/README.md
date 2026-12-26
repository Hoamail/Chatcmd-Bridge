# ChatCMD Bridge Router (Cloudflare Worker — Option A)

Router đứng trước 2 máy dual-boot để Gemini chỉ cần **1 MCP Connector duy nhất**:
- Linux: `https://laptop-linux.tail535032.ts.net`
- Windows: `https://laptop-38lf800m.tail535032.ts.net`

## Tính năng
- Tự động phát hiện OS nào đang online (`/api/activity/v1/status`), cache trong bộ nhớ 60s để không tốn độ trễ.
- Nếu OS đang cache bị offline / timeout (`4s`) / `502-504`, tự động failover sang OS còn lại và replay lại body (`POST`/`DELETE`).
- Giữ nguyên streaming SSE và header `mcp-session-id`, gắn thêm header `X-ChatCMD-Upstream: linux|windows`.
- Endpoint kiểm tra nhanh: `GET /_router/health` (không lộ token).

## Test local
```bash
cd ~/chatcmd-bridge/cf-router
npm test
```

## Deploy lên Cloudflare Workers (miễn phí, không cần domain)
```bash
cd ~/chatcmd-bridge/cf-router
npx wrangler login
npx wrangler deploy
```
Sau khi deploy sẽ nhận được URL dạng `https://chatcmd-bridge-router.<subdomain>.workers.dev`.

## Đồng bộ Token với Windows
Copy nội dung `~/chatcmd-bridge/server/.token` trên Linux sang file `.token` của bản Windows (thường nằm ở `server/.token`), khởi động lại bridge Windows để cả 2 OS dùng chung 1 `/mcp/<TOKEN>`.

Sau đó cập nhật Gemini Connector duy nhất thành:
`https://chatcmd-bridge-router.<subdomain>.workers.dev/mcp/<TOKEN>`
