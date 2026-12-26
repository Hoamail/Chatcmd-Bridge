# ChatCMD Bridge

A zero-dependency Node.js (>= 20) **MCP (Model Context Protocol) bridge** that connects Gemini Web / ChatGPT Web to your local Linux or Windows desktop over Tailscale Funnel and an optional Cloudflare Worker dual-boot router.

## Architecture

- **`server/`** — Core HTTP/SSE MCP server (`server.mjs`), developer productivity tools (`devtools.mjs`), Linux X11 desktop CUA driver (`cua.mjs`, `cua-driver-linux.py`), Telegram bot integration (`telegram.mjs`), and research/studio helpers (`research.mjs`).
- **`extension/`** — Unpacked browser extension for automatic tab binding, live Activity panel streaming, and remote reload.
- **`cf-router/`** — Cloudflare Worker router that auto-detects and fails over between dual-boot Linux and Windows upstreams behind a single MCP connector URL.

## Core Tools

- **Filesystem & Code**: `fs_list`, `fs_stat`, `fs_read_text`, `fs_read_batch`, `fs_write_text`, `fs_edit_patch` (exact-match diff with CRLF preservation), `fs_grep` (`ripgrep`), `edit_and_check` (atomic multi-file patch + verification command + `rollbackOnFail`).
- **Shell & Processes**: `shell_run` (smart head+tail output truncation with full logs saved to `~/.cache/chatcmd-logs/`), `proc_start`, `proc_tail`, `proc_stop`, `proc_list`, read-only `git_run`.
- **Desktop & Ops**: `cua_*` (X11 screenshot/inspect/act), `telegram_send`, Linux keep-awake (`systemd-inhibit` + Cinnamon session inhibitor), and `research_*` / `studio_*`.

## MCP Profile Endpoints

Append a profile to your connector URL (works directly or through `cf-router`):

| Profile | Path | Tools | Best For |
| --- | --- | --- | --- |
| `full` *(default)* | `/mcp/<TOKEN>` | 30 | All tools (dev, CUA, Telegram, research/studio) |
| `dev` | `/mcp/<TOKEN>/dev` | 18 | Lean coding & debugging (lowest schema overhead) |
| `pc` | `/mcp/<TOKEN>/pc` | 23 | Dev tools + Desktop CUA + Telegram |
| `research` | `/mcp/<TOKEN>/research` | 17 | Web/research packs + filesystem reads + Telegram |

Optional deterministic tab routing slots are supported via `/mcp/<TOKEN>[/p/<profile>]/s/<slot>`.

## Quick Start (Linux)

```bash
# Syntax check
node --check server/server.mjs server/devtools.mjs

# Start / restart bridge (systemd user service + Tailscale Funnel + Keep-Awake)
KEEP_AWAKE=1 bash server/restart-bridge-linux.sh

# Health check
curl -sS http://127.0.0.1:9998/api/activity/v1/status
```

- Detailed Linux setup: [`server/README-LINUX.md`](server/README-LINUX.md)
- Dual-boot Cloudflare Worker setup: [`cf-router/README.md`](cf-router/README.md)

## Security

Secrets and runtime files (`.env`, `.token`, `state.json`, `*.log`, `.wrangler/`, `inbox/`, `research/`) are excluded via `.gitignore`. Never commit `.token` or `.env`.
