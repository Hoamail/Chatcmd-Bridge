// Developer productivity tools for ChatCMD Bridge:
// - Direction 1: fs_edit_patch, fs_grep, fs_read_batch
// - Direction 2: smart output truncation for shell_run + background process manager (proc_start, proc_tail, proc_stop, proc_list)
// Zero external dependencies. Node >= 20.

import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { exec, execFile, spawn } from 'node:child_process';

const MAX_SAVED_LOGS = 120;
const DEFAULT_SHELL_MAX_CHARS = 12000;
const MAX_PROCS = 40;

function resolveLogDir(WORKSPACE) {
  // Keep logs inside WORKSPACE so fs_read_text / fs_grep can always inspect logFile
  // without hitting "path is outside the workspace".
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
      'Fast codebase search using ripgrep (rg) inside the workspace. Automatically skips .git, node_modules, __pycache__, dist, and build.',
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
  }
];

export const DEVTOOLS_TOOL_ANNOTATIONS = {
  fs_edit_patch: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
  fs_grep: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  fs_read_batch: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  proc_start: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  proc_tail: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  proc_stop: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
  proc_list: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  edit_and_check: { readOnlyHint: false, destructiveHint: true, openWorldHint: true }
};

export function createDevTools({ workspacePath, WORKSPACE }) {
  const jobs = new Map();
  const rgBin = resolveRgBinary();
  const logDir = resolveLogDir(WORKSPACE);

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

  async function handleFsEditPatch(args) {
    const file = workspacePath(args.path);
    const edits = Array.isArray(args.edits) ? args.edits : [];
    if (!edits.length) throw new Error('fs_edit_patch requires at least one edit');
    const dryRun = Boolean(args.dryRun);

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

  async function handleEditAndCheck(args) {
    const patches = Array.isArray(args.patches) ? args.patches : [];
    if (!patches.length) throw new Error('edit_and_check requires at least one patch');
    const rollbackOnFail = Boolean(args.rollbackOnFail);

    // Phase 1: validate every file's edits in memory before touching disk
    const staged = new Map(); // absPath -> { original, current, reports[] }
    for (let pIdx = 0; pIdx < patches.length; pIdx++) {
      const p = patches[pIdx] || {};
      const file = workspacePath(p.path);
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

    // Phase 2: write all changed files
    const modifiedFiles = [];
    for (const [file, entry] of staged.entries()) {
      if (entry.current !== entry.original) {
        await fsp.writeFile(file, entry.current, 'utf8');
        modifiedFiles.push(file);
      }
    }

    // Phase 3: run optional verification command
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
      '--glob=!build/**'
    ];
    if (path.resolve(target) === path.resolve(os.homedir())) {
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
        // rg exit code 1 = no matches; exit code 2 = partial errors (e.g. unreadable file/broken symlink)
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

    // Brief settle window to catch immediate startup failures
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
    proc_start: handleProcStart,
    proc_tail: handleProcTail,
    proc_stop: handleProcStop,
    proc_list: async () => handleProcList(),
    edit_and_check: handleEditAndCheck
  };

  return {
    has: name => Object.prototype.hasOwnProperty.call(handlers, name),
    call: (name, args) => handlers[name](args),
    runShellSmart,
    stopAll
  };
}
