// Multi-Tab Swarm Orchestrator for ChatCMD Bridge (v0.6.0):
// Coordinates a Lead tab + up to 3-4 independent Worker/Reviewer browser tabs (Gemini Task Mode / ChatGPT)
// with shared Blackboard (swarm_board), File Ownership Locks, Round Caps, and Wait/Follow-up messaging.
// Zero external dependencies. Node >= 20.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const MAX_SWARMS = 20;
const MAX_WORKERS_PER_SWARM = 4;
const DEFAULT_MAX_ROUNDS = 3;
const MAX_BOARD_POSTS = 100;
const MAX_BOARD_POST_CHARS = 24000;
const MAX_REPLY_CHARS = 32000;
const LOCK_IDLE_TTL_MS = 30 * 60 * 1000;

function normAbs(p) {
  const abs = path.resolve(String(p || ''));
  const missing = [];
  let cur = abs;
  while (true) {
    try {
      const real = fs.realpathSync(cur);
      const joined = missing.length ? path.join(real, ...missing.reverse()) : real;
      return joined.replace(/[\\/]+$/, '') || path.parse(joined).root || '/';
    } catch {
      const parent = path.dirname(cur);
      if (parent === cur) {
        return abs.replace(/[\\/]+$/, '') || path.parse(abs).root || '/';
      }
      missing.push(path.basename(cur));
      cur = parent;
    }
  }
}

function normUrl(u) {
  const s = String(u || '').trim();
  if (!s) return '';
  try {
    const parsed = new URL(s);
    return `${parsed.origin}${parsed.pathname}`.replace(/\/+$/, '').toLowerCase();
  } catch {
    return s.replace(/[?#].*$/, '').replace(/\/+$/, '').toLowerCase();
  }
}

function isSameOrInside(candidate, root) {
  return candidate === root || candidate.startsWith(root + path.sep);
}

export const SWARM_TOOL_DEFS = [
  {
    name: 'swarm_spawn',
    description:
      'Spawn an independent browser worker/reviewer tab (Gemini Neon/Helium Task Mode or ChatGPT) in a coordinated swarm. Supports file ownership locks (ownedPaths) to prevent concurrent edit collisions and automatic swarm context injection.',
    inputSchema: {
      type: 'object',
      properties: {
        swarmId: { type: 'string', description: 'Optional existing swarmId (auto-creates a new swarm if omitted).' },
        role: { type: 'string', description: 'Short role title, e.g. "Backend Worker", "Frontend Worker", "QA Reviewer".' },
        prompt: { type: 'string', description: 'Self-contained task instructions for the worker tab.' },
        provider: { type: 'string', enum: ['gemini', 'chatgpt'], description: 'Target AI web tab (default "gemini").' },
        mode: { type: 'string', enum: ['task', 'chat'], description: 'Gemini mode (default "task").' },
        model: { type: 'string', enum: ['neon', 'helium', 'carbon', 'auto'], description: 'Gemini model (default "neon").' },
        effort: { type: 'string', enum: ['low', 'medium', 'high'], description: 'Gemini thinking effort (default "high").' },
        ownedPaths: {
          type: 'array',
          items: { type: 'string' },
          maxItems: 20,
          description: 'Optional workspace files/directories exclusively owned by this worker for writes while active.'
        },
        maxRounds: { type: 'integer', minimum: 1, maximum: 5, description: 'Max follow-up rounds allowed for this worker (default 3).' }
      },
      required: ['role', 'prompt'],
      additionalProperties: false
    }
  },
  {
    name: 'swarm_send',
    description:
      'Send a follow-up message, review critique, or fix request directly to an existing swarm worker tab (enforces maxRounds to prevent infinite ping-pong).',
    inputSchema: {
      type: 'object',
      properties: {
        workerId: { type: 'string', description: 'Worker ID returned by swarm_spawn.' },
        message: { type: 'string', description: 'Follow-up prompt or feedback to inject into the worker tab.' }
      },
      required: ['workerId', 'message'],
      additionalProperties: false
    }
  },
  {
    name: 'swarm_status',
    description:
      'Check status, latest replies, conversation URLs, and owned file locks for a swarm or specific worker. Optionally wait up to 25000ms for running workers to finish.',
    inputSchema: {
      type: 'object',
      properties: {
        swarmId: { type: 'string', description: 'Swarm ID to inspect (omit to list all active swarms).' },
        workerId: { type: 'string', description: 'Optional specific worker ID to inspect.' },
        waitMs: { type: 'integer', minimum: 0, maximum: 25000, description: 'Optional milliseconds to wait for worker completion (default 0).' }
      },
      additionalProperties: false
    }
  },
  {
    name: 'swarm_board',
    description:
      'Shared Blackboard for a swarm: post or read API contracts, architecture notes, diffs, or QA review verdicts across Lead, Workers, and Reviewers.',
    inputSchema: {
      type: 'object',
      properties: {
        swarmId: { type: 'string', description: 'Swarm ID.' },
        action: { type: 'string', enum: ['post', 'read', 'clear'] },
        author: { type: 'string', description: 'Author label (e.g. "Lead", "Backend Worker", "QA Reviewer").' },
        tag: { type: 'string', description: 'Optional tag (e.g. "contract", "finding", "verdict:PASS", "verdict:NEEDS_FIX").' },
        content: { type: 'string', description: 'Message body (required for post).' },
        limit: { type: 'integer', minimum: 1, maximum: 100, description: 'Max recent posts to return on read (default 20).' }
      },
      required: ['swarmId', 'action'],
      additionalProperties: false
    }
  },
  {
    name: 'swarm_close',
    description:
      'Close a specific swarm worker or an entire swarm, releasing all file ownership locks and optionally closing the worker browser tabs.',
    inputSchema: {
      type: 'object',
      properties: {
        swarmId: { type: 'string', description: 'Swarm ID to close.' },
        workerId: { type: 'string', description: 'Optional single workerId to close instead of the entire swarm.' },
        closeTabs: { type: 'boolean', description: 'Close the browser tabs for closed workers (default true).' }
      },
      additionalProperties: false
    }
  }
];

export const SWARM_TOOL_ANNOTATIONS = {
  swarm_spawn: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
  swarm_send: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
  swarm_status: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  swarm_board: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  swarm_close: { readOnlyHint: false, destructiveHint: false, openWorldHint: false }
};

export function createSwarmManager({ workspacePath, broadcastAll, ensureEdgeAwake, getSubscriberCount, log = () => {} }) {
  const swarms = new Map(); // swarmId -> { swarmId, createdAt, leadUrl, workerIds: Set, board: [] }
  const workers = new Map(); // workerId -> worker object
  const waiters = []; // { matchFn, resolve, timer }

  function notifyWaiters() {
    for (let i = waiters.length - 1; i >= 0; i--) {
      const w = waiters[i];
      let matched = false;
      try {
        matched = Boolean(w.matchFn());
      } catch {
        matched = true;
      }
      if (matched) {
        clearTimeout(w.timer);
        waiters.splice(i, 1);
        w.resolve(true);
      }
    }
  }

  function pruneOldSwarms() {
    if (swarms.size <= MAX_SWARMS) return;
    const isSwarmActive = s => [...s.workerIds].some(id => {
      const w = workers.get(id);
      return w && (w.status === 'spawning' || w.status === 'running' || isLockActive(w));
    });
    const prunable = [...swarms.values()]
      .filter(s => !isSwarmActive(s))
      .sort((a, b) => a.createdAt - b.createdAt);
    let pruned = false;
    for (const s of prunable) {
      if (swarms.size <= MAX_SWARMS) break;
      for (const wid of s.workerIds) workers.delete(wid);
      swarms.delete(s.swarmId);
      pruned = true;
    }
    if (pruned) notifyWaiters();
  }

  function resolveOwnedPaths(rawPaths) {
    if (!Array.isArray(rawPaths) || !rawPaths.length) return [];
    const out = [];
    for (const raw of rawPaths.slice(0, 20)) {
      const abs = normAbs(workspacePath(String(raw)));
      if (!out.includes(abs)) out.push(abs);
    }
    return out;
  }

  function isLockActive(w) {
    if (!w || !w.ownedPaths.length) return false;
    if (w.status === 'closed' || w.status === 'error') return false;
    if (Date.now() - (w.updatedAt || w.createdAt || 0) > LOCK_IDLE_TTL_MS) return false;
    return true;
  }

  function checkOverlapWithActiveWorkers(candidatePaths, excludeWorkerId = null) {
    if (!candidatePaths.length) return null;
    for (const w of workers.values()) {
      if (excludeWorkerId && w.workerId === excludeWorkerId) continue;
      if (!isLockActive(w)) continue;
      for (const p of candidatePaths) {
        for (const existing of w.ownedPaths) {
          if (isSameOrInside(p, existing) || isSameOrInside(existing, p)) {
            return { conflictPath: p, ownerWorkerId: w.workerId, ownerRole: w.role, ownerSwarmId: w.swarmId };
          }
        }
      }
    }
    return null;
  }

  function assertFileWriteAllowed(callerConversationUrl, absFilePath, callerRouteKey = null) {
    const target = normAbs(absFilePath);
    const callerUrl = normUrl(callerConversationUrl);
    const callerKey = String(callerRouteKey || '').trim();
    for (const w of workers.values()) {
      if (!isLockActive(w)) continue;
      const matched = w.ownedPaths.some(owned => isSameOrInside(target, owned));
      if (!matched) continue;
      // Allow the owning worker itself via deterministic routeKey=workerId (immune to pinned tabs!)
      if (callerKey && callerKey === w.workerId) continue;
      // Allow the owning worker itself via normalized conversationUrl
      if (callerUrl && w.conversationUrl && callerUrl === normUrl(w.conversationUrl)) continue;
      // Allow Lead tab only if worker is no longer actively running/spawning
      const swarm = swarms.get(w.swarmId);
      if (callerUrl && swarm?.leadUrl && callerUrl === normUrl(swarm.leadUrl) && w.status !== 'running' && w.status !== 'spawning') {
        continue;
      }
      throw new Error(
        `file_locked_by_swarm_worker: "${target}" is exclusively owned by active worker ${w.workerId} (${w.role}, status=${w.status}). Close the worker or coordinate via swarm_board.`
      );
    }
  }

  function buildWorkerPrompt(worker, rawPrompt) {
    const scopeLine = worker.ownedPaths.length
      ? `Owned write paths (ONLY modify files inside these paths using fs_edit_patch/edit_and_check/fs_write_text, never shell redirection): ${worker.ownedPaths.join(', ')}`
      : `Owned write paths: READ-ONLY / advisory unless explicitly coordinated via swarm_board.`;
    const prefix = worker.provider === 'gemini' ? '@Chatcmd\n' : '';
    return (
      `${prefix}[SWARM CONTEXT]\n` +
      `Swarm ID: ${worker.swarmId} | Worker ID: ${worker.workerId} | Role: ${worker.role} | Round: 1/${worker.maxRounds}\n` +
      `${scopeLine}\n` +
      `CRITICAL ROUTING: Pass routeKey="${worker.workerId}" on EVERY @Chatcmd tool call (do NOT call activity_connect) so your file ownership locks resolve deterministically. Read/post shared contracts or verdicts via swarm_board(swarmId="${worker.swarmId}", routeKey="${worker.workerId}"). Keep your final response concise and actionable.\n` +
      `[/SWARM CONTEXT]\n\n` +
      rawPrompt
    );
  }

  function workerSummary(w) {
    return {
      workerId: w.workerId,
      swarmId: w.swarmId,
      role: w.role,
      provider: w.provider,
      mode: w.mode,
      model: w.model,
      effort: w.effort,
      status: w.status,
      round: w.round,
      maxRounds: w.maxRounds,
      tabId: w.tabId,
      conversationUrl: w.conversationUrl,
      ownedPaths: w.ownedPaths,
      stage: w.stage,
      error: w.error,
      updatedAt: new Date(w.updatedAt).toISOString(),
      latestReply: w.latestReply
    };
  }

  async function ensureExtensionReady() {
    if (typeof getSubscriberCount === 'function' && getSubscriberCount() === 0 && typeof ensureEdgeAwake === 'function') {
      await ensureEdgeAwake(15000);
    }
    if (typeof getSubscriberCount === 'function' && getSubscriberCount() === 0) {
      throw new Error('swarm: browser extension is not connected (wsSubscribers=0)');
    }
  }

  async function handleSwarmSpawn(args, ctx = {}) {
    const role = String(args.role || '').trim().slice(0, 80);
    const prompt = String(args.prompt || '').trim();
    if (!role || !prompt) throw new Error('swarm_spawn requires role and prompt');

    const swarmId = String(args.swarmId || '').trim() || `sw_${Date.now().toString(36)}_${crypto.randomBytes(2).toString('hex')}`;
    let swarm = swarms.get(swarmId);
    if (!swarm) {
      swarm = {
        swarmId,
        createdAt: Date.now(),
        leadUrl: ctx.leadConversationUrl || null,
        workerIds: new Set(),
        board: [],
        nextPostId: 1
      };
      swarms.set(swarmId, swarm);
      pruneOldSwarms();
    } else if (!swarm.leadUrl && ctx.leadConversationUrl) {
      swarm.leadUrl = ctx.leadConversationUrl;
    }

    const activeCount = [...swarm.workerIds].filter(id => {
      const w = workers.get(id);
      return w && w.status !== 'closed';
    }).length;
    if (activeCount >= MAX_WORKERS_PER_SWARM) {
      throw new Error(`swarm ${swarmId} reached max ${MAX_WORKERS_PER_SWARM} active workers; close finished workers first`);
    }

    const ownedPaths = resolveOwnedPaths(args.ownedPaths);
    const overlap = checkOverlapWithActiveWorkers(ownedPaths);
    if (overlap) {
      throw new Error(
        `ownedPaths conflict: "${overlap.conflictPath}" overlaps with active worker ${overlap.ownerWorkerId} (${overlap.ownerRole})`
      );
    }

    const workerId = `w_${Date.now().toString(36)}_${crypto.randomBytes(2).toString('hex')}`;
    const provider = args.provider === 'chatgpt' ? 'chatgpt' : 'gemini';
    const mode = args.mode === 'chat' ? 'chat' : 'task';
    const model = ['neon', 'helium', 'carbon', 'auto'].includes(args.model) ? args.model : 'neon';
    const effort = ['low', 'medium', 'high'].includes(args.effort) ? args.effort : 'high';
    const maxRounds = Math.min(Math.max(Number(args.maxRounds) || DEFAULT_MAX_ROUNDS, 1), 5);

    // Reserve worker slot & locks synchronously BEFORE awaiting ensureExtensionReady (prevents TOCTOU race)
    const worker = {
      workerId,
      swarmId,
      role,
      provider,
      mode,
      model,
      effort,
      ownedPaths,
      maxRounds,
      round: 1,
      status: 'spawning',
      stage: 'dispatched',
      error: null,
      tabId: null,
      conversationUrl: null,
      latestReply: '',
      history: [],
      createdAt: Date.now(),
      updatedAt: Date.now()
    };
    workers.set(workerId, worker);
    swarm.workerIds.add(workerId);

    try {
      await ensureExtensionReady();
    } catch (err) {
      workers.delete(workerId);
      swarm.workerIds.delete(workerId);
      throw err;
    }

    const jobId = `swarm-${workerId}-r1`;
    const fullPrompt = buildWorkerPrompt(worker, prompt);

    broadcastAll({
      type: 'swarm.spawn',
      job: {
        jobId,
        swarmId,
        workerId,
        role,
        provider,
        mode,
        model,
        effort,
        content: fullPrompt,
        createdAt: Date.now()
      }
    });
    log({ event: 'swarm.spawn', swarmId, workerId, role, provider, mode, model, effort, ownedPathsCount: ownedPaths.length });

    return {
      ok: true,
      swarmId,
      workerId,
      jobId,
      role,
      provider,
      mode,
      model,
      effort,
      ownedPaths,
      status: worker.status
    };
  }

  async function handleSwarmSend(args) {
    const workerId = String(args.workerId || '').trim();
    const message = String(args.message || '').trim();
    if (!workerId || !message) throw new Error('swarm_send requires workerId and message');
    const worker = workers.get(workerId);
    if (!worker) throw new Error(`unknown workerId: ${workerId}`);
    if (worker.status === 'closed') throw new Error(`worker ${workerId} is closed`);
    if (worker.status === 'spawning' || worker.status === 'running') {
      throw new Error(`worker ${workerId} is currently ${worker.status}; wait for completion via swarm_status before sending follow-up`);
    }
    if (worker.round >= worker.maxRounds) {
      throw new Error(`worker ${workerId} reached maxRounds (${worker.maxRounds}); review output or spawn a fresh worker`);
    }
    // Re-check ownedPaths overlap if worker lock previously expired or errored
    if (worker.ownedPaths.length && !isLockActive(worker)) {
      const overlap = checkOverlapWithActiveWorkers(worker.ownedPaths, worker.workerId);
      if (overlap) {
        throw new Error(
          `ownedPaths conflict on reactivate: "${overlap.conflictPath}" is now owned by ${overlap.ownerWorkerId} (${overlap.ownerRole})`
        );
      }
    }

    // Reserve next round synchronously BEFORE awaiting ensureExtensionReady
    const prevState = {
      round: worker.round,
      status: worker.status,
      stage: worker.stage,
      error: worker.error,
      updatedAt: worker.updatedAt
    };
    worker.round += 1;
    worker.status = 'running';
    worker.stage = `round_${worker.round}_dispatched`;
    worker.error = null;
    worker.updatedAt = Date.now();

    try {
      await ensureExtensionReady();
    } catch (err) {
      Object.assign(worker, prevState);
      throw err;
    }

    if (worker.status === 'closed') {
      throw new Error(`worker ${workerId} was closed while preparing follow-up`);
    }

    const jobId = `swarm-${workerId}-r${worker.round}`;
    const prefixed = `[SWARM ROUND ${worker.round}/${worker.maxRounds} | Swarm ${worker.swarmId} | Worker ${workerId}]\n\n${message}`;

    broadcastAll({
      type: 'swarm.send',
      job: {
        jobId,
        swarmId: worker.swarmId,
        workerId,
        tabId: worker.tabId,
        conversationUrl: worker.conversationUrl,
        provider: worker.provider,
        content: prefixed,
        createdAt: Date.now()
      }
    });
    log({ event: 'swarm.send', swarmId: worker.swarmId, workerId, round: worker.round, chars: message.length });

    return {
      ok: true,
      swarmId: worker.swarmId,
      workerId,
      jobId,
      round: worker.round,
      maxRounds: worker.maxRounds,
      status: worker.status
    };
  }

  async function handleSwarmStatus(args = {}) {
    const swarmId = args.swarmId ? String(args.swarmId).trim() : null;
    const workerId = args.workerId ? String(args.workerId).trim() : null;
    const waitMs = Math.min(Math.max(Number(args.waitMs) || 0, 0), 25000);

    const isDone = () => {
      if (workerId) {
        const w = workers.get(workerId);
        return !w || ['done', 'error', 'closed'].includes(w.status);
      }
      if (swarmId) {
        const s = swarms.get(swarmId);
        if (!s || s.workerIds.size === 0) return true;
        return [...s.workerIds].every(id => {
          const w = workers.get(id);
          return !w || ['done', 'error', 'closed'].includes(w.status);
        });
      }
      return true;
    };

    if (waitMs > 0 && !isDone()) {
      await new Promise(resolve => {
        const timer = setTimeout(() => {
          const idx = waiters.findIndex(x => x.resolve === resolve);
          if (idx !== -1) waiters.splice(idx, 1);
          resolve(false);
        }, waitMs);
        waiters.push({ matchFn: isDone, resolve, timer });
      });
    }

    if (workerId) {
      const w = workers.get(workerId);
      if (!w) throw new Error(`unknown workerId: ${workerId}`);
      return { worker: workerSummary(w) };
    }

    if (swarmId) {
      const s = swarms.get(swarmId);
      if (!s) throw new Error(`unknown swarmId: ${swarmId}`);
      const list = [...s.workerIds].map(id => workers.get(id)).filter(Boolean).map(workerSummary);
      return {
        swarmId: s.swarmId,
        workerCount: list.length,
        allSettled: list.every(w => ['done', 'error', 'closed'].includes(w.status)),
        boardPosts: s.board.length,
        workers: list
      };
    }

    const all = [...swarms.values()].map(s => ({
      swarmId: s.swarmId,
      createdAt: new Date(s.createdAt).toISOString(),
      boardPosts: s.board.length,
      workers: [...s.workerIds].map(id => workers.get(id)).filter(Boolean).map(w => ({
        workerId: w.workerId,
        role: w.role,
        status: w.status,
        round: w.round,
        ownedPaths: w.ownedPaths
      }))
    }));
    return { count: all.length, swarms: all };
  }

  function handleSwarmBoard(args) {
    const swarmId = String(args.swarmId || '').trim();
    const action = String(args.action || '');
    if (!swarmId) throw new Error('swarm_board requires swarmId');
    let swarm = swarms.get(swarmId);
    if (!swarm) {
      if (action === 'read') return { swarmId, count: 0, posts: [] };
      swarm = { swarmId, createdAt: Date.now(), leadUrl: null, workerIds: new Set(), board: [], nextPostId: 1 };
      swarms.set(swarmId, swarm);
      pruneOldSwarms();
    }

    if (action === 'post') {
      const content = String(args.content || '').trim();
      if (!content) throw new Error('swarm_board post requires content');
      const post = {
        id: swarm.nextPostId++,
        at: new Date().toISOString(),
        author: String(args.author || 'anonymous').slice(0, 80),
        tag: args.tag ? String(args.tag).slice(0, 60) : null,
        content: content.slice(0, MAX_BOARD_POST_CHARS)
      };
      swarm.board.push(post);
      if (swarm.board.length > MAX_BOARD_POSTS) swarm.board.shift();
      return { ok: true, swarmId, postId: post.id, totalPosts: swarm.board.length };
    }

    if (action === 'read') {
      const limit = Math.min(Math.max(Number(args.limit) || 20, 1), 100);
      const tagFilter = args.tag ? String(args.tag).trim() : '';
      const filtered = tagFilter ? swarm.board.filter(p => p.tag === tagFilter) : swarm.board;
      const posts = filtered.slice(-limit);
      return { swarmId, totalPosts: swarm.board.length, count: posts.length, posts };
    }

    if (action === 'clear') {
      const cleared = swarm.board.length;
      swarm.board = [];
      return { ok: true, swarmId, cleared };
    }

    throw new Error(`unknown swarm_board action: ${action}`);
  }

  function handleSwarmClose(args = {}) {
    const closeTabs = args.closeTabs !== false;
    const workerId = args.workerId ? String(args.workerId).trim() : null;
    const swarmId = args.swarmId ? String(args.swarmId).trim() : null;
    const toClose = [];

    if (workerId) {
      const w = workers.get(workerId);
      if (!w) throw new Error(`unknown workerId: ${workerId}`);
      toClose.push(w);
    } else if (swarmId) {
      const s = swarms.get(swarmId);
      if (!s) throw new Error(`unknown swarmId: ${swarmId}`);
      for (const id of s.workerIds) {
        const w = workers.get(id);
        if (w && w.status !== 'closed') toClose.push(w);
      }
    } else {
      throw new Error('swarm_close requires swarmId or workerId');
    }

    const tabIds = [];
    for (const w of toClose) {
      w.status = 'closed';
      w.stage = 'closed';
      w.ownedPaths = [];
      w.updatedAt = Date.now();
      if (closeTabs && typeof w.tabId === 'number') tabIds.push(w.tabId);
    }

    if (tabIds.length) {
      broadcastAll({ type: 'swarm.close', tabIds });
    }
    notifyWaiters();
    log({ event: 'swarm.close', swarmId, workerId, closedCount: toClose.length, closedTabs: tabIds.length });

    return {
      ok: true,
      closedCount: toClose.length,
      closedWorkerIds: toClose.map(w => w.workerId),
      closedTabs: tabIds.length
    };
  }

  function onExtensionEvent(body = {}) {
    const workerId = String(body.workerId || '').trim();
    const w = workers.get(workerId);
    if (!w) return { ok: false, error: 'unknown_worker' };
    if (w.status === 'closed') return { ok: false, error: 'worker_closed' };
    if (typeof body.tabId === 'number') w.tabId = body.tabId;
    if (body.conversationUrl) w.conversationUrl = String(body.conversationUrl).slice(0, 500);
    if (body.stage) w.stage = String(body.stage).slice(0, 120);
    if (body.status && ['spawning', 'running', 'done', 'error', 'closed'].includes(body.status)) {
      w.status = body.status;
    }
    if (body.error) {
      w.error = String(body.error).slice(0, 1000);
      w.status = 'error';
    }
    w.updatedAt = Date.now();
    notifyWaiters();
    return { ok: true, workerId, status: w.status };
  }

  function onWorkerReply(jobId, body = {}) {
    // jobId format: swarm-<workerId>-r<round>
    const m = String(jobId || '').match(/^swarm-(w_[a-z0-9_]+)-r(\d+)$/i);
    if (!m) return { ok: false, error: 'invalid_swarm_job_id' };
    const workerId = m[1];
    const round = Number(m[2]);
    const w = workers.get(workerId);
    if (!w) return { ok: false, error: 'unknown_worker' };
    if (w.status === 'closed') return { ok: false, error: 'worker_closed' };
    if (round < w.round) return { ok: false, error: 'stale_round', currentRound: w.round };
    if (round > w.round) return { ok: false, error: 'future_round', currentRound: w.round };

    const content = String(body?.content || '').trim().slice(0, MAX_REPLY_CHARS);
    if (body?.conversationUrl) w.conversationUrl = String(body.conversationUrl).slice(0, 500);
    w.latestReply = content;
    w.status = 'done';
    w.stage = `round_${round}_done`;
    w.updatedAt = Date.now();
    const existingIdx = w.history.findIndex(h => h.round === round);
    const entry = { round, at: new Date().toISOString(), replyChars: content.length };
    if (existingIdx !== -1) w.history[existingIdx] = entry;
    else w.history.push(entry);
    notifyWaiters();
    log({ event: 'swarm.reply', swarmId: w.swarmId, workerId, round, chars: content.length });
    return { ok: true, swarm: true, workerId, round };
  }

  function shutdown() {
    while (waiters.length) {
      const w = waiters.pop();
      clearTimeout(w.timer);
      w.resolve(false);
    }
  }

  const handlers = {
    swarm_spawn: handleSwarmSpawn,
    swarm_send: handleSwarmSend,
    swarm_status: handleSwarmStatus,
    swarm_board: async (args) => handleSwarmBoard(args),
    swarm_close: async (args) => handleSwarmClose(args)
  };

  return {
    has: name => Object.prototype.hasOwnProperty.call(handlers, name),
    call: (name, args, ctx) => handlers[name](args, ctx),
    assertFileWriteAllowed,
    onExtensionEvent,
    onWorkerReply,
    shutdown
  };
}
