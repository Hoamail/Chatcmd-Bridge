// Developer productivity tools for ChatCMD Bridge (v0.5.0):
// - Security: symlink-safe workspacePath + sensitive credential denylist
// - Filesystem: fs_edit_patch, fs_grep, fs_read_batch, inline image reading, code_outline, edit_and_check
// - Shell & Processes: smart output truncation for shell_run + proc_start/tail/stop/list
// - Context & Speed: session_memory (server-side RAM scratchpad) + code_execute (isolated Node VM Code Mode)
// Zero external dependencies. Node >= 20.

import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { exec, execFile, spawn } from 'node:child_process';

const MAX_SAVED_LOGS = 120;
const DEFAULT_SHELL_MAX_CHARS = 12000;
const MAX_PROCS = 40;
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const MAX_OUTLINE_BYTES = 48 * 1024;

// Session memory limits (keeps chatcmd-bridge.service well within MemoryMax=1G)
const MEM_MAX_SCOPES = 50;
const MEM_MAX_KEYS_PER_SCOPE = 64;
const MEM_MAX_ENTRY_BYTES = 256 * 1024;
const MEM_MAX_SCOPE_BYTES = 2 * 1024 * 1024;
const MEM_TTL_MS = 2 * 60 * 60 * 1000;

// Code Mode limits
const CODE_MAX_CONCURRENT = 4;
const CODE_MAX_TOOL_CALLS = 64;
const CODE_DEFAULT_TIMEOUT_MS = 30000;
const CODE_MAX_TIMEOUT_MS = 90000;
const CODE_MAX_RESULT_CHARS = 24000;
const CODE_MAX_LOG_CHARS = 8000;

const IMAGE_MIME_BY_EXT = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp'
};

const SENSITIVE_HOME_RELATIVES = [
  '.ssh',
  '.gnupg',
  '.aws',
  '.kube',
  '.docker',
  '.azure',
  '.password-store',
  path.join('.config', 'gh'),
  path.join('.config', 'gcloud'),
  path.join('.config', 'op'),
  path.join('.local', 'share', 'keyrings'),
  '.netrc',
  '.git-credentials',
  '.pypirc',
  '.npmrc'
];

const SKIP_DIRS = new Set([
  '.git',
  'node_modules',
  '__pycache__',
  '.venv',
  'venv',
  'dist',
  'build',
  'target',
  '.next',
  '.cache',
  '.wrangler',
  'vendor'
]);

function realpathNearest(targetPath) {
  const abs = path.resolve(targetPath);
  const missingSegments = [];
  let cur = abs;
  while (true) {
    try {
      const real = fs.realpathSync(cur);
      return missingSegments.length ? path.join(real, ...missingSegments.reverse()) : real;
    } catch {
      const parent = path.dirname(cur);
      if (parent === cur) return abs;
      missingSegments.push(path.basename(cur));
      cur = parent;
    }
  }
}

function isSameOrInside(candidate, root) {
  return candidate === root || candidate.startsWith(root + path.sep);
}

export function isSensitivePath(absPath, { homeDir = os.homedir(), bridgeServerDir = null } = {}) {
  const real = realpathNearest(absPath);
  const realHome = realpathNearest(homeDir);
  for (const rel of SENSITIVE_HOME_RELATIVES) {
    const blocked = path.join(realHome, rel);
    if (isSameOrInside(real, blocked)) {
      return `access denied to sensitive path (~/${rel})`;
    }
  }
  if (bridgeServerDir) {
    const realSrv = realpathNearest(bridgeServerDir);
    for (const secretFile of ['.env', '.token']) {
      if (real === path.join(realSrv, secretFile)) {
        return `access denied to bridge secret (${secretFile})`;
      }
    }
  }
  return null;
}

export function resolveSafeWorkspacePath(relative, { WORKSPACE, homeDir = os.homedir(), bridgeServerDir = null }) {
  if (typeof relative !== 'string' || relative.includes('\0')) throw new Error('invalid path');
  const abs = path.resolve(WORKSPACE, relative || '.');
  const realWs = realpathNearest(WORKSPACE);
  const realTarget = realpathNearest(abs);
  if (!isSameOrInside(realTarget, realWs)) {
    throw new Error('path is outside the workspace');
  }
  const sensitiveReason = isSensitivePath(realTarget, { homeDir, bridgeServerDir });
  if (sensitiveReason) {
    throw new Error(sensitiveReason);
  }
  return realTarget;
}

export async function readImageIfSupported(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  const mimeType = IMAGE_MIME_BY_EXT[ext];
  if (!mimeType) return null;
  const st = await fsp.stat(filePath);
  if (st.size > MAX_IMAGE_BYTES) {
    throw new Error(`image file exceeds 5 MB inline limit (${st.size} bytes): ${filePath}`);
  }
  const buf = await fsp.readFile(filePath);
  const base64 = buf.toString('base64');
  const meta = { path: filePath, type: 'image', mimeType, bytes: buf.length };
  return {
    __mcpContent: [
      { type: 'image', data: base64, mimeType },
      { type: 'text', text: JSON.stringify(meta, null, 2) }
    ],
    structuredContent: meta
  };
}

function resolveLogDir(WORKSPACE) {
  const home = path.resolve(os.homedir());
  const ws = path.resolve(WORKSPACE);
  if (ws === home) return path.join(home, '.cache', 'chatcmd-logs');
  return path.join(ws, '.chatcmd-logs');
}

function pruneOldLogs(logDir) {
  try {
    fs.mkdirSync(logDir, { recursive: true });
    const files = fs
      .readdirSync(logDir)
      .map(name => {
        const full = path.join(logDir, name);
        try {
          const st = fs.statSync(full);
          return { full, mtimeMs: st.mtimeMs };
        } catch {
          return null;
        }
      })
      .filter(Boolean)
      .sort((a, b) => b.mtimeMs - a.mtimeMs);
    for (const f of files.slice(MAX_SAVED_LOGS)) {
      try {
        fs.unlinkSync(f.full);
      } catch {}
    }
  } catch {}
}

function smartTruncateText(text, maxChars) {
  const str = String(text || '');
  if (str.length <= maxChars) {
    return { text: str, truncated: false, totalChars: str.length, totalLines: str ? str.split('\n').length : 0 };
  }
  const headBudget = Math.floor(maxChars * 0.3);
  const tailBudget = Math.max(maxChars - headBudget, 500);
  const head = str.slice(0, headBudget);
  const tail = str.slice(-tailBudget);
  const omittedChars = str.length - head.length - tail.length;
  const omittedLines = str.slice(head.length, str.length - tail.length).split('\n').length - 1;
  return {
    text: `${head}\n\n... [truncated ${omittedChars} chars / ~${omittedLines} lines; see logFile for full output] ...\n\n${tail}`,
    truncated: true,
    totalChars: str.length,
    totalLines: str.split('\n').length
  };
}

function resolveRgBinary() {
  const candidates = [
    path.join(os.homedir(), '.local', 'bin', 'rg'),
    '/usr/local/bin/rg',
    '/usr/bin/rg',
    'rg'
  ];
  for (const bin of candidates) {
    if (bin === 'rg') return bin;
    try {
      fs.accessSync(bin, fs.constants.X_OK);
      return bin;
    } catch {}
  }
  return 'rg';
}

function buildCompactChangeSummary(before, after, maxLines = 60) {
  const a = before.replace(/\r\n/g, '\n').split('\n');
  const b = after.replace(/\r\n/g, '\n').split('\n');
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length - 1;
  let endB = b.length - 1;
  while (endA >= start && endB >= start && a[endA] === b[endB]) {
    endA--;
    endB--;
  }
  const lines = [`@@ -${start + 1},${Math.max(0, endA - start + 1)} +${start + 1},${Math.max(0, endB - start + 1)} @@`];
  for (let i = start; i <= endA && lines.length < maxLines; i++) lines.push(`- ${a[i]}`);
  for (let i = start; i <= endB && lines.length < maxLines; i++) lines.push(`+ ${b[i]}`);
  if (lines.length >= maxLines) lines.push('... [diff preview truncated]');
  return lines.join('\n');
}

function extractFileOutline(filePath, content, includePrivate = true) {
  const ext = path.extname(filePath).toLowerCase();
  const lines = content.split('\n');
  const symbols = [];

  if (ext === '.md' || ext === '.markdown') {
    let inFence = false;
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (/^\s*(```|~~~)/.test(line)) {
        inFence = !inFence;
        continue;
      }
      if (inFence) continue;
      const m = line.match(/^(#{1,4})\s+(.+?)\s*$/);
      if (m) symbols.push(`L${i + 1}: ${m[1]} ${m[2].slice(0, 120)}`);
    }
    return symbols;
  }

  if (ext === '.py') {
    for (let i = 0; i < lines.length; i++) {
      const m = lines[i].match(/^(\s*)(async\s+def|def|class)\s+([A-Za-z_][A-Za-z0-9_]*)([^:]*):/);
      if (!m) continue;
      const [, indent, kind, name, sig] = m;
      if (!includePrivate && name.startsWith('_') && !(name.startsWith('__') && name.endsWith('__'))) continue;
      symbols.push(`L${i + 1}: ${indent}${kind} ${name}${sig.trim().slice(0, 80)}`);
    }
    return symbols;
  }

  if (['.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx'].includes(ext)) {
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      let m = line.match(/^\s*(export\s+(?:default\s+)?)?(async\s+)?function\s+([A-Za-z_$][\w$]*)\s*(\([^)]*\))/);
      if (m) {
        if (!includePrivate && !m[1]) continue;
        symbols.push(`L${i + 1}: ${(m[1] || '')}${(m[2] || '')}function ${m[3]}${m[4].slice(0, 80)}`);
        continue;
      }
      m = line.match(/^\s*(export\s+(?:default\s+)?)?(?:abstract\s+)?(class|interface|type|enum)\s+([A-Za-z_$][\w$]*)/);
      if (m) {
        if (!includePrivate && !m[1]) continue;
        symbols.push(`L${i + 1}: ${(m[1] || '')}${m[2]} ${m[3]}`);
        continue;
      }
      m = line.match(/^\s*(export\s+)?(const|let)\s+([A-Za-z_$][\w$]*)\s*=\s*(async\s*)?(\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>/);
      if (m) {
        if (!includePrivate && !m[1]) continue;
        symbols.push(`L${i + 1}: ${(m[1] || '')}${m[2]} ${m[3]} = ${(m[4] || '')}${m[5].slice(0, 60)} =>`);
      }
    }
    return symbols;
  }

  if (ext === '.go') {
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      let m = line.match(/^func\s+(\([^)]+\)\s*)?([A-Za-z_]\w*)\s*(\([^)]*\))/);
      if (m) {
        const isExported = /^[A-Z]/.test(m[2]);
        if (!includePrivate && !isExported) continue;
        symbols.push(`L${i + 1}: func ${m[1] || ''}${m[2]}${m[3].slice(0, 80)}`);
        continue;
      }
      m = line.match(/^type\s+([A-Za-z_]\w*)\s+(struct|interface)\b/);
      if (m) {
        const isExported = /^[A-Z]/.test(m[1]);
        if (!includePrivate && !isExported) continue;
        symbols.push(`L${i + 1}: type ${m[1]} ${m[2]}`);
      }
    }
    return symbols;
  }

  if (ext === '.rs') {
    for (let i = 0; i < lines.length; i++) {
      const m = lines[i].match(/^\s*(pub(?:\([^)]*\))?\s+)?(async\s+)?(fn|struct|enum|trait|impl)\s+([A-Za-z_][\w:<>,\s]*)/);
      if (!m) continue;
      if (!includePrivate && !m[1] && m[3] !== 'impl') continue;
      symbols.push(`L${i + 1}: ${(m[1] || '')}${(m[2] || '')}${m[3]} ${m[4].trim().slice(0, 80)}`);
    }
    return symbols;
  }

  if (['.sh', '.bash', '.zsh'].includes(ext)) {
    for (let i = 0; i < lines.length; i++) {
      const m = lines[i].match(/^\s*(?:function\s+)?([A-Za-z_][\w-]*)\s*\(\s*\)\s*\{?/);
      if (m) symbols.push(`L${i + 1}: function ${m[1]}()`);
    }
    return symbols;
  }

  if (['.java', '.kt', '.cs', '.swift', '.php', '.rb', '.c', '.cc', '.cpp', '.h', '.hpp'].includes(ext)) {
    for (let i = 0; i < lines.length; i++) {
      const m = lines[i].match(/^\s*(?:public|private|protected|internal|export|static|async|def|func|fn|class|struct|interface|enum)\b.{0,110}/);
      if (m && (lines[i].includes('(') || /\b(class|struct|interface|enum)\b/.test(lines[i]))) {
        symbols.push(`L${i + 1}: ${m[0].trim()}`);
      }
    }
    return symbols;
  }

  return symbols;
}

export const DEVTOOLS_TOOL_DEFS = [
  {
    name: 'fs_edit_patch',
    description:
      'Apply targeted search-and-replace edits to an existing UTF-8 file inside the workspace without rewriting the whole file. Fails safely if any old_text is missing or ambiguous (unless replace_all is true). Preserves CRLF line endings.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Workspace-relative or absolute path inside the workspace.' },
        edits: {
          type: 'array',
          minItems: 1,
          maxItems: 50,
          items: {
            type: 'object',
            properties: {
              old_text: { type: 'string', description: 'Exact text block to replace.' },
              new_text: { type: 'string', description: 'Replacement text block.' },
              replace_all: { type: 'boolean', description: 'If true, replace all occurrences of old_text (default false).' }
            },
            required: ['old_text', 'new_text'],
            additionalProperties: false
          }
        },
        dryRun: { type: 'boolean', description: 'Validate edits and return diff preview without modifying the file.' }
      },
      required: ['path', 'edits'],
      additionalProperties: false
    }
  },
  {
    name: 'fs_grep',
    description:
      'Fast codebase search using ripgrep (rg) inside the workspace. Automatically skips .git, node_modules, __pycache__, dist, build, and sensitive credential files.',
    inputSchema: {
      type: 'object',
      properties: {
        pattern: { type: 'string', description: 'Regex or literal search pattern.' },
        path: { type: 'string', description: 'File or directory inside workspace (default ".").' },
        glob: { type: 'string', description: 'Optional glob filter (e.g. "*.py", "*.mjs", "!*.min.js").' },
        fixedStrings: { type: 'boolean', description: 'Treat pattern as literal text instead of regex (-F).' },
        ignoreCase: { type: 'boolean', description: 'Case-insensitive search (-i).' },
        contextLines: { type: 'integer', minimum: 0, maximum: 5, description: 'Context lines around each match (-C).' },
        maxMatches: { type: 'integer', minimum: 1, maximum: 500, description: 'Max output lines returned (default 100).' }
      },
      required: ['pattern'],
      additionalProperties: false
    }
  },
  {
    name: 'fs_read_batch',
    description:
      'Read multiple UTF-8 file slices inside the workspace in a single tool call to minimize round-trips.',
    inputSchema: {
      type: 'object',
      properties: {
        files: {
          type: 'array',
          minItems: 1,
          maxItems: 20,
          items: {
            type: 'object',
            properties: {
              path: { type: 'string' },
              offset: { type: 'integer', minimum: 1 },
              limit: { type: 'integer', minimum: 1, maximum: 2000 }
            },
            required: ['path'],
            additionalProperties: false
          }
        }
      },
      required: ['files'],
      additionalProperties: false
    }
  },
  {
    name: 'code_outline',
    description:
      'Return a deterministic structural outline (functions, classes, types, Markdown headings with line numbers) for a file or directory without reading whole files.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'File or directory inside workspace.' },
        maxDepth: { type: 'integer', minimum: 1, maximum: 10, description: 'Directory walk max depth (default 4).' },
        maxFiles: { type: 'integer', minimum: 1, maximum: 300, description: 'Max files to outline (default 80).' },
        includePrivate: { type: 'boolean', description: 'Include unexported/private symbols (default true for single file, false for directory).' }
      },
      required: ['path'],
      additionalProperties: false
    }
  },
  {
    name: 'proc_start',
    description:
      'Start a long-running background shell process (e.g. dev server, watcher, render job) with stdout/stderr logged to a file. Returns jobId and pid immediately.',
    inputSchema: {
      type: 'object',
      properties: {
        command: { type: 'string', description: 'Shell command to launch in background.' },
        cwd: { type: 'string', description: 'Working directory inside workspace (default workspace root).' },
        name: { type: 'string', description: 'Optional human-readable label for this job.' }
      },
      required: ['command'],
      additionalProperties: false
    }
  },
  {
    name: 'proc_tail',
    description:
      'Inspect status and read the latest log lines of a background process started with proc_start.',
    inputSchema: {
      type: 'object',
      properties: {
        jobId: { type: 'string', description: 'Job ID returned by proc_start.' },
        lines: { type: 'integer', minimum: 1, maximum: 500, description: 'Number of trailing lines to return (default 80).' },
        maxChars: { type: 'integer', minimum: 500, maximum: 30000, description: 'Max characters to return (default 12000).' }
      },
      required: ['jobId'],
      additionalProperties: false
    }
  },
  {
    name: 'proc_stop',
    description:
      'Terminate a background process group started with proc_start.',
    inputSchema: {
      type: 'object',
      properties: {
        jobId: { type: 'string', description: 'Job ID returned by proc_start.' },
        signal: { type: 'string', enum: ['SIGTERM', 'SIGINT', 'SIGKILL'], description: 'Signal to send (default SIGTERM).' }
      },
      required: ['jobId'],
      additionalProperties: false
    }
  },
  {
    name: 'proc_list',
    description:
      'List all tracked background processes (running and recently exited) started with proc_start.',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false
    }
  },
  {
    name: 'edit_and_check',
    description:
      'Compound tool: atomically validate and apply search-and-replace patches across one or more files, then optionally run a verification shell command (e.g. node --check, pytest, tsc) in a single round-trip. Supports automatic rollbackOnFail.',
    inputSchema: {
      type: 'object',
      properties: {
        patches: {
          type: 'array',
          minItems: 1,
          maxItems: 20,
          items: {
            type: 'object',
            properties: {
              path: { type: 'string', description: 'Workspace file path to patch.' },
              edits: {
                type: 'array',
                minItems: 1,
                maxItems: 50,
                items: {
                  type: 'object',
                  properties: {
                    old_text: { type: 'string' },
                    new_text: { type: 'string' },
                    replace_all: { type: 'boolean' }
                  },
                  required: ['old_text', 'new_text'],
                  additionalProperties: false
                }
              }
            },
            required: ['path', 'edits'],
            additionalProperties: false
          }
        },
        checkCommand: { type: 'string', description: 'Optional verification command to run after applying patches.' },
        cwd: { type: 'string', description: 'Working directory for checkCommand (default workspace root).' },
        timeoutMs: { type: 'integer', minimum: 1000, maximum: 600000 },
        maxOutputChars: { type: 'integer', minimum: 1000, maximum: 60000 },
        rollbackOnFail: { type: 'boolean', description: 'If true, restore all patched files if checkCommand exits non-zero (default false).' }
      },
      required: ['patches'],
      additionalProperties: false
    }
  },
  {
    name: 'session_memory',
    description:
      'Server-side in-memory scratchpad (get/set/delete/list/clear) scoped to this conversation (up to 64 keys, 256 KB/entry, 2 MB total, 2h TTL). Shared with mem.* inside code_execute so large intermediate results stay off chat context.',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['get', 'set', 'delete', 'list', 'clear'] },
        key: { type: 'string', description: 'Key name (required for get, set, delete).' },
        value: { description: 'Any JSON-serializable value (required for set).' }
      },
      required: ['action'],
      additionalProperties: false
    }
  },
  {
    name: 'code_execute',
    description:
      'Code Mode: run an async JavaScript snippet in an isolated Node VM calling await tools.<toolName>(args), await gather([fn1, fn2], maxConcurrency), and mem.get/set/has/delete/keys/clear in a single MCP round-trip (max 64 tool calls, respects active MCP profile). Return a value to inspect it.',
    inputSchema: {
      type: 'object',
      properties: {
        code: { type: 'string', description: 'Async JavaScript body (can use top-level await and return).' },
        timeoutMs: { type: 'integer', minimum: 1000, maximum: 90000, description: 'Execution timeout in ms (default 30000, max 90000).' }
      },
      required: ['code'],
      additionalProperties: false
    }
  }
];

export const DEVTOOLS_TOOL_ANNOTATIONS = {
  fs_edit_patch: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
  fs_grep: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  fs_read_batch: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  code_outline: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  proc_start: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  proc_tail: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  proc_stop: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
  proc_list: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  edit_and_check: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  session_memory: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  code_execute: { readOnlyHint: false, destructiveHint: true, openWorldHint: true }
};

export function createDevTools({ workspacePath, WORKSPACE, homeDir = os.homedir(), bridgeServerDir = null }) {
  const jobs = new Map();
  const memScopes = new Map(); // scopeKey -> { lastUsedAt, bytes, entries: Map<key, { value, bytes, updatedAt }> }
  const rgBin = resolveRgBinary();
  const logDir = resolveLogDir(WORKSPACE);
  let activeCodeExecutions = 0;

  function pruneJobs() {
    if (jobs.size <= MAX_PROCS) return;
    const exited = [...jobs.values()]
      .filter(j => j.status !== 'running')
      .sort((a, b) => (a.endedAt || a.startedAt) - (b.endedAt || b.startedAt));
    for (const j of exited) {
      if (jobs.size <= MAX_PROCS) break;
      jobs.delete(j.jobId);
    }
  }

  function pruneMemScopes() {
    const now = Date.now();
    for (const [k, scope] of memScopes.entries()) {
      if (now - scope.lastUsedAt > MEM_TTL_MS) memScopes.delete(k);
    }
    if (memScopes.size > MEM_MAX_SCOPES) {
      const oldest = [...memScopes.entries()].sort((a, b) => a[1].lastUsedAt - b[1].lastUsedAt);
      for (const [k] of oldest.slice(0, memScopes.size - MEM_MAX_SCOPES)) {
        memScopes.delete(k);
      }
    }
  }

  function getMemScope(scopeKey) {
    pruneMemScopes();
    const id = String(scopeKey || 'global');
    let scope = memScopes.get(id);
    if (!scope) {
      scope = { lastUsedAt: Date.now(), bytes: 0, entries: new Map() };
      memScopes.set(id, scope);
    }
    scope.lastUsedAt = Date.now();
    return scope;
  }

  function createMemoryApi(scopeKey) {
    return {
      get(key, defaultValue = null) {
        const k = String(key || '');
        const scope = getMemScope(scopeKey);
        const entry = scope.entries.get(k);
        return entry ? structuredClone(entry.value) : defaultValue;
      },
      set(key, value) {
        const k = String(key || '').trim();
        if (!k || k.length > 128) throw new Error('session_memory key must be 1..128 chars');
        const serialized = JSON.stringify(value ?? null);
        if (serialized === undefined) throw new Error('session_memory value must be JSON-serializable');
        const entryBytes = Buffer.byteLength(serialized, 'utf8');
        if (entryBytes > MEM_MAX_ENTRY_BYTES) {
          throw new Error(`session_memory entry exceeds 256 KB limit (${entryBytes} bytes)`);
        }
        const scope = getMemScope(scopeKey);
        const prev = scope.entries.get(k);
        const prevBytes = prev ? prev.bytes : 0;
        if (!prev && scope.entries.size >= MEM_MAX_KEYS_PER_SCOPE) {
          throw new Error(`session_memory scope reached max ${MEM_MAX_KEYS_PER_SCOPE} keys`);
        }
        if (scope.bytes - prevBytes + entryBytes > MEM_MAX_SCOPE_BYTES) {
          throw new Error(`session_memory scope exceeds 2 MB limit`);
        }
        const parsed = JSON.parse(serialized);
        scope.entries.set(k, { value: parsed, bytes: entryBytes, updatedAt: Date.now() });
        scope.bytes = scope.bytes - prevBytes + entryBytes;
        return { key: k, bytes: entryBytes, totalKeys: scope.entries.size, totalBytes: scope.bytes };
      },
      has(key) {
        return getMemScope(scopeKey).entries.has(String(key || ''));
      },
      delete(key) {
        const k = String(key || '');
        const scope = getMemScope(scopeKey);
        const prev = scope.entries.get(k);
        if (!prev) return false;
        scope.entries.delete(k);
        scope.bytes = Math.max(0, scope.bytes - prev.bytes);
        return true;
      },
      keys() {
        return [...getMemScope(scopeKey).entries.keys()];
      },
      list() {
        const scope = getMemScope(scopeKey);
        return {
          count: scope.entries.size,
          totalBytes: scope.bytes,
          keys: [...scope.entries.entries()].map(([k, e]) => ({
            key: k,
            bytes: e.bytes,
            updatedAt: new Date(e.updatedAt).toISOString()
          }))
        };
      },
      clear() {
        const scope = getMemScope(scopeKey);
        const cleared = scope.entries.size;
        scope.entries.clear();
        scope.bytes = 0;
        return { cleared };
      }
    };
  }

  async function runShellSmart(args) {
    const cwd = args.cwd ? workspacePath(args.cwd) : WORKSPACE;
    const timeout = Math.min(Math.max(Number(args.timeoutMs) || 120000, 1000), 600000);
    const fullOutput = Boolean(args.fullOutput);
    const maxChars = fullOutput
      ? 60000
      : Math.min(Math.max(Number(args.maxOutputChars) || DEFAULT_SHELL_MAX_CHARS, 1000), 60000);

    return await new Promise(resolve => {
      exec(
        String(args.command),
        {
          cwd,
          timeout,
          maxBuffer: 8 * 1024 * 1024,
          windowsHide: true,
          shell: process.platform === 'win32' ? 'cmd.exe' : '/bin/sh'
        },
        (error, stdout, stderr) => {
          const rawOut = String(stdout || '');
          const rawErr = String(stderr || '');
          const outRes = smartTruncateText(rawOut, maxChars);
          const errRes = smartTruncateText(rawErr, Math.min(maxChars, 12000));
          const exitCode = error ? (typeof error.code === 'number' ? error.code : 1) : 0;
          let logFile = null;

          if (outRes.truncated || errRes.truncated) {
            try {
              fs.mkdirSync(logDir, { recursive: true });
              const id = `${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
              logFile = path.join(logDir, `shell-${id}.log`);
              const combined = `=== COMMAND ===\n${String(args.command)}\n=== CWD ===\n${cwd}\n=== EXIT CODE ===\n${exitCode}\n=== STDOUT (${rawOut.length} chars) ===\n${rawOut}\n=== STDERR (${rawErr.length} chars) ===\n${rawErr}\n`;
              fs.writeFileSync(logFile, combined, 'utf8');
              pruneOldLogs(logDir);
            } catch {
              logFile = null;
            }
          }

          const payload = {
            exitCode,
            timedOut: Boolean(error?.killed),
            stdout: outRes.text,
            stderr: errRes.text
          };
          if (error?.signal) payload.signal = error.signal;
          if (error && typeof error.code !== 'number' && !error.killed) {
            payload.errorMessage = error.message;
          }
          if (outRes.truncated || errRes.truncated) {
            payload.truncated = true;
            payload.stdoutChars = rawOut.length;
            payload.stderrChars = rawErr.length;
            if (logFile) payload.logFile = logFile;
          }
          resolve(payload);
        }
      );
    });
  }

  function applyEditsToContent(file, original, edits) {
    if (!Array.isArray(edits) || !edits.length) {
      throw new Error(`edits cannot be empty for ${file}`);
    }
    const isCrlf = original.includes('\r\n');
    let updated = isCrlf ? original.replace(/\r\n/g, '\n') : original;
    let totalReplacements = 0;

    for (let i = 0; i < edits.length; i++) {
      const edit = edits[i] || {};
      const oldText = isCrlf ? String(edit.old_text ?? '').replace(/\r\n/g, '\n') : String(edit.old_text ?? '');
      const newText = isCrlf ? String(edit.new_text ?? '').replace(/\r\n/g, '\n') : String(edit.new_text ?? '');
      const replaceAll = Boolean(edit.replace_all);
      if (!oldText.length) {
        throw new Error(`edit[${i}]: old_text cannot be empty`);
      }

      const firstIdx = updated.indexOf(oldText);
      if (firstIdx === -1) {
        const preview = oldText.slice(0, 120).replace(/\n/g, '\\n');
        throw new Error(`edit[${i}]: old_text not found in ${file} (preview: "${preview}")`);
      }

      if (replaceAll) {
        const parts = updated.split(oldText);
        totalReplacements += parts.length - 1;
        updated = parts.join(newText);
      } else {
        const secondIdx = updated.indexOf(oldText, firstIdx + oldText.length);
        if (secondIdx !== -1) {
          const count = updated.split(oldText).length - 1;
          throw new Error(
            `edit[${i}]: old_text matched ${count} times in ${file}; provide more surrounding context or set replace_all=true`
          );
        }
        updated = updated.slice(0, firstIdx) + newText + updated.slice(firstIdx + oldText.length);
        totalReplacements += 1;
      }
    }

    const finalContent = isCrlf ? updated.replace(/\n/g, '\r\n') : updated;
    const changed = finalContent !== original;
    return {
      finalContent,
      changed,
      lineEnding: isCrlf ? 'CRLF' : 'LF',
      editsApplied: edits.length,
      replacements: totalReplacements,
      totalLines: updated.split('\n').length,
      bytes: Buffer.byteLength(finalContent, 'utf8'),
      diffPreview: changed ? buildCompactChangeSummary(original, finalContent) : ''
    };
  }

  async function handleFsEditPatch(args, ctx = {}) {
    const file = workspacePath(args.path);
    const edits = Array.isArray(args.edits) ? args.edits : [];
    if (!edits.length) throw new Error('fs_edit_patch requires at least one edit');
    const dryRun = Boolean(args.dryRun);
    if (!dryRun && typeof ctx.assertWriteAllowed === 'function') {
      ctx.assertWriteAllowed(file);
    }

    const original = await fsp.readFile(file, 'utf8');
    const applied = applyEditsToContent(file, original, edits);

    if (!dryRun && applied.changed) {
      await fsp.writeFile(file, applied.finalContent, 'utf8');
    }

    return {
      path: file,
      dryRun,
      changed: applied.changed,
      lineEnding: applied.lineEnding,
      editsApplied: applied.editsApplied,
      replacements: applied.replacements,
      totalLines: applied.totalLines,
      bytes: applied.bytes,
      diffPreview: applied.diffPreview
    };
  }

  async function handleEditAndCheck(args, ctx = {}) {
    const patches = Array.isArray(args.patches) ? args.patches : [];
    if (!patches.length) throw new Error('edit_and_check requires at least one patch');
    const rollbackOnFail = Boolean(args.rollbackOnFail);

    const staged = new Map();
    for (let pIdx = 0; pIdx < patches.length; pIdx++) {
      const p = patches[pIdx] || {};
      const file = workspacePath(p.path);
      if (typeof ctx.assertWriteAllowed === 'function') {
        ctx.assertWriteAllowed(file);
      }
      if (!staged.has(file)) {
        const original = await fsp.readFile(file, 'utf8');
        staged.set(file, { original, current: original, reports: [] });
      }
      const entry = staged.get(file);
      try {
        const applied = applyEditsToContent(file, entry.current, p.edits);
        entry.current = applied.finalContent;
        entry.reports.push({
          path: file,
          changed: applied.changed,
          lineEnding: applied.lineEnding,
          editsApplied: applied.editsApplied,
          replacements: applied.replacements,
          totalLines: applied.totalLines,
          bytes: applied.bytes,
          diffPreview: applied.diffPreview
        });
      } catch (err) {
        throw new Error(`patch[${pIdx}] (${file}): ${err.message}`);
      }
    }

    const modifiedFiles = [];
    for (const [file, entry] of staged.entries()) {
      if (entry.current !== entry.original) {
        await fsp.writeFile(file, entry.current, 'utf8');
        modifiedFiles.push(file);
      }
    }

    let check = null;
    let rolledBack = false;
    if (args.checkCommand && String(args.checkCommand).trim()) {
      check = await runShellSmart({
        command: String(args.checkCommand),
        cwd: args.cwd,
        timeoutMs: args.timeoutMs,
        maxOutputChars: args.maxOutputChars
      });
      if (check.exitCode !== 0 && rollbackOnFail && modifiedFiles.length > 0) {
        for (const file of modifiedFiles) {
          await fsp.writeFile(file, staged.get(file).original, 'utf8');
        }
        rolledBack = true;
      }
    }

    const patchReports = [];
    for (const entry of staged.values()) patchReports.push(...entry.reports);

    return {
      ok: !check || check.exitCode === 0,
      filesChanged: modifiedFiles.length,
      rolledBack,
      patches: patchReports,
      check
    };
  }

  async function handleFsGrep(args) {
    const target = workspacePath(args.path || '.');
    const pattern = String(args.pattern || '');
    if (!pattern) throw new Error('fs_grep requires a non-empty pattern');

    const maxMatches = Math.min(Math.max(Number(args.maxMatches) || 100, 1), 500);
    const contextLines = Math.min(Math.max(Number(args.contextLines) || 0, 0), 5);

    const rgArgs = [
      '--line-number',
      '--no-heading',
      '--color=never',
      '--max-columns=300',
      '--glob=!.git/**',
      '--glob=!node_modules/**',
      '--glob=!__pycache__/**',
      '--glob=!.venv/**',
      '--glob=!dist/**',
      '--glob=!build/**',
      '--glob=!.env',
      '--glob=!.token',
      '--glob=!.ssh/**',
      '--glob=!.gnupg/**',
      '--glob=!.aws/**'
    ];
    if (path.resolve(target) === path.resolve(homeDir)) {
      rgArgs.push('--glob=!.cache/**');
    }
    if (args.fixedStrings) rgArgs.push('-F');
    if (args.ignoreCase) rgArgs.push('-i');
    if (contextLines > 0) rgArgs.push('-C', String(contextLines));
    if (args.glob) rgArgs.push('--glob', String(args.glob));
    rgArgs.push('--', pattern, target);

    return await new Promise((resolve, reject) => {
      execFile(rgBin, rgArgs, { cwd: WORKSPACE, timeout: 30000, maxBuffer: 4 * 1024 * 1024 }, (error, stdout, stderr) => {
        const rawOut = String(stdout || '');
        const rawErr = String(stderr || '').trim();
        if (error && error.code !== 1 && !(error.code === 2 && rawOut.length > 0)) {
          return reject(new Error(`fs_grep failed: ${rawErr || error.message}`));
        }
        const rawLines = rawOut.split('\n').filter(Boolean);
        const truncated = rawLines.length > maxMatches;
        const lines = rawLines.slice(0, maxMatches);
        const res = {
          path: target,
          pattern,
          matchCount: lines.length,
          totalFound: rawLines.length,
          truncated,
          matches: lines
        };
        if (error?.code === 2 && rawErr) res.warnings = rawErr.slice(0, 500);
        resolve(res);
      });
    });
  }

  async function handleFsReadBatch(args) {
    const files = Array.isArray(args.files) ? args.files : [];
    if (!files.length) throw new Error('fs_read_batch requires at least one file entry');
    const results = await Promise.all(
      files.slice(0, 20).map(async item => {
        try {
          const file = workspacePath(item.path);
          const raw = await fsp.readFile(file, 'utf8');
          const lines = raw.split('\n');
          const offset = Math.max(Number(item.offset) || 1, 1);
          const limit = Math.min(Number(item.limit) || 400, 2000);
          const slice = lines.slice(offset - 1, offset - 1 + limit);
          return {
            path: file,
            offset,
            totalLines: lines.length,
            truncated: offset - 1 + limit < lines.length,
            content: slice.join('\n')
          };
        } catch (err) {
          return {
            path: String(item?.path || ''),
            error: err?.message || String(err)
          };
        }
      })
    );
    return { count: results.length, results };
  }

  async function handleCodeOutline(args) {
    const target = workspacePath(args.path);
    const st = await fsp.stat(target);
    const maxDepth = Math.min(Math.max(Number(args.maxDepth) || 4, 1), 10);
    const maxFiles = Math.min(Math.max(Number(args.maxFiles) || 80, 1), 300);

    if (st.isFile()) {
      const includePrivate = typeof args.includePrivate === 'boolean' ? args.includePrivate : true;
      if (st.size > 2 * 1024 * 1024) throw new Error('code_outline: file exceeds 2 MB limit');
      const content = await fsp.readFile(target, 'utf8');
      const symbols = extractFileOutline(target, content, includePrivate);
      return {
        path: target,
        type: 'file',
        totalLines: content.split('\n').length,
        symbolCount: symbols.length,
        symbols
      };
    }

    const includePrivate = typeof args.includePrivate === 'boolean' ? args.includePrivate : false;
    const filesOut = [];
    let totalBytes = 0;
    let truncated = false;
    let omittedFiles = 0;

    async function walk(dir, depth) {
      if (depth > maxDepth) return;
      let entries;
      try {
        entries = await fsp.readdir(dir, { withFileTypes: true });
      } catch {
        return;
      }
      entries.sort((a, b) => a.name.localeCompare(b.name));
      for (const entry of entries) {
        if (entry.isDirectory() && SKIP_DIRS.has(entry.name)) continue;
        const full = path.join(dir, entry.name);
        if (isSensitivePath(full, { homeDir, bridgeServerDir })) continue;
        if (entry.isDirectory()) {
          await walk(full, depth + 1);
        } else if (entry.isFile()) {
          if (filesOut.length >= maxFiles || totalBytes >= MAX_OUTLINE_BYTES) {
            truncated = true;
            omittedFiles += 1;
            continue;
          }
          try {
            const fst = await fsp.stat(full);
            if (fst.size > 2 * 1024 * 1024) continue;
            const content = await fsp.readFile(full, 'utf8');
            const symbols = extractFileOutline(full, content, includePrivate);
            if (!symbols.length) continue;
            const rel = path.relative(target, full) || entry.name;
            const item = { file: rel, totalLines: content.split('\n').length, symbols };
            const size = Buffer.byteLength(JSON.stringify(item), 'utf8');
            if (totalBytes + size > MAX_OUTLINE_BYTES) {
              truncated = true;
              omittedFiles += 1;
              continue;
            }
            filesOut.push(item);
            totalBytes += size;
          } catch {}
        }
      }
    }

    await walk(target, 0);
    return {
      path: target,
      type: 'directory',
      filesOutlined: filesOut.length,
      truncated,
      omittedFiles,
      files: filesOut
    };
  }

  async function handleProcStart(args) {
    const command = String(args.command || '').trim();
    if (!command) throw new Error('proc_start requires a command');
    const cwd = args.cwd ? workspacePath(args.cwd) : WORKSPACE;
    const cwdStat = await fsp.stat(cwd).catch(() => null);
    if (!cwdStat || !cwdStat.isDirectory()) {
      throw new Error(`proc_start: cwd does not exist or is not a directory: ${cwd}`);
    }

    const jobId = `proc_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`;
    const name = args.name ? String(args.name).slice(0, 120) : command.slice(0, 80);

    fs.mkdirSync(logDir, { recursive: true });
    pruneOldLogs(logDir);
    const logFile = path.join(logDir, `${jobId}.log`);
    const outFd = fs.openSync(logFile, 'a');

    const shell = process.platform === 'win32' ? 'cmd.exe' : '/bin/sh';
    const shellArgs = process.platform === 'win32' ? ['/c', command] : ['-c', command];
    const child = spawn(shell, shellArgs, {
      cwd,
      detached: process.platform !== 'win32',
      stdio: ['ignore', outFd, outFd],
      windowsHide: true
    });
    fs.closeSync(outFd);

    const job = {
      jobId,
      name,
      command,
      cwd,
      pid: child.pid,
      logFile,
      status: 'running',
      exitCode: null,
      signal: null,
      startedAt: Date.now(),
      endedAt: null,
      child
    };
    jobs.set(jobId, job);
    pruneJobs();

    child.on('exit', (code, signal) => {
      job.status = 'exited';
      job.exitCode = code;
      job.signal = signal;
      job.endedAt = Date.now();
    });
    child.on('error', err => {
      job.status = 'exited';
      job.exitCode = -1;
      job.endedAt = Date.now();
      try {
        fs.appendFileSync(logFile, `\n[proc_start error] ${err.message}\n`);
      } catch {}
    });

    await new Promise(r => setTimeout(r, 150));

    let initialOutput = '';
    try {
      const text = await fsp.readFile(logFile, 'utf8');
      initialOutput = text.slice(-2000);
    } catch {}

    return {
      jobId,
      name,
      pid: job.pid,
      cwd,
      logFile,
      status: job.status,
      exitCode: job.exitCode,
      initialOutput
    };
  }

  async function handleProcTail(args) {
    const job = jobs.get(String(args.jobId || ''));
    if (!job) throw new Error(`unknown jobId: ${args.jobId}`);
    const maxLines = Math.min(Math.max(Number(args.lines) || 80, 1), 500);
    const maxChars = Math.min(Math.max(Number(args.maxChars) || 12000, 500), 30000);

    let output = '';
    let logBytes = 0;
    try {
      const st = await fsp.stat(job.logFile);
      logBytes = st.size;
      const raw = await fsp.readFile(job.logFile, 'utf8');
      const allLines = raw.split('\n');
      output = allLines.slice(-maxLines).join('\n');
      if (output.length > maxChars) output = output.slice(-maxChars);
    } catch {}

    return {
      jobId: job.jobId,
      name: job.name,
      pid: job.pid,
      status: job.status,
      exitCode: job.exitCode,
      signal: job.signal,
      uptimeMs: (job.endedAt || Date.now()) - job.startedAt,
      logFile: job.logFile,
      logBytes,
      output
    };
  }

  async function handleProcStop(args) {
    const job = jobs.get(String(args.jobId || ''));
    if (!job) throw new Error(`unknown jobId: ${args.jobId}`);
    const sig = ['SIGTERM', 'SIGINT', 'SIGKILL'].includes(args.signal) ? args.signal : 'SIGTERM';

    if (job.status === 'running' && job.pid) {
      try {
        if (process.platform !== 'win32') process.kill(-job.pid, sig);
        else process.kill(job.pid, sig);
      } catch {
        try {
          process.kill(job.pid, sig);
        } catch {}
      }

      const deadline = Date.now() + 1500;
      while (job.status === 'running' && Date.now() < deadline) {
        await new Promise(r => setTimeout(r, 100));
      }
    }

    return {
      jobId: job.jobId,
      name: job.name,
      pid: job.pid,
      status: job.status,
      exitCode: job.exitCode,
      signal: job.signal || sig
    };
  }

  function handleProcList() {
    const list = [...jobs.values()].map(j => ({
      jobId: j.jobId,
      name: j.name,
      pid: j.pid,
      cwd: j.cwd,
      status: j.status,
      exitCode: j.exitCode,
      uptimeMs: (j.endedAt || Date.now()) - j.startedAt,
      logFile: j.logFile
    }));
    return { count: list.length, jobs: list };
  }

  async function handleSessionMemory(args, ctx = {}) {
    const api = createMemoryApi(ctx.scopeKey);
    const action = String(args.action || '');
    switch (action) {
      case 'get': {
        const key = String(args.key || '');
        if (!key) throw new Error('session_memory get requires key');
        const exists = api.has(key);
        return { action: 'get', key, exists, value: exists ? api.get(key) : null };
      }
      case 'set': {
        if (!args.key) throw new Error('session_memory set requires key');
        return { action: 'set', ...api.set(args.key, args.value) };
      }
      case 'delete': {
        const key = String(args.key || '');
        if (!key) throw new Error('session_memory delete requires key');
        return { action: 'delete', key, deleted: api.delete(key) };
      }
      case 'list':
        return { action: 'list', ...api.list() };
      case 'clear':
        return { action: 'clear', ...api.clear() };
      default:
        throw new Error(`unknown session_memory action: ${action}`);
    }
  }

  async function handleCodeExecute(args, ctx = {}) {
    const code = String(args.code || '').trim();
    if (!code) throw new Error('code_execute requires non-empty code');
    if (typeof ctx.dispatchTool !== 'function') {
      throw new Error('code_execute dispatcher not configured');
    }
    if (activeCodeExecutions >= CODE_MAX_CONCURRENT) {
      throw new Error(`code_execute: max ${CODE_MAX_CONCURRENT} concurrent executions reached`);
    }

    const timeoutMs = Math.min(Math.max(Number(args.timeoutMs) || CODE_DEFAULT_TIMEOUT_MS, 1000), CODE_MAX_TIMEOUT_MS);
    const allowedTools = Array.isArray(ctx.allowedToolNames) ? ctx.allowedToolNames : [];
    const blockedInCodeMode = new Set(['code_execute', 'agent_continuous_wait', 'activity_connect', 'verify_connect']);

    const logs = [];
    let logChars = 0;
    let logsTruncated = false;
    let toolCalls = 0;
    const startedAt = Date.now();
    let timedOut = false;

    const pushLog = (level, parts) => {
      const line = parts
        .map(p => (typeof p === 'string' ? p : (() => { try { return JSON.stringify(p); } catch { return String(p); } })()))
        .join(' ');
      const entry = level === 'log' ? line : `[${level}] ${line}`;
      if (logChars + entry.length > CODE_MAX_LOG_CHARS) {
        logsTruncated = true;
        return;
      }
      logs.push(entry);
      logChars += entry.length + 1;
    };

    const toolsProxy = Object.create(null);
    for (const toolName of allowedTools) {
      if (blockedInCodeMode.has(toolName)) continue;
      toolsProxy[toolName] = async (toolArgs = {}) => {
        if (timedOut) throw new Error('code_execute timed out');
        if (toolCalls >= CODE_MAX_TOOL_CALLS) {
          throw new Error(`code_execute exceeded max ${CODE_MAX_TOOL_CALLS} tool calls`);
        }
        toolCalls += 1;
        return await ctx.dispatchTool(toolName, toolArgs && typeof toolArgs === 'object' ? toolArgs : {});
      };
    }

    const mem = createMemoryApi(ctx.scopeKey);
    const sleep = ms => new Promise(r => setTimeout(r, Math.min(Math.max(Number(ms) || 0, 0), 10000)));
    const gather = async (tasks, maxConcurrency = 8) => {
      const list = Array.isArray(tasks) ? tasks : [];
      const limit = Math.min(Math.max(Number(maxConcurrency) || 8, 1), 8);
      const results = new Array(list.length);
      let next = 0;
      const workers = Array.from({ length: Math.min(limit, list.length) }, async () => {
        while (next < list.length) {
          const i = next++;
          const item = list[i];
          results[i] = typeof item === 'function' ? await item() : await item;
        }
      });
      await Promise.all(workers);
      return results;
    };

    const sandbox = vm.createContext({
      tools: Object.freeze(toolsProxy),
      mem: Object.freeze(mem),
      gather,
      sleep,
      console: Object.freeze({
        log: (...a) => pushLog('log', a),
        info: (...a) => pushLog('info', a),
        warn: (...a) => pushLog('warn', a),
        error: (...a) => pushLog('error', a)
      }),
      JSON,
      Math,
      Date,
      RegExp,
      Array,
      Object,
      Map,
      Set,
      Promise,
      Number,
      String,
      Boolean,
      Error
    }, { codeGeneration: { strings: false, wasm: false } });

    activeCodeExecutions += 1;
    try {
      const wrapped = `(async () => {\n${code}\n})()`;
      const script = new vm.Script(wrapped, { filename: 'code_execute.mjs' });
      const runPromise = script.runInContext(sandbox, { timeout: Math.min(timeoutMs, 15000) });

      let timer;
      const timeoutPromise = new Promise((_, reject) => {
        timer = setTimeout(() => {
          timedOut = true;
          reject(new Error(`code_execute timed out after ${timeoutMs}ms`));
        }, timeoutMs);
      });

      let result;
      try {
        result = await Promise.race([runPromise, timeoutPromise]);
      } finally {
        clearTimeout(timer);
      }

      let serialized = result === undefined ? 'null' : JSON.stringify(result);
      let resultTruncated = false;
      let finalResult = result === undefined ? null : result;
      if (serialized && serialized.length > CODE_MAX_RESULT_CHARS) {
        resultTruncated = true;
        finalResult = serialized.slice(0, CODE_MAX_RESULT_CHARS) + '... [result truncated]';
      }

      return {
        ok: true,
        durationMs: Date.now() - startedAt,
        toolCalls,
        result: finalResult,
        resultTruncated,
        logs: logs.join('\n'),
        logsTruncated
      };
    } catch (err) {
      return {
        ok: false,
        durationMs: Date.now() - startedAt,
        toolCalls,
        error: String(err?.message || err).slice(0, 4000),
        logs: logs.join('\n'),
        logsTruncated
      };
    } finally {
      activeCodeExecutions -= 1;
    }
  }

  function stopAll() {
    for (const job of jobs.values()) {
      if (job.status === 'running' && job.pid) {
        try {
          if (process.platform !== 'win32') process.kill(-job.pid, 'SIGTERM');
          else process.kill(job.pid, 'SIGTERM');
        } catch {}
      }
    }
  }

  const handlers = {
    fs_edit_patch: handleFsEditPatch,
    fs_grep: handleFsGrep,
    fs_read_batch: handleFsReadBatch,
    code_outline: handleCodeOutline,
    proc_start: handleProcStart,
    proc_tail: handleProcTail,
    proc_stop: handleProcStop,
    proc_list: async () => handleProcList(),
    edit_and_check: handleEditAndCheck,
    session_memory: handleSessionMemory,
    code_execute: handleCodeExecute
  };

  return {
    has: name => Object.prototype.hasOwnProperty.call(handlers, name),
    call: (name, args, ctx) => handlers[name](args, ctx),
    runShellSmart,
    stopAll
  };
}
