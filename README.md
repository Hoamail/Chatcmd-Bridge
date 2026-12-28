# ChatCMD Bridge

A zero-dependency Node.js (>= 20) **MCP (Model Context Protocol) bridge** that connects Gemini Web / ChatGPT Web to your local Linux or Windows desktop over Tailscale Funnel and an optional Cloudflare Worker dual-boot router.

## Architecture

- **`server/`** — Core HTTP/SSE MCP server (`server.mjs`), developer productivity tools (`devtools.mjs`), Hybrid Multi-Tab Swarm orchestrator (`swarm.mjs`), Linux X11 desktop CUA driver (`cua.mjs`, `cua-driver-linux.py`), Telegram bot integration (`telegram.mjs`), and research/studio helpers (`research.mjs`).
- **`extension/`** — Unpacked browser extension for automatic tab binding, live Activity panel streaming, and remote reload.
- **`cf-router/`** — Cloudflare Worker router that auto-detects and fails over between dual-boot Linux and Windows upstreams behind a single MCP connector URL.

## Core Tools

- **Filesystem & Code**: `fs_list`, `fs_stat`, `fs_read_text` (UTF-8 text + inline PNG/JPEG/GIF/WebP images up to 5 MB), `fs_read_batch`, `fs_write_text`, `fs_edit_patch` (exact-match diff with CRLF preservation), `fs_grep` (`ripgrep`), `code_outline` (multi-language symbol/heading outline), `edit_and_check` (atomic multi-file patch + verification command + `rollbackOnFail`).
- **Code Mode & Scratchpad**: `code_execute` (isolated Node VM running async JS with `await tools.*`, `await gather(...)`, and `mem.*` in 1 round-trip, strictly honoring the active MCP profile), `session_memory` (server-side 2 MB RAM scratchpad scoped per session).
- **Shell & Processes**: `shell_run` (smart head+tail output truncation with full logs saved to `~/.cache/chatcmd-logs/`), `proc_start`, `proc_tail`, `proc_stop`, `proc_list`, read-only `git_run`.
- **Hybrid Multi-Tab Swarm**: `swarm_spawn`, `swarm_send`, `swarm_status`, `swarm_board`, `swarm_close` — coordinate a Lead tab + up to 4 independent Worker/Reviewer browser tabs (Gemini Task Mode / ChatGPT) with shared Blackboard, exclusive File Ownership Locks (`ownedPaths`), and `maxRounds` ping-pong caps.
- **Desktop & Ops**: `cua_*` (X11 screenshot/inspect/act), `telegram_send`, Linux keep-awake (`systemd-inhibit` + Cinnamon session inhibitor), and `research_*` / `studio_*`.

## MCP Profile Endpoints

Append a profile to your connector URL (works directly or through `cf-router`):

| Profile | Path | Tools | Best For |
| --- | --- | --- | --- |
| `full` *(default)* | `/mcp/<TOKEN>` | 38 | All tools (dev, Code Mode, Swarm, CUA, Telegram, research/studio) |
| `dev` | `/mcp/<TOKEN>/dev` | 26 | Lean coding, Code Mode, Multi-Tab Swarm & debugging |
| `pc` | `/mcp/<TOKEN>/pc` | 31 | Dev + Swarm tools + Desktop CUA + Telegram |
| `research` | `/mcp/<TOKEN>/research` | 19 | Web/research packs + filesystem/outline/memory + Telegram |

Optional deterministic tab routing slots are supported via `/mcp/<TOKEN>[/p/<profile>]/s/<slot>`.

## Quick Start (Linux)

```bash
# Syntax check
node --check server/server.mjs server/devtools.mjs server/swarm.mjs extension/background.js

# Start / restart bridge (systemd user service + Tailscale Funnel + Keep-Awake)
KEEP_AWAKE=1 bash server/restart-bridge-linux.sh

# Health check
curl -sS http://127.0.0.1:9998/api/activity/v1/status
```

- Detailed Linux setup: [`server/README-LINUX.md`](server/README-LINUX.md)
- Dual-boot Cloudflare Worker setup: [`cf-router/README.md`](cf-router/README.md)

## Security

- File tools enforce realpath symlink containment inside `WORKSPACE` and deny access to sensitive credential roots (`~/.ssh`, `~/.gnupg`, `~/.aws`, `~/.kube`, `~/.docker`, `~/.config/gh`, `~/.config/gcloud`, `.netrc`, `.git-credentials`, and bridge `.env` / `.token`).
- `code_execute` runs in an isolated `node:vm` context with no `process`/`require`/`fs` access, capped at 64 tool calls and strictly enforcing the active MCP profile.
- Secrets and runtime files (`.env`, `.token`, `state.json`, `*.log`, `.wrangler/`, `inbox/`, `research/`) are excluded via `.gitignore`. Never commit `.token` or `.env`.
