// Minimal ChatCMD-style bridge: MCP over HTTP + activity API + WebSocket stream.
// No dependencies. Node >= 20.
//
//   node server.mjs
//
// Env:
//   PORT=9998  MCP_TOKEN=...  WORKSPACE=...  REQUIRE_APPROVAL=1
//
// Endpoints:
//   POST /mcp/<token>                 MCP JSON-RPC (streamable HTTP)
//   GET  /api/activity/v1/capabilities
//   GET  /api/activity/v1/pending-bind
//   POST /api/activity/v1/pending-bind  { conversationUrl, code }
//   GET  /api/activity/v1/conversations/:id/events?after=&limit=
//   POST /api/activity/v1/messages      { conversationId, content }
//   WS   /api/activity/v1/stream        { type:"subscribe", conversationUrl, after }
//   GET  /activity?conversation=<id>    tiny operator UI

import dns from 'node:dns';
import net from 'node:net';
import http from 'node:http';
try { dns.setDefaultResultOrder('ipv4first'); } catch {}
try { net.setDefaultAutoSelectFamily?.(false); } catch {}
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { exec, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createCuaClient, CuaError } from './cua.mjs';
import { createResearchTools, RESEARCH_TOOL_DEFS, RESEARCH_TOOL_ANNOTATIONS } from './research.mjs';
import { createDevTools, DEVTOOLS_TOOL_DEFS, DEVTOOLS_TOOL_ANNOTATIONS, resolveSafeWorkspacePath, readImageIfSupported } from './devtools.mjs';
import { createSwarmManager, SWARM_TOOL_DEFS, SWARM_TOOL_ANNOTATIONS } from './swarm.mjs';
import { createTelegramBridge } from './telegram.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 9998);
const WORKSPACE = path.resolve(process.env.WORKSPACE || HERE);
const TOKEN_FILE = path.join(HERE, '.token');
// STATE_FILE / LOG_FILE can be redirected so tests never touch the live bindings.
const STATE_FILE = path.resolve(process.env.STATE_FILE || path.join(HERE, 'state.json'));
const LOG_FILE = path.resolve(process.env.LOG_FILE || path.join(HERE, 'server.log'));
const MCP_TOKEN = process.env.MCP_TOKEN || loadOrCreateToken();
const PROTOCOL_FALLBACK = '2025-06-18';
// Adopt a known conversation for a fresh MCP session (reload/reconnect). The
// extension announces which tab is active; adoption follows that URL. Without a
// fresh announcement we fall back to the old "exactly one conversation" rule.
const AUTO_ADOPT = process.env.AUTO_ADOPT !== '0';
const MULTI_ANNOUNCE = process.env.MULTI_ANNOUNCE !== '0';
const SLOT_ROUTE = process.env.SLOT_ROUTE !== '0';
const ROUTE_KEY = process.env.ROUTE_KEY !== '0';
const TASK_MODE_UNLIMITED_TOOLS = process.env.TASK_MODE_UNLIMITED_TOOLS !== '0';
const ACTIVE_TTL_MS = Number(process.env.ACTIVE_TTL_MS || 120000);
const DEFAULT_CONTINUOUS = process.env.DEFAULT_CONTINUOUS !== '0';
const MAX_SESSIONS = Number(process.env.MAX_SESSIONS || 200);
const SESSION_TTL_MS = Number(process.env.SESSION_TTL_MS || 30 * 60 * 1000);
const MAX_EVENTS_PER_CONV = Number(process.env.MAX_EVENTS_PER_CONV || 100);
const SAVE_DEBOUNCE_MS = Number(process.env.SAVE_DEBOUNCE_MS || 2000);
const CONV_IDLE_PRUNE_MS = Number(process.env.CONV_IDLE_PRUNE_MS || 7 * 24 * 60 * 60 * 1000);
// Last-resort adoption when no tab announced itself: the newest verified chat
// wins only if it was used within ADOPT_RECENT_MS and every other chat of that
// provider has been idle for ADOPT_QUIET_MS. Stops a single stale chat from
// bricking a live turn when there are several conversations.
const ADOPT_RECENT_MS = Number(process.env.ADOPT_RECENT_MS || 30 * 60 * 1000);
const ADOPT_QUIET_MS = Number(process.env.ADOPT_QUIET_MS || 20000);
// One fixed code baked into the extension popup. A single click binds + verifies
// the visible conversation without a model round-trip.
const FIXED_PAIR_CODE = String(process.env.FIXED_PAIR_CODE || '5471A96D').toUpperCase();
// Keepalive cadence for long-running tool calls. Proxies kill idle connections;
// cloudflared drops after ~100 s of silence, and agent_continuous_wait can hang
// for 120 s, so the stream must emit something well before that.
const HEARTBEAT_MS = Number(process.env.HEARTBEAT_MS || 10000);
const LOG_MAX_BYTES = Number(process.env.LOG_MAX_BYTES || 5 * 1024 * 1024);
// CUA driver: the bundled cua-driver.exe speaks MCP over stdio. The original app
// keeps it as a persistent child and re-exposes four tools; we do the same.
// Set CUA=0 to hide the CUA tools entirely, or CUA_DRIVER_BIN to point elsewhere.
const CUA_ENABLED = process.env.CUA !== '0';
const KEEP_AWAKE = process.env.KEEP_AWAKE !== '0';
const KEEP_AWAKE_WHAT = String(process.env.KEEP_AWAKE_WHAT || 'sleep:idle:handle-lid-switch').trim();
const cua = CUA_ENABLED ? createCuaClient({ log: entry => logLine(entry) }) : null;
const research = createResearchTools({ here: HERE, workspace: WORKSPACE, log: entry => logLine(entry) });
const devtools = createDevTools({ workspacePath, WORKSPACE, homeDir: os.homedir(), bridgeServerDir: HERE });
const swarm = createSwarmManager({
  workspacePath,
  broadcastAll: msg => broadcastAll(msg),
  ensureEdgeAwake: ms => ensureEdgeAwake(ms),
  getSubscriberCount: () => subscribers.size,
  log: entry => logLine(entry)
});

function loadOrCreateToken() {
  try {
    const t = fs.readFileSync(TOKEN_FILE, 'utf8').trim();
    if (t.length >= 16) return t;
  } catch {}
  const t = crypto.randomBytes(24).toString('base64url');
  fs.writeFileSync(TOKEN_FILE, t, { mode: 0o600 });
  return t;
}

// ---------------------------------------------------------------- state

/** sessionId -> { id, createdAt, conversationUrl?, verified, verificationId, toolApprovals:Set } */
const sessions = new Map();
/** pairCode -> { code, sessionId, createdAt, expiresAt } */
const pairCodes = new Map();
/** conversationId -> conversation */
const conversations = new Map();
const pulseReplies = new Map();
let lastEdgeWakeAt = 0;

async function ensureEdgeAwake(maxWaitMs = 15000) {
  if (subscribers.size > 0) return true;
  const now = Date.now();
  if (now - lastEdgeWakeAt > 5000) {
    lastEdgeWakeAt = now;
    try {
      const child = spawn('bash', ['/home/huyhoang/projectcore-pulse/wake-edge-bg.sh'], {
        detached: true,
        stdio: 'ignore',
        env: {
          ...process.env,
          DISPLAY: process.env.DISPLAY || ':0',
          DBUS_SESSION_BUS_ADDRESS: process.env.DBUS_SESSION_BUS_ADDRESS || 'unix:path=/run/user/1000/bus',
          FORCE_WAKE: '1'
        }
      });
      child.unref();
      logLine({ event: 'edge.auto_wake_triggered' });
    } catch (e) {
      logLine({ event: 'edge.auto_wake_error', error: String(e?.message || e) });
    }
  }
  const deadline = Date.now() + maxWaitMs;
  while (Date.now() < deadline) {
    if (subscribers.size > 0) return true;
    await new Promise(r => setTimeout(r, 250));
  }
  return subscribers.size > 0;
} // jobId -> { status, content, conversationUrl, createdAt, repliedAt }
/** conversationUrl -> conversationId */
const urlToConversation = new Map();
/** provider -> Map<url, at> (multi-tab live announces from extension) */
const activeTabs = new Map();
/** provider -> conversationId pinned by user from panel */
const pinnedConversations = new Map();
/** slot (e.g. "1", "gemini-task-1") -> conversationId */
const slotRoutes = new Map();
/** short routeKey (12 chars) -> conversationId */
const routeKeyToConversation = new Map();
const SLOT_NAME_RE = /^[A-Za-z0-9_-]{1,32}$/;

function generateRouteKey() {
  let key;
  do {
    key = BigInt('0x' + crypto.randomBytes(8).toString('hex')).toString(36).slice(0, 12).padEnd(12, '0');
  } while (routeKeyToConversation.has(key));
  return key;
}

function slotsForConversation(convId) {
  const out = [];
  for (const [slot, cid] of slotRoutes) {
    if (cid === convId) out.push(slot);
  }
  return out.sort();
}

function touchSession(session) {
  if (!session) return;
  session.lastUsedAt = Date.now();
  if (sessions.has(session.id)) {
    sessions.delete(session.id);
    sessions.set(session.id, session);
  }
}

function pruneSessions(now = Date.now()) {
  for (const [sid, s] of sessions) {
    const last = s.lastUsedAt || s.createdAt || 0;
    if (now - last > SESSION_TTL_MS && !s.slot) {
      sessions.delete(sid);
    }
  }
  while (sessions.size > MAX_SESSIONS) {
    const oldestKey = sessions.keys().next().value;
    if (!oldestKey) break;
    sessions.delete(oldestKey);
  }
}
/** WebSocket subscribers */
const subscribers = new Set();
/** one-time 64-hex tickets (widget flow) -> { sessionId, expiresAt } */
const bindTickets = new Map();
/** pending tool approvals: approvalId -> {name, resolve} */
const approvals = new Map();

let eventSeq = 0;

const CHATGPT_URL_RE = /^(https:\/\/chatgpt\.com\/c\/[0-9a-f-]{36})\/?(?:[?#].*)?$/i;
const GEMINI_URL_RE = /^https:\/\/gemini\.google\.com\/(?:u\/\d+\/)?(app|gem|g)\/([A-Za-z0-9_-]{6,})\/?(?:[?#].*)?$/i;

function normalizeConversationUrl(value) {
  if (typeof value !== 'string') return null;
  const raw = value.trim().replace(/^[<]+|[>]+$/g, '');
  const cg = raw.match(CHATGPT_URL_RE);
  if (cg) return cg[1];
  const gm = raw.match(GEMINI_URL_RE);
  if (gm) return `https://gemini.google.com/${gm[1].toLowerCase()}/${gm[2]}`;
  return null;
}

function providerFromUrl(url) {
  const norm = normalizeConversationUrl(url);
  if (!norm) return null;
  if (norm.startsWith('https://chatgpt.com/')) return 'chatgpt';
  if (norm.startsWith('https://gemini.google.com/')) return 'gemini';
  return null;
}

// Google sends User-Agent: Google on every MCP JSON-RPC request.
function providerFromRequest(req) {
  return /\bGoogle\b/i.test(String(req.headers['user-agent'] || '')) ? 'gemini' : 'chatgpt';
}

function findConversationByVerificationId(verificationId) {
  if (!verificationId) return null;
  for (const conv of conversations.values()) {
    if (conv.verificationId === verificationId) return conv;
  }
  return null;
}

function conversationFor(session) {
  if (session.conversationUrl) {
    const id = urlToConversation.get(session.conversationUrl);
    if (id) return conversations.get(id);
  }
  return null;
}

function cleanConversationTitle(raw) {
  let t = String(raw || '').replace(/\s+/g, ' ').trim();
  t = t.replace(/\s*[-|–—]\s*(Google\s+)?Gemini$/i, '').replace(/\s*[-|–—]\s*ChatGPT$/i, '').trim();
  if (!t || /^(Google\s+Gemini|Gemini|ChatGPT|New\s+chat)$/i.test(t)) return '';
  return t.slice(0, 120);
}

function ensureConversation(url) {
  let id = urlToConversation.get(url);
  if (id) return conversations.get(id);
  id = crypto.randomUUID();
  const routeKey = generateRouteKey();
  const conv = {
    id,
    url,
    routeKey,
    tabTitle: null,
    customTitle: null,
    createdAt: Date.now(),
    verified: false,
    verificationId: crypto.randomUUID(),
    continuous: DEFAULT_CONTINUOUS,
    continuousExplicit: false,
    turnToolStreak: 0,
    turnStartedAt: 0,
    events: [],
    queue: [],
    waiters: [],
    lastSeenAt: Date.now()
  };
  conversations.set(id, conv);
  urlToConversation.set(url, id);
  routeKeyToConversation.set(routeKey, id);
  return conv;
}

// Event shape matches what the original extension renders (journal-rows.js):
//   { id, sequence, kind: "tool"|"progress", title, taskId, at, payload }
// payload.status is one of started | pending_approval | succeeded | failed |
// stopped | interrupted | stop_requested. `payload.event` keeps the fine-grained
// server-side name (bound, paired, wait.question, ...) for our own consumers.
function journal(conv, event, payload = {}) {
  const isTool = typeof payload.tool === 'string' && payload.tool.length > 0;
  conv.taskId ||= `task-root-${conv.id}`;
  const record = {
    id: crypto.randomUUID(),
    sequence: ++eventSeq,
    kind: isTool ? 'tool' : 'progress',
    title: payload.title || payload.message || payload.question || payload.preview || payload.tool || event,
    taskId: conv.taskId,
    at: Date.now(),
    payload: { event, ...payload }
  };
  conv.events.push(record);
  const ramCap = Math.max(MAX_EVENTS_PER_CONV * 2, 400);
  if (conv.events.length > ramCap) conv.events.splice(0, conv.events.length - ramCap);
  conv.lastSeenAt = Date.now();
  broadcast(conv.id, record);
  scheduleSave();
  return record;
}

function newPairCode(session) {
  for (const [code, entry] of pairCodes) {
    if (entry.expiresAt < Date.now()) pairCodes.delete(code);
  }
  let code;
  do code = crypto.randomBytes(4).toString('hex').toUpperCase();
  while (pairCodes.has(code));
  pairCodes.set(code, {
    code,
    sessionId: session.id,
    createdAt: Date.now(),
    expiresAt: Date.now() + 15 * 60 * 1000
  });
  return code;
}

function bindSession(session, conversationUrl) {
  if (session.conversationUrl && session.conversationUrl !== conversationUrl) {
    throw new Error('provider scope is already bound to another conversation');
  }
  session.conversationUrl = conversationUrl;
  session.provider = providerFromUrl(conversationUrl) || session.provider || 'chatgpt';
  const conv = ensureConversation(conversationUrl);
  session.verificationId = conv.verificationId;
  journal(conv, 'bound', { conversationUrl, provider: session.provider });
  return conv;
}

function recordActiveTab(provider, url, now = Date.now()) {
  if (!provider || !url) return;
  let map = activeTabs.get(provider);
  if (!(map instanceof Map) || !MULTI_ANNOUNCE) {
    map = new Map();
    activeTabs.set(provider, map);
  }
  map.set(url, now);
  // Prune stale entries for this provider
  for (const [u, at] of map) {
    if (now - at > ACTIVE_TTL_MS) map.delete(u);
  }
}

function liveAnnounces(provider, now = Date.now()) {
  let map = activeTabs.get(provider);
  if (!map) return [];
  if (!(map instanceof Map)) {
    const fixed = new Map();
    if (map.url && typeof map.at === 'number') fixed.set(map.url, map.at);
    activeTabs.set(provider, fixed);
    map = fixed;
  }
  const live = [];
  for (const [url, at] of map) {
    if (now - at > ACTIVE_TTL_MS) {
      map.delete(url);
      continue;
    }
    live.push({ url, at, ageMs: now - at });
  }
  live.sort((a, b) => b.at - a.at);
  return live;
}

function activeEntry(provider, now = Date.now()) {
  const live = liveAnnounces(provider, now);
  return live.length ? live[0] : null;
}

function buildCandidates(provider, now = Date.now()) {
  const live = liveAnnounces(provider, now);
  const liveMap = new Map(live.map(e => [e.url, e.ageMs]));
  const seenUrls = new Set();
  const list = [];

  for (const c of conversations.values()) {
    const p = providerFromUrl(c.url);
    if (provider && p !== provider) continue;
    seenUrls.add(c.url);
    list.push({
      conversationId: c.id,
      conversationUrl: c.url,
      routeKey: c.routeKey || null,
      slots: slotsForConversation(c.id),
      verified: Boolean(c.verified),
      pinned: p ? pinnedConversations.get(p) === c.id : false,
      continuous: Boolean(c.continuous),
      live: liveMap.has(c.url),
      liveAgeMs: liveMap.has(c.url) ? liveMap.get(c.url) : null,
      lastSeenAt: c.lastSeenAt || c.createdAt || 0
    });
  }
  for (const e of live) {
    if (seenUrls.has(e.url)) continue;
    list.push({
      conversationId: null,
      conversationUrl: e.url,
      routeKey: null,
      slots: [],
      verified: false,
      pinned: false,
      continuous: DEFAULT_CONTINUOUS,
      live: true,
      liveAgeMs: e.ageMs,
      lastSeenAt: e.at
    });
  }
  list.sort((a, b) => Number(b.live) - Number(a.live) || (b.lastSeenAt - a.lastSeenAt));
  return list.slice(0, 12);
}

// Deterministic multi-chat conversation resolver (fail-closed on ambiguity).
// Strict precedence:
//   1. slot-path (/mcp/<token>/s/<slot>) -> 100% deterministic
//   2. routeKey or explicit conversationUrl in tool args -> 100% deterministic
//   3. sticky (session already bound)
//   4. pinned (checked BEFORE AUTO_ADOPT gate so AUTO_ADOPT=0 = pinned-only!)
//   5. [AUTO_ADOPT gate]
//   6. liveAnnounces(provider): 1 live -> bind; >=2 live -> FAIL-CLOSED ambiguous-live
//   7. single conversation for provider -> single-fallback
//   8. recent verified (fresh & quiet) -> recent-verified
//   9. null (fail-closed with candidates[] + hint)
function resolveSessionConversation(session, args = {}) {
  const provider = session.provider || 'chatgpt';
  const now = Date.now();
  touchSession(session);

  const finish = (conv, source, reason = null) => {
    if (conv) {
      session.conversationUrl = conv.url;
      session.provider = providerFromUrl(conv.url) || provider;
      session.verificationId = conv.verificationId;
      session.lastSource = source;
      session.lastDecisionAt = now;
      logLine({
        event: 'session.resolve',
        sessionId: session.id,
        conversationId: conv.id,
        provider: session.provider,
        slot: session.slot || null,
        source
      });
      return { conv, source, reason: null, candidates: [] };
    }
    session.lastSource = 'failed';
    session.lastDecisionAt = now;
    const candidates = buildCandidates(provider, now);
    logLine({
      event: 'session.resolve',
      sessionId: session.id,
      conversationId: null,
      provider,
      slot: session.slot || null,
      source: 'failed',
      reason,
      candidates: candidates.length
    });
    return { conv: null, source: null, reason, candidates };
  };

  // 1. Connector slot path (/mcp/<token>/s/<slot>)
  if (SLOT_ROUTE && session.slot) {
    const slotConvId = slotRoutes.get(session.slot);
    if (slotConvId) {
      const slotConv = conversations.get(slotConvId);
      if (slotConv) return finish(slotConv, 'slot');
      slotRoutes.delete(session.slot);
    }
  }

  // 2. Explicit routeKey or conversationUrl in tool args
  if (ROUTE_KEY && typeof args?.routeKey === 'string' && args.routeKey.trim()) {
    const cid = routeKeyToConversation.get(args.routeKey.trim());
    if (cid) {
      const conv = conversations.get(cid);
      if (conv) return finish(conv, 'routeKey');
    }
  }
  const explicitUrl = normalizeConversationUrl(args?.conversationUrl || args?.chatgptConversationUrl);
  if (explicitUrl) {
    const conv = ensureConversation(explicitUrl);
    return finish(conv, 'explicit-arg');
  }

  // 3. Sticky session binding
  const sticky = conversationFor(session);
  if (sticky) {
    session.lastSource = session.lastSource || 'sticky';
    session.lastDecisionAt = now;
    return { conv: sticky, source: 'sticky', reason: null, candidates: [] };
  }

  // If request came on an unmapped connector slot, do NOT silently steal another tab
  if (SLOT_ROUTE && session.slot && !slotRoutes.has(session.slot)) {
    return finish(null, 'failed', 'slot-unmapped');
  }

  // 4. Pinned conversation (evaluated BEFORE AUTO_ADOPT gate so AUTO_ADOPT=0 means pinned-only!)
  const pinnedId = provider ? pinnedConversations.get(provider) : null;
  if (pinnedId) {
    const pinnedConv = conversations.get(pinnedId);
    if (pinnedConv) return finish(pinnedConv, 'pinned');
    pinnedConversations.delete(provider);
  }

  // 5. AUTO_ADOPT gate
  if (!AUTO_ADOPT) {
    return finish(null, 'failed', 'auto-adopt-disabled');
  }

  // 6. Live announced tabs (fail-closed when >= 2 live tabs for same provider)
  const live = liveAnnounces(provider, now);
  if (live.length === 1) {
    const existingId = urlToConversation.get(live[0].url);
    if (existingId && conversations.has(existingId)) {
      return finish(conversations.get(existingId), 'active-tab');
    }
    const conv = ensureConversation(live[0].url);
    return finish(conv, 'active-tab-new');
  }
  if (live.length >= 2) {
    return finish(null, 'failed', 'ambiguous-live');
  }

  // 7. Provider has exactly 1 known conversation
  const providerConvs = provider
    ? [...conversations.values()].filter(c => providerFromUrl(c.url) === provider)
    : [...conversations.values()];
  if (providerConvs.length === 1) {
    return finish(providerConvs[0], 'single-fallback');
  }

  // 8. Recent verified fallback (only when 0 live announces)
  const ranked = providerConvs
    .filter(c => c.verified)
    .sort((a, b) => (b.lastSeenAt || 0) - (a.lastSeenAt || 0));
  const [leader, runnerUp] = ranked;
  const fresh = leader && now - (leader.lastSeenAt || 0) <= ADOPT_RECENT_MS;
  const quiet = !runnerUp || (leader.lastSeenAt || 0) - (runnerUp.lastSeenAt || 0) >= ADOPT_QUIET_MS;
  if (fresh && quiet) return finish(leader, 'recent-verified');

  return finish(null, 'failed', providerConvs.length ? 'ambiguous-or-stale' : 'no-conversation');
}

function adoptSingleConversation(session, provider = session.provider || 'chatgpt', args = {}) {
  if (provider && !session.provider) session.provider = provider;
  return resolveSessionConversation(session, args).conv;
}

// ---------------------------------------------------------------- persistence

function snapshot() {
  const now = Date.now();
  pruneSessions(now);
  const pinnedIds = new Set(pinnedConversations.values());
  const slottedIds = new Set(slotRoutes.values());
  const boundSessions = [...sessions.values()]
    .filter(s => Boolean(s.conversationUrl || s.slot))
    .slice(-MAX_SESSIONS)
    .map(s => ({
      id: s.id,
      createdAt: s.createdAt,
      lastUsedAt: s.lastUsedAt || s.createdAt,
      conversationUrl: s.conversationUrl,
      verificationId: s.verificationId,
      provider: s.provider || null,
      slot: s.slot || null,
      lastSource: s.lastSource || null,
      lastDecisionAt: s.lastDecisionAt || 0
    }));
  const keptConvs = [...conversations.values()]
    .filter(c => {
      if (pinnedIds.has(c.id) || slottedIds.has(c.id) || c.queue.length > 0 || c.waiters.length > 0) return true;
      const last = c.lastSeenAt || c.createdAt || 0;
      return now - last <= CONV_IDLE_PRUNE_MS;
    })
    .map(c => ({
      id: c.id,
      url: c.url,
      routeKey: c.routeKey || null,
      tabTitle: c.tabTitle || null,
      customTitle: c.customTitle || null,
      createdAt: c.createdAt,
      verified: c.verified,
      verificationId: c.verificationId,
      continuous: typeof c.continuous === 'boolean' ? c.continuous : DEFAULT_CONTINUOUS,
      continuousExplicit: Boolean(c.continuousExplicit),
      queue: c.queue,
      lastSeenAt: c.lastSeenAt || Date.now(),
      events: c.events.slice(-MAX_EVENTS_PER_CONV)
    }));
  return {
    savedAt: now,
    eventSeq,
    continuous: continuousState,
    pinned: Object.fromEntries(pinnedConversations),
    slots: Object.fromEntries(slotRoutes),
    sessions: boundSessions,
    conversations: keptConvs
  };
}

let saveTimer = null;
function scheduleSave() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    try {
      fs.mkdirSync(path.dirname(STATE_FILE), { recursive: true });
      fs.writeFileSync(STATE_FILE, JSON.stringify(snapshot()));
    } catch (error) {
      console.error('[state] save failed', error.message);
    }
  }, SAVE_DEBOUNCE_MS);
  saveTimer.unref?.();
}

function loadState() {
  let data;
  try {
    data = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
  } catch {
    return;
  }
  try {
    eventSeq = Number(data.eventSeq) || 0;
    if (data.continuous && typeof data.continuous.enabled === 'boolean') {
      continuousState.enabled = data.continuous.enabled;
    }
    for (const c of data.conversations || []) {
      if (!c?.id || !c?.url) continue;
      const lastEventAt = Array.isArray(c.events) && c.events.length
        ? Number(c.events[c.events.length - 1].at) || 0
        : 0;
      const routeKey = typeof c.routeKey === 'string' && c.routeKey.length >= 6
        ? c.routeKey
        : generateRouteKey();
      conversations.set(c.id, {
        id: c.id,
        url: c.url,
        routeKey,
        tabTitle: cleanConversationTitle(c.tabTitle) || null,
        customTitle: typeof c.customTitle === 'string' && c.customTitle.trim() ? c.customTitle.trim().slice(0, 120) : null,
        createdAt: c.createdAt || Date.now(),
        verified: Boolean(c.verified),
        verificationId: c.verificationId || crypto.randomUUID(),
        continuous: typeof c.continuous === 'boolean' ? c.continuous : continuousState.enabled,
        continuousExplicit: Boolean(c.continuousExplicit),
        turnToolStreak: 0,
        turnStartedAt: 0,
        events: Array.isArray(c.events) ? c.events.slice(-MAX_EVENTS_PER_CONV) : [],
        queue: Array.isArray(c.queue) ? c.queue : [],
        waiters: [],
        lastSeenAt: Number(c.lastSeenAt) || lastEventAt || Number(c.createdAt) || 0
      });
      urlToConversation.set(c.url, c.id);
      routeKeyToConversation.set(routeKey, c.id);
    }
    if (data.pinned && typeof data.pinned === 'object') {
      for (const [prov, convId] of Object.entries(data.pinned)) {
        if (typeof convId === 'string' && conversations.has(convId)) {
          pinnedConversations.set(prov, convId);
        }
      }
    }
    if (data.slots && typeof data.slots === 'object') {
      for (const [slot, convId] of Object.entries(data.slots)) {
        if (SLOT_NAME_RE.test(slot) && typeof convId === 'string' && conversations.has(convId)) {
          slotRoutes.set(slot, convId);
        }
      }
    }
    for (const s of (data.sessions || []).slice(-MAX_SESSIONS)) {
      if (!s?.id) continue;
      sessions.set(s.id, {
        id: s.id,
        createdAt: s.createdAt || Date.now(),
        lastUsedAt: s.lastUsedAt || s.createdAt || Date.now(),
        conversationUrl: s.conversationUrl || null,
        verificationId: s.verificationId || null,
        provider: s.provider || providerFromUrl(s.conversationUrl) || 'chatgpt',
        slot: s.slot || null,
        profile: s.profile || 'full',
        lastSource: s.lastSource || null,
        lastDecisionAt: s.lastDecisionAt || 0
      });
    }
    pruneSessions();
    console.log(`[state] restored ${conversations.size} conversation(s), ${sessions.size} session(s)`);
  } catch (error) {
    console.error('[state] restore failed', error.message);
  }
}

// What to put in server.log for a tool call. URLs/ids/paths are safe and are
// exactly what we need to debug binding; command bodies and file contents are
// not logged.
function argSummary(name, args) {
  const out = {};
  for (const key of ['routeKey', 'conversationUrl', 'chatgptConversationUrl', 'verificationId', 'path', 'cwd', 'name', 'timeoutMs', 'provider', 'topic_slug', 'project_id', 'template_slug', 'url', 'jobId', 'pattern', 'swarmId', 'workerId', 'role', 'tag']) {
    if (args?.[key] !== undefined) out[key] = String(args[key]).slice(0, 200);
  }
  if (name === 'swarm_spawn' && Array.isArray(args?.ownedPaths)) out.ownedPathsCount = args.ownedPaths.length;
  if ((name === 'shell_run' || name === 'proc_start') && typeof args?.command === 'string') out.commandChars = args.command.length;
  if (name === 'fs_edit_patch' && Array.isArray(args?.edits)) out.editsCount = args.edits.length;
  if (name === 'fs_read_batch' && Array.isArray(args?.files)) out.filesCount = args.files.length;
  if (name === 'edit_and_check') {
    if (Array.isArray(args?.patches)) out.patchesCount = args.patches.length;
    if (typeof args?.checkCommand === 'string') out.checkCommandChars = args.checkCommand.length;
  }
  if (name === 'session_memory') {
    if (args?.action) out.action = String(args.action);
    if (args?.key) out.key = String(args.key).slice(0, 80);
  }
  if (name === 'code_execute' && typeof args?.code === 'string') out.codeChars = args.code.length;
  if (name === 'research_fetch_sources' && Array.isArray(args?.sources)) out.sourcesCount = args.sources.length;
  if (name === 'studio_save_script_review' && typeof args?.markdown_text === 'string') out.markdownChars = args.markdown_text.length;
  if (name === 'studio_save_html_template' && typeof args?.html_content === 'string') out.htmlChars = args.html_content.length;
  return out;
}

// ---------------------------------------------------------------- log

function logLine(entry) {
  try {
    const stat = fs.existsSync(LOG_FILE) ? fs.statSync(LOG_FILE) : null;
    if (stat && stat.size > LOG_MAX_BYTES) fs.renameSync(LOG_FILE, LOG_FILE + '.1');
    fs.appendFileSync(LOG_FILE, JSON.stringify({ at: new Date().toISOString(), ...entry }) + '\n');
  } catch {}
}

function readLog(limit) {
  try {
    const lines = fs.readFileSync(LOG_FILE, 'utf8').trim().split('\n');
    return lines.slice(-limit);
  } catch {
    return [];
  }
}

// ---------------------------------------------------------------- http utils

const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET,POST,PUT,DELETE,OPTIONS',
  'access-control-allow-headers': 'content-type, mcp-session-id, accept, last-event-id',
  'access-control-expose-headers': 'mcp-session-id'
};

function sendJson(res, status, value, extra = {}) {
  const body = Buffer.from(JSON.stringify(value));
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': body.length,
    'cache-control': 'no-store',
    ...CORS,
    ...extra
  });
  res.end(body);
}

function sendText(res, status, text, type = 'text/plain; charset=utf-8') {
  const body = Buffer.from(text);
  res.writeHead(status, { 'content-type': type, 'content-length': body.length, ...CORS });
  res.end(body);
}

async function readBody(req, limit = 4 * 1024 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw new Error('body too large');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function safeEqual(a, b) {
  const ab = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  if (ab.length !== bb.length) return false;
  return crypto.timingSafeEqual(ab, bb);
}

function workspacePath(relative) {
  return resolveSafeWorkspacePath(relative, { WORKSPACE, homeDir: os.homedir(), bridgeServerDir: HERE });
}

// ---------------------------------------------------------------- MCP tools

const continuousState = { enabled: DEFAULT_CONTINUOUS, mustWaitBeforeFinal: DEFAULT_CONTINUOUS };

function continuousFor(conv) {
  const enabled = conv ? Boolean(conv.continuous) : continuousState.enabled;
  return { enabled, mustWaitBeforeFinal: enabled };
}

const TOOLS = [
  {
    name: 'activity_connect',
    description:
      'Link this ChatGPT or Gemini conversation to the local ChatCMD bridge. Call this first on every new conversation. ' +
      'If status=waiting_for_browser, print exactly "Mã ghép nối: <pairCode>" as a visible assistant message, then retry. ' +
      'When status=connected, call verify_connect with the returned verificationId.',
    inputSchema: {
      type: 'object',
      properties: {
        conversationUrl: {
          type: 'string',
          description: 'Exact URL of this tab. ChatGPT: https://chatgpt.com/c/<uuid>. Gemini: https://gemini.google.com/app/<id>. Optional.'
        },
        chatgptConversationUrl: { type: 'string', description: 'Legacy alias for conversationUrl on ChatGPT.' }
      },
      additionalProperties: false
    }
  },
  {
    name: 'verify_connect',
    description:
      'Confirm the pairing and the live continuous-interaction setting. Required after activity_connect returns connected, before any other tool. ' +
      'Use the verificationId from that activity_connect result. Works even if the client opened a new MCP session.',
    inputSchema: {
      type: 'object',
      properties: {
        verificationId: { type: 'string', description: 'The verificationId returned by activity_connect.' },
        conversationUrl: { type: 'string', description: 'Optional conversation URL if the MCP session is new.' },
        continuous: { type: 'boolean' }
      },
      required: ['verificationId'],
      additionalProperties: false
    }
  },
  {
    name: 'agent_progress',
    description:
      'Publish one user-visible progress milestone to the Activity panel. Put the real answer here when continuous mode is on. ' +
      'Pass acknowledgedImmediateMessageIds for panel messages you have actually read, or they are redelivered.',
    inputSchema: {
      type: 'object',
      properties: {
        message: { type: 'string' },
        suggestedTitle: { type: 'string' },
        acknowledgedImmediateMessageIds: { type: 'array', items: { type: 'string' } }
      },
      required: ['message'],
      additionalProperties: false
    }
  },
  {
    name: 'agent_continuous_wait',
    description:
      'Wait for the next user message sent from the Activity panel. Call only after publishing the full answer with agent_progress. ' +
      'Returns status=received with messages, or status=timed_out; call again with the returned waitId to rejoin.',
    inputSchema: {
      type: 'object',
      properties: {
        question: { type: 'string' },
        suggestions: { type: 'array', items: { type: 'string' }, maxItems: 4 },
        timeoutMs: { type: 'integer', minimum: 30000, maximum: 300000 },
        waitId: { type: 'string' }
      },
      additionalProperties: false
    }
  },
  {
    name: 'cua_tools_list',
    description:
      'List the CUA Driver tools this machine actually advertises, with whether each one is inspect (read-only) or act (mutating). ' +
      'Call this before any desktop/browser work, then cua_tool_schema for the exact fields.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false }
  },
  {
    name: 'cua_tool_schema',
    description:
      'Return the exact Driver inputSchema (and outputSchema) for one CUA tool name. Required before passing driver-native arguments.',
    inputSchema: {
      type: 'object',
      properties: { name: { type: 'string' } },
      required: ['name'],
      additionalProperties: false
    }
  },
  {
    name: 'cua_inspect',
    description:
      'Call a read-only CUA Driver tool (screenshot, accessibility tree, window list, browser state). Images come back as native image content.',
    inputSchema: {
      type: 'object',
      properties: { name: { type: 'string' }, arguments: { type: 'object' } },
      required: ['name'],
      additionalProperties: false
    }
  },
  {
    name: 'cua_act',
    description:
      'Call a mutating CUA Driver tool (click, type, key, scroll, browser actions, run_steps, run_script). Observe before acting; ' +
      'never replay an action whose outcome is unknown.',
    inputSchema: {
      type: 'object',
      properties: { name: { type: 'string' }, arguments: { type: 'object' } },
      required: ['name'],
      additionalProperties: false
    }
  },
  {
    name: 'fs_list',
    description: 'List a directory inside the workspace.',
    inputSchema: {
      type: 'object',
      properties: { path: { type: 'string' }, maxResults: { type: 'integer', minimum: 1, maximum: 500 } },
      additionalProperties: false
    }
  },
  {
    name: 'fs_read_text',
    description: 'Read a UTF-8 text file (optional line offset/limit) or an inline image (PNG/JPEG/GIF/WebP up to 5 MB) inside the workspace.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string' },
        offset: { type: 'integer', minimum: 1 },
        limit: { type: 'integer', minimum: 1, maximum: 2000 }
      },
      required: ['path'],
      additionalProperties: false
    }
  },
  {
    name: 'fs_write_text',
    description: 'Write a UTF-8 text file inside the workspace (creates parent directories).',
    inputSchema: {
      type: 'object',
      properties: { path: { type: 'string' }, content: { type: 'string' } },
      required: ['path', 'content'],
      additionalProperties: false
    }
  },
  {
    name: 'fs_stat',
    description: 'Return metadata for a workspace path.',
    inputSchema: {
      type: 'object',
      properties: { path: { type: 'string' } },
      required: ['path'],
      additionalProperties: false
    }
  },
  {
    name: 'shell_run',
    description:
      'Run a shell command in the workspace and return exit code, stdout and stderr. Large outputs are smart-truncated (head+tail) with full output saved to a logFile.',
    inputSchema: {
      type: 'object',
      properties: {
        command: { type: 'string' },
        cwd: { type: 'string' },
        timeoutMs: { type: 'integer', minimum: 1000, maximum: 600000 },
        maxOutputChars: { type: 'integer', minimum: 1000, maximum: 60000 },
        fullOutput: { type: 'boolean' }
      },
      required: ['command'],
      additionalProperties: false
    }
  },
  {
    name: 'git_run',
    description: 'Run a read-only git command in the workspace (status, diff, log, show).',
    inputSchema: {
      type: 'object',
      properties: {
        args: { type: 'array', items: { type: 'string' } },
        cwd: { type: 'string' }
      },
      required: ['args'],
      additionalProperties: false
    }
  },
  {
    name: 'telegram_send',
    description: 'Send a text message or update directly to the user via the configured Telegram bot.',
    inputSchema: {
      type: 'object',
      properties: {
        text: { type: 'string', description: 'Message text or caption to send to Telegram.' },
        filePath: { type: 'string', description: 'Optional local file or image path to send via Telegram.' },
        asPhoto: { type: 'boolean', description: 'Optional: send image as compressed photo (default auto).' }
      },
      required: ['text'],
      additionalProperties: false
    }
  },
  ...DEVTOOLS_TOOL_DEFS,
  ...SWARM_TOOL_DEFS,
  ...RESEARCH_TOOL_DEFS
];

// Gemini Connected Apps requires explicit safety annotations. Omitted
// readOnlyHint is treated as destructive, so declare every tool.
const TOOL_ANNOTATIONS = {
  activity_connect: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  verify_connect: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  agent_progress: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  agent_continuous_wait: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  cua_tools_list: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  cua_tool_schema: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  cua_inspect: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
  cua_act: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  fs_list: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  fs_read_text: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  fs_write_text: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
  fs_stat: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  shell_run: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  git_run: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  telegram_send: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
  ...DEVTOOLS_TOOL_ANNOTATIONS,
  ...SWARM_TOOL_ANNOTATIONS,
  ...RESEARCH_TOOL_ANNOTATIONS
};
for (const tool of TOOLS) {
  tool.annotations = TOOL_ANNOTATIONS[tool.name] || { readOnlyHint: false, destructiveHint: true, openWorldHint: true };
  if (ROUTE_KEY && tool.inputSchema && tool.inputSchema.type === 'object') {
    tool.inputSchema.properties = {
      ...(tool.inputSchema.properties || {}),
      routeKey: {
        type: 'string',
        description: 'Optional routeKey returned by activity_connect to deterministically route this call when multiple chats are open.'
      }
    };
  }
}

const TOOL_INDEX = new Map(TOOLS.map(t => [t.name, t]));

const CORE_SESSION_TOOLS = ['activity_connect', 'verify_connect', 'agent_progress', 'agent_continuous_wait'];
const DEV_PROFILE_TOOLS = [
  ...CORE_SESSION_TOOLS,
  'fs_list',
  'fs_read_text',
  'fs_read_batch',
  'fs_write_text',
  'fs_edit_patch',
  'fs_grep',
  'fs_stat',
  'code_outline',
  'edit_and_check',
  'shell_run',
  'proc_start',
  'proc_tail',
  'proc_stop',
  'proc_list',
  'git_run',
  'session_memory',
  'code_execute',
  'swarm_spawn',
  'swarm_send',
  'swarm_status',
  'swarm_board',
  'swarm_close'
];
const PC_PROFILE_TOOLS = [
  ...DEV_PROFILE_TOOLS,
  'cua_tools_list',
  'cua_tool_schema',
  'cua_inspect',
  'cua_act',
  'telegram_send'
];
const RESEARCH_PROFILE_TOOLS = [
  ...CORE_SESSION_TOOLS,
  'fs_list',
  'fs_read_text',
  'fs_read_batch',
  'fs_write_text',
  'fs_grep',
  'code_outline',
  'session_memory',
  'telegram_send',
  ...RESEARCH_TOOL_DEFS.map(t => t.name)
];

const MCP_PROFILE_SETS = {
  full: null,
  dev: new Set(DEV_PROFILE_TOOLS),
  pc: new Set(PC_PROFILE_TOOLS),
  research: new Set(RESEARCH_PROFILE_TOOLS)
};

function resolveMcpProfile(raw) {
  const key = String(raw || '').trim().toLowerCase();
  return Object.prototype.hasOwnProperty.call(MCP_PROFILE_SETS, key) ? key : 'full';
}

function toolsForProfile(profile) {
  const set = MCP_PROFILE_SETS[resolveMcpProfile(profile)];
  return set ? TOOLS.filter(t => set.has(t.name)) : TOOLS;
}

function instructionsForProfile(profile) {
  const p = resolveMcpProfile(profile);
  const toolNames = toolsForProfile(p).map(t => t.name).join(', ');
  const profileNote = p === 'full' ? '' : `Active MCP profile: "${p}" (${toolsForProfile(p).length} tools). `;
  return (
    profileNote +
    `You have direct local tools (${toolNames}). ` +
    'Dev tool best practices: use code_outline to map symbols before reading full files; use code_execute (Code Mode) to chain/parallelize multiple tool calls with mem.* scratchpad in 1 round-trip; use session_memory to keep large intermediate data off chat context; prefer edit_and_check (atomic multi-file patch + verify + rollbackOnFail) or fs_edit_patch over fs_write_text; fs_read_text also renders PNG/JPEG/GIF/WebP images inline up to 5MB; shell_run smart-truncates large outputs (head+tail) to .cache/chatcmd-logs; use proc_start/tail/stop/list for background jobs (>15s), except RAM-heavy jobs (>512MB) which should run via systemd-run --user --scope; for multi-file parallel coding or independent QA review, use swarm_spawn/swarm_send/swarm_status/swarm_board/swarm_close with disjoint ownedPaths. ' +
    'Never claim you lack file/shell access. Call activity_connect first; if status=waiting_for_browser, show "Mã ghép nối: <code>" and retry. ' +
    'After status=connected call verify_connect. Pass the returned routeKey on every subsequent tool call so multi-chat routing stays 100% deterministic. ' +
    'Mode rules: When continuousInteraction.enabled=true (Chat mode), call agent_progress every 5-8 tool calls, wrap up turns within ~90s, and call agent_continuous_wait when done. ' +
    'When continuousInteraction.enabled=false (Task mode), there is NO tool-call streak limit or forced checkpoint/turn-wrap restriction—run as many tool calls as needed to finish the task cleanly, and do NOT call agent_continuous_wait. ' +
    'Panel messages are redelivered until acknowledgedImmediateMessageIds is passed to agent_progress.'
  );
}

function text(value) {
  return [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) }];
}

// Every root tool result carries the live continuous mode, because the user can
// toggle it at any moment mid-turn (JOURNAL PROTOCOL v3). Root results are never
// finalized by the server: requiresFinalization stays false.
// In Task mode (continuousInteraction.enabled === false) when TASK_MODE_UNLIMITED_TOOLS is on,
// checkpointWarning is disabled so Task mode has no artificial tool-call streak limit.
function withProtocolFields(value, conv = null) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
  const ci = continuousFor(conv);
  const extra = {};
  if (ROUTE_KEY && conv?.routeKey) {
    extra.routeKey = conv.routeKey;
  }
  const applyCheckpoint = conv && (!TASK_MODE_UNLIMITED_TOOLS || ci.enabled);
  if (applyCheckpoint && conv.turnToolStreak >= 8) {
    const elapsedSec = conv.turnStartedAt ? Math.round((Date.now() - conv.turnStartedAt) / 1000) : 0;
    extra.checkpointWarning =
      `Checkpoint reminder: ${conv.turnToolStreak} consecutive tool calls (${elapsedSec}s) in this turn without agent_progress. ` +
      `Call agent_progress now to publish a concise milestone and avoid web stream timeout / context truncation.`;
  }
  return { ...value, continuousInteraction: ci, requiresFinalization: false, ...extra };
}

// Tools that proxy the CUA driver return native MCP content (text + image
// blocks) that must reach the model unchanged.
function resultPayload(value, provider = 'chatgpt', conv = null) {
  // Gemini Connected Apps does not support structuredContent; text JSON is used there.
  const gemini = provider === 'gemini';
  if (value && Array.isArray(value.__mcpContent)) {
    const payload = { content: value.__mcpContent, isError: false };
    if (!gemini) payload.structuredContent = withProtocolFields(value.structuredContent ?? {}, conv);
    return payload;
  }
  const shaped = withProtocolFields(value, conv);
  const payload = { content: text(shaped), isError: false };
  if (!gemini) payload.structuredContent = shaped;
  return payload;
}

function requireBound(session, name, args = {}) {
  if (name === 'activity_connect' || name === 'verify_connect') return;
  const resolved = resolveSessionConversation(session, args);
  const conv = resolved.conv;
  if (!conv) {
    const legacyCode = session.provider === 'gemini' ? 'conversation_identity_required' : 'chatgpt_identity_required';
    const isAmbiguous = resolved.reason === 'ambiguous-live' || resolved.reason === 'ambiguous-or-stale';
    const primaryCode = isAmbiguous ? 'conversation_routing_ambiguous' : legacyCode;
    const hint = resolved.reason === 'slot-unmapped'
      ? `Slot "${session.slot}" is not assigned to any conversation yet. Assign this tab to slot "${session.slot}" in the extension popup, or call activity_connect with conversationUrl.`
      : isAmbiguous
        ? `Multiple ${session.provider} tabs are live (${resolved.candidates.length} candidates). Refusing to guess. Pass routeKey (from activity_connect) or conversationUrl on this call, assign a dedicated connector slot (/mcp/<token>/s/<slot>), or pin one tab in the extension popup.`
        : `Call activity_connect (and verify_connect if verified=false), then immediately retry ${name}.`;
    const candidateLines = resolved.candidates.slice(0, 6).map(c =>
      `  - ${c.conversationUrl} (routeKey=${c.routeKey || 'none'}, slots=[${c.slots.join(',')}], live=${c.live}, pinned=${c.pinned})`
    ).join('\n');
    const err = new Error(
      `${primaryCode} (${legacyCode}, reason=${resolved.reason}): local filesystem/shell MCP tools ARE active, ` +
      `but this call could not be deterministically routed to a single browser tab. ${hint}` +
      (candidateLines ? `\nCandidates:\n${candidateLines}` : '')
    );
    err.code = primaryCode;
    err.details = {
      code: primaryCode,
      legacyCode,
      reason: resolved.reason,
      slot: session.slot || null,
      hint,
      candidates: resolved.candidates
    };
    throw err;
  }
  if (!conv.verified) {
    throw new Error('verification_required: local tools are connected; call verify_connect with the verificationId from activity_connect, then immediately retry ' + name);
  }
}

function requireCua() {
  if (!cua) throw new CuaError('cua_native_missing', 'CUA tools are disabled (CUA=0)');
  if (!cua.available) {
    throw new CuaError(
      'cua_native_missing',
      'cua-driver executable not found; unzip the full release so runtime/cua/cua-driver.exe exists, or set CUA_DRIVER_BIN'
    );
  }
}

// The driver returns MCP content blocks, including native image blocks for
// screenshots. Passing them through unchanged is the whole point: the model
// sees the screen. `__mcpContent` tells the tools/call handler not to wrap.
function driverResult(toolName, tool, result) {
  const content = Array.isArray(result?.content) ? result.content : [];
  if (result?.isError) {
    const detail = content
      .filter(block => block.type === 'text')
      .map(block => block.text)
      .join('\n')
      .slice(0, 4000);
    throw new CuaError('cua_action_failed', detail || `driver reported an error from ${toolName}`);
  }
  const images = content.filter(block => block.type === 'image').length;
  return {
    __mcpContent: content,
    structuredContent: result?.structuredContent ?? { tool: toolName, kind: tool.kind, images },
    driver: { name: toolName, kind: tool.kind, risk: tool.risk, images }
  };
}

async function callTool(session, name, args) {
  if (!TOOL_INDEX.has(name)) throw new Error(`tool_not_found: ${name}`);
  const profileSet = MCP_PROFILE_SETS[resolveMcpProfile(session?.profile)];
  if (profileSet && !profileSet.has(name)) {
    throw new Error(`tool_not_in_profile: ${name} (active profile: ${session?.profile || 'full'})`);
  }
  requireBound(session, name, args);

  switch (name) {
    case 'activity_connect': {
      const explicit = normalizeConversationUrl(args.conversationUrl || args.chatgptConversationUrl);
      if (explicit) {
        bindSession(session, explicit);
        if (SLOT_ROUTE && session.slot && !slotRoutes.has(session.slot)) {
          const c = conversationFor(session);
          if (c) {
            slotRoutes.set(session.slot, c.id);
            scheduleSave();
          }
        }
      }
      const resolved = resolveSessionConversation(session, args);
      const conv = resolved.conv;
      if (conv) {
        session.verificationId = conv.verificationId;
        return {
          status: 'connected',
          conversationId: conv.id,
          conversationUrl: conv.url,
          routeKey: conv.routeKey,
          slot: session.slot || null,
          source: resolved.source,
          verified: conv.verified,
          verification: { verificationId: conv.verificationId },
          continuousInteraction: continuousFor(conv)
        };
      }
      const code = newPairCode(session);
      session.verificationId = crypto.randomUUID();
      return {
        status: 'waiting_for_browser',
        reason: resolved.reason || 'unpaired',
        candidates: resolved.candidates,
        pairCode: code,
        instructions:
          `Show this exact line in a visible assistant message, then retry activity_connect: ` +
          `"Mã ghép nối: ${code}". The extension watches assistant messages and binds this tab automatically.`,
        verification: { verificationId: session.verificationId },
        continuousInteraction: continuousState
      };
    }

    case 'verify_connect': {
      const explicit = normalizeConversationUrl(args.conversationUrl);
      if (explicit && !conversationFor(session)) bindSession(session, explicit);
      const byId = findConversationByVerificationId(args.verificationId);
      if (byId && !conversationFor(session)) bindSession(session, byId.url);
      const resolved = resolveSessionConversation(session, args);
      const conv = resolved.conv;
      if (!conv) return { status: 'waiting_for_browser', reason: resolved.reason || 'conversation is not bound yet', candidates: resolved.candidates };
      if (args.verificationId !== conv.verificationId) return { status: 'challenge_mismatch' };
      conv.verified = true;
      if (typeof args.continuous === 'boolean' && !conv.continuousExplicit) {
        conv.continuous = args.continuous;
      }
      conv.turnToolStreak = 0;
      conv.turnStartedAt = 0;
      journal(conv, 'verified', { continuous: Boolean(conv.continuous) });
      return {
        status: 'connected',
        verified: true,
        conversationId: conv.id,
        routeKey: conv.routeKey,
        continuousInteraction: continuousFor(conv)
      };
    }

    case 'agent_progress': {
      const conv = conversationFor(session);
      const ack = Array.isArray(args.acknowledgedImmediateMessageIds)
        ? args.acknowledgedImmediateMessageIds.map(String)
        : [];
      if (ack.length) {
        const before = conv.queue.length;
        conv.queue = conv.queue.filter(m => !ack.includes(m.id));
        if (conv.queue.length !== before) journal(conv, 'message.acknowledged', { ids: ack });
      }
      const progressMsg = String(args.message || '').slice(0, 8000);
      const progressTitle = args.suggestedTitle ? String(args.suggestedTitle).slice(0, 200) : null;
      if (progressTitle) {
        const cleanedProgTitle = cleanConversationTitle(progressTitle);
        if (cleanedProgTitle && !conv.customTitle && conv.tabTitle !== cleanedProgTitle) {
          conv.tabTitle = cleanedProgTitle;
          scheduleSave();
        }
      }
      conv.turnToolStreak = 0;
      conv.turnStartedAt = 0;
      const event = journal(conv, 'progress', {
        message: progressMsg,
        title: progressTitle
      });
      telegram.onAgentProgress(conv, { message: progressMsg, title: progressTitle });
      return { ok: true, eventSequence: event.sequence, continuousInteraction: continuousFor(conv) };
    }

    case 'agent_continuous_wait': {
      const conv = conversationFor(session);
      conv.turnToolStreak = 0;
      conv.turnStartedAt = 0;
      // Queued panel messages are redelivered until acknowledged by agent_progress.
      if (conv.queue.length) {
        return { status: 'received', waitId: crypto.randomUUID(), immediateMessages: conv.queue, continuousInteraction: continuousFor(conv) };
      }
      const requested = Number(args.timeoutMs) || 120000;
      const jitterMs = Math.floor(Math.random() * 2500);
      const timeoutMs = Math.min(Math.max(requested < 120000 ? 120000 : requested, 30000) + jitterMs, 300000);
      if (args.question) {
        const qText = String(args.question).slice(0, 2000);
        journal(conv, 'wait.question', { question: qText, suggestions: args.suggestions || [] });
        telegram.onWaitQuestion(conv, { question: qText });
      }
      const result = await new Promise(resolve => {
        const waiter = {
          resolve: value => {
            clearTimeout(timer);
            conv.waiters = conv.waiters.filter(w => w !== waiter);
            resolve(value);
          }
        };
        const timer = setTimeout(() => waiter.resolve({ status: 'timed_out' }), timeoutMs);
        conv.waiters.push(waiter);
      });
      if (result.status === 'timed_out') {
        journal(conv, 'wait.timeout', {});
        return { status: 'timed_out', waitId: crypto.randomUUID(), continuousInteraction: continuousFor(conv) };
      }
      if (result.status === 'stopped') {
        return { status: 'stopped', waitId: crypto.randomUUID(), continuousInteraction: continuousFor(conv) };
      }
      for (const m of result.messages) journal(conv, 'message.delivered', { messageId: m.id });
      return { status: 'received', waitId: crypto.randomUUID(), immediateMessages: result.messages, continuousInteraction: continuousFor(conv) };
    }

    case 'fs_list': {
      const dir = workspacePath(args.path || '.');
      const entries = await fsp.readdir(dir, { withFileTypes: true });
      const max = Math.min(Number(args.maxResults) || 200, 500);
      const items = entries.slice(0, max).map(e => ({
        name: e.name,
        type: e.isDirectory() ? 'directory' : e.isFile() ? 'file' : 'other'
      }));
      return { path: dir, entries: items, truncated: entries.length > max };
    }

    case 'fs_read_text': {
      const file = workspacePath(args.path);
      const img = await readImageIfSupported(file);
      if (img) return img;
      const raw = await fsp.readFile(file, 'utf8');
      const lines = raw.split('\n');
      const offset = Math.max(Number(args.offset) || 1, 1);
      const limit = Math.min(Number(args.limit) || 400, 2000);
      const slice = lines.slice(offset - 1, offset - 1 + limit);
      return {
        path: file,
        offset,
        totalLines: lines.length,
        truncated: offset - 1 + limit < lines.length,
        content: slice.join('\n')
      };
    }

    case 'fs_write_text': {
      const file = workspacePath(args.path);
      const conv = conversationFor(session);
      swarm.assertFileWriteAllowed(conv?.url, file, args?.routeKey);
      await fsp.mkdir(path.dirname(file), { recursive: true });
      await fsp.writeFile(file, String(args.content ?? ''), 'utf8');
      const st = await fsp.stat(file);
      return { path: file, bytes: st.size };
    }

    case 'fs_stat': {
      const target = workspacePath(args.path);
      const st = await fsp.stat(target);
      return {
        path: target,
        type: st.isDirectory() ? 'directory' : 'file',
        size: st.size,
        modifiedAt: st.mtime.toISOString()
      };
    }

    case 'shell_run': {
      return await devtools.runShellSmart(args);
    }

    case 'fs_edit_patch':
    case 'fs_grep':
    case 'fs_read_batch':
    case 'code_outline':
    case 'proc_start':
    case 'proc_tail':
    case 'proc_stop':
    case 'proc_list':
    case 'edit_and_check':
    case 'session_memory':
    case 'code_execute': {
      const conv = conversationFor(session);
      const scopeKey = conv?.id || session?.id || 'global';
      const allowedToolNames = toolsForProfile(session?.profile).map(t => t.name);
      return await devtools.call(name, args, {
        scopeKey,
        allowedToolNames,
        assertWriteAllowed: file => swarm.assertFileWriteAllowed(conv?.url, file, args?.routeKey),
        dispatchTool: async (toolName, toolArgs) => {
          const safeToolArgs = toolArgs && typeof toolArgs === 'object' ? toolArgs : {};
          const forwardArgs = args?.routeKey ? { ...safeToolArgs, routeKey: args.routeKey } : safeToolArgs;
          return await callTool(session, toolName, forwardArgs);
        }
      });
    }

    case 'swarm_spawn':
    case 'swarm_send':
    case 'swarm_status':
    case 'swarm_board':
    case 'swarm_close': {
      const conv = conversationFor(session);
      return await swarm.call(name, args, { leadConversationUrl: conv?.url || null });
    }

    case 'git_run': {
      const allowed = new Set(['status', 'diff', 'log', 'show', 'rev-parse', 'branch', 'ls-files']);
      const argv = Array.isArray(args.args) ? args.args.map(String) : [];
      if (!argv.length || !allowed.has(argv[0])) throw new Error('git_run allows only: ' + [...allowed].join(', '));
      const cwd = args.cwd ? workspacePath(args.cwd) : WORKSPACE;
      const cmd = 'git ' + argv.map(a => '"' + a.replace(/"/g, '\\"') + '"').join(' ');
      return await new Promise(resolve => {
        exec(cmd, { cwd, timeout: 60000, maxBuffer: 4 * 1024 * 1024, windowsHide: true }, (error, stdout, stderr) => {
          resolve({ exitCode: error?.code ?? 0, stdout: String(stdout || '').slice(-60000), stderr: String(stderr || '').slice(-10000) });
        });
      });
    }

    case 'cua_tools_list': {
      requireCua();
      const tools = await cua.tools();
      return {
        runtime: { bin: cua.bin, running: cua.running, cursor_overlay: null },
        tools: tools.map(t => ({
          name: t.name,
          kind: t.kind,
          risk: t.risk,
          description: (t.description || '').slice(0, 240),
          capabilities: t.capabilities || []
        }))
      };
    }

    case 'cua_tool_schema': {
      requireCua();
      const tool = await cua.find(String(args.name));
      if (!tool) throw new CuaError('cua_protocol_error', `driver does not advertise tool "${args.name}"`);
      return {
        name: tool.name,
        kind: tool.kind,
        risk: tool.risk,
        description: tool.description,
        inputSchema: tool.inputSchema,
        outputSchema: tool.outputSchema,
        capabilities: tool.capabilities
      };
    }

    case 'cua_inspect':
    case 'cua_act': {
      requireCua();
      const toolName = String(args.name || '');
      const tool = await cua.find(toolName);
      if (!tool) throw new CuaError('cua_protocol_error', `driver does not advertise tool "${toolName}"`);
      if (name === 'cua_inspect' && tool.kind !== 'inspect') {
        throw new CuaError(
          'cua_tool_kind',
          `Use cua_inspect for a Driver read-only tool and cua_act for a Driver action: "${toolName}" is an action (risk ${tool.risk})`
        );
      }
      const result = await cua.call(toolName, args.arguments || {});
      return driverResult(toolName, tool, result);
    }

    case 'telegram_send': {
      const conv = resolveSessionConversation(session, args) || conversationFor(session);
      if (args.filePath) {
        const res = await telegram.sendFile({
          filePath: String(args.filePath),
          caption: String(args.text || ''),
          asPhoto: typeof args.asPhoto === 'boolean' ? args.asPhoto : null
        });
        if (conv?.id) telegram.markTurnAnswered?.(conv.id, String(args.text || ''));
        return res;
      }
      const txt = String(args.text || '');
      const res = await telegram.sendText(txt);
      if (conv?.id) telegram.markTurnAnswered?.(conv.id, txt);
      return res;
    }

    case 'web_fetch':
    case 'research_fetch_sources':
    case 'research_save_pack':
    case 'research_list_packs':
    case 'studio_save_project_brief':
    case 'studio_save_script_review':
    case 'studio_save_html_template': {
      return await research.handle(name, args);
    }

    default:
      throw new Error(`tool_not_found: ${name}`);
  }
}

// ---------------------------------------------------------------- MCP transport

async function handleMcp(req, res, token, slot = null, profile = 'full') {
  const activeProfile = resolveMcpProfile(profile);
  if (!safeEqual(token, MCP_TOKEN)) {
    return sendJson(res, 401, { error: 'invalid token' });
  }
  if (req.method === 'GET') {
    // Optional server->client SSE channel. ChatGPT does not need it for tool calls.
    res.writeHead(405, { ...CORS, allow: 'POST, DELETE' });
    return res.end();
  }
  if (req.method === 'DELETE') {
    const sid = req.headers['mcp-session-id'];
    if (sid) sessions.delete(String(sid));
    res.writeHead(204, CORS);
    return res.end();
  }
  if (req.method !== 'POST') {
    res.writeHead(405, { ...CORS, allow: 'POST, DELETE' });
    return res.end();
  }

  let payload;
  try {
    payload = JSON.parse(await readBody(req));
  } catch {
    return sendJson(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
  }

  const batch = Array.isArray(payload);
  const messages = batch ? payload : [payload];
  const responses = [];

  let sessionId = req.headers['mcp-session-id'] ? String(req.headers['mcp-session-id']) : null;
  let session = sessionId ? sessions.get(sessionId) : null;
  if (session) {
    if (slot) session.slot = slot;
    session.profile = activeProfile;
    touchSession(session);
  }

  // Streamable HTTP: the client may accept SSE. When it does, long tool calls
  // (agent_continuous_wait) must stream keepalives or an intermediary proxy will
  // kill the connection before the tool returns.
  const wantsSse = /\btext\/event-stream\b/i.test(String(req.headers.accept || ''));
  let sseOpen = false;
  let heartbeat = null;
  let inflight = null;
  let clientGone = false;

  const sessionHeaders = () => (sessionId ? { 'mcp-session-id': sessionId } : {});

  const writeSse = chunk => {
    if (!sseOpen || clientGone || res.writableEnded) return;
    try {
      res.write(chunk);
    } catch {
      clientGone = true;
    }
  };

  const openSse = () => {
    if (sseOpen || clientGone || res.writableEnded) return;
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
      ...CORS,
      ...sessionHeaders()
    });
    sseOpen = true;
    writeSse(': stream open\n\n');
    heartbeat = setInterval(() => {
      // A comment line keeps the TCP stream non-idle. A real progress
      // notification is better: the client then knows the tool is alive.
      writeSse(': keepalive\n\n');
      if (inflight?.progressToken != null) {
        inflight.ticks += 1;
        writeSse(
          'event: message\ndata: ' +
            JSON.stringify({
              jsonrpc: '2.0',
              method: 'notifications/progress',
              params: {
                progressToken: inflight.progressToken,
                progress: inflight.ticks,
                message: `waiting for the user (${Math.round((Date.now() - inflight.startedAt) / 1000)}s)`
              }
            }) +
            '\n\n'
        );
      }
    }, HEARTBEAT_MS);
    heartbeat.unref?.();
  };

  const emit = value => {
    if (!wantsSse) {
      responses.push(value);
      return;
    }
    openSse();
    writeSse('event: message\ndata: ' + JSON.stringify(value) + '\n\n');
  };

  res.on('close', () => {
    clientGone = true;
    if (heartbeat) clearInterval(heartbeat);
  });

  for (const msg of messages) {
    if (!msg || msg.jsonrpc !== '2.0') {
      emit({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } });
      continue;
    }
    if (msg.method === 'initialize') {
      if (!session) {
        sessionId = crypto.randomUUID();
        session = {
          id: sessionId,
          createdAt: Date.now(),
          lastUsedAt: Date.now(),
          conversationUrl: null,
          verificationId: null,
          provider: providerFromRequest(req),
          slot: slot || null,
          profile: activeProfile,
          lastSource: null,
          lastDecisionAt: 0
        };
        if (SLOT_ROUTE && session.slot && slotRoutes.has(session.slot)) {
          const mappedConv = conversations.get(slotRoutes.get(session.slot));
          if (mappedConv) {
            session.conversationUrl = mappedConv.url;
            session.verificationId = mappedConv.verificationId;
            session.lastSource = 'slot';
            session.lastDecisionAt = Date.now();
          }
        }
        sessions.set(sessionId, session);
        pruneSessions();
        scheduleSave();
        logLine({ event: 'session.created', sessionId, slot: session.slot, profile: session.profile, provider: session.provider });
      }
      const requested = msg.params?.protocolVersion;
      emit({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          protocolVersion: typeof requested === 'string' ? requested : PROTOCOL_FALLBACK,
          capabilities: { tools: { listChanged: false }, resources: {} },
          serverInfo: { name: 'chatcmd-bridge', version: '0.6.2' },
          instructions: instructionsForProfile(session.profile)
        }
      });
      continue;
    }

    if (msg.id === undefined) {
      // notification: notifications/initialized, notifications/cancelled, ...
      continue;
    }

    if (!session) {
      if (sessionId) {
        // Auto-resurrect stale/evicted MCP session after a bridge restart or power outage
        // so Gemini/ChatGPT tabs never get permanently bricked with "Session ID is required".
        session = {
          id: sessionId,
          createdAt: Date.now(),
          lastUsedAt: Date.now(),
          conversationUrl: null,
          verificationId: null,
          provider: providerFromRequest(req),
          slot: slot || null,
          profile: activeProfile,
          lastSource: null,
          lastDecisionAt: 0
        };
        if (SLOT_ROUTE && session.slot && slotRoutes.has(session.slot)) {
          const mappedConv = conversations.get(slotRoutes.get(session.slot));
          if (mappedConv) {
            session.conversationUrl = mappedConv.url;
            session.verificationId = mappedConv.verificationId;
            session.lastSource = 'slot';
            session.lastDecisionAt = Date.now();
          }
        }
        sessions.set(sessionId, session);
        pruneSessions();
        scheduleSave();
        logLine({ event: 'session.resurrected', sessionId, slot: session.slot, profile: session.profile, provider: session.provider });
      } else {
        emit({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: 'Session ID is required' } });
        continue;
      }
    }

    // Open the stream before running the call so heartbeats can flow while a
    // long tool is pending. Without this, headers are not sent until the tool
    // returns and the connection sits idle long enough for a proxy to kill it.
    if (wantsSse) openSse();

    try {
      switch (msg.method) {
        case 'ping':
          emit({ jsonrpc: '2.0', id: msg.id, result: {} });
          break;
        case 'tools/list':
          emit({ jsonrpc: '2.0', id: msg.id, result: { tools: toolsForProfile(session.profile) } });
          break;
        case 'tools/call': {
          const name = msg.params?.name;
          const args = msg.params?.arguments || {};
          const startedAt = Date.now();
          inflight = { progressToken: msg.params?._meta?.progressToken ?? null, ticks: 0, startedAt };
          const conv = conversationFor(session);
          if (conv && name !== 'agent_progress') {
            journal(conv, 'tool.started', { tool: name, input: args, status: 'started' });
          }
          try {
            const value = await callTool(session, name, args);
            const boundConv = conversationFor(session) || conv;
            if (boundConv && !['activity_connect', 'verify_connect', 'agent_progress', 'agent_continuous_wait'].includes(name)) {
              if (!boundConv.turnStartedAt) boundConv.turnStartedAt = startedAt;
              boundConv.turnToolStreak = (boundConv.turnToolStreak || 0) + 1;
            }
            logLine({ event: 'tool', name, sessionId, ms: Date.now() - startedAt, ok: true, status: value?.status, input: argSummary(name, args) });
            if (boundConv && name !== 'agent_progress') {
              journal(boundConv, 'tool.finished', {
                tool: name,
                status: 'succeeded',
                durationMs: Date.now() - startedAt,
                resultStatus: value?.status
              });
            }
            emit({ jsonrpc: '2.0', id: msg.id, result: resultPayload(value, session.provider, boundConv) });
          } catch (error) {
            const code = error instanceof CuaError ? error.code : (error?.code || null);
            const message = error instanceof CuaError ? `${code}: ${error.message}` : String(error.message || error);
            logLine({ event: 'tool', name, sessionId, ms: Date.now() - startedAt, ok: false, code, error: message, input: argSummary(name, args) });
            if (conv) {
              journal(conv, 'tool.failed', {
                tool: name,
                status: 'failed',
                durationMs: Date.now() - startedAt,
                code,
                error: message
              });
            }
            const errorPayload = { content: text(message), isError: true };
            if (session.provider !== 'gemini') {
              errorPayload.structuredContent = { code, error: message, ...(error.details ? { details: error.details } : {}) };
            }
            emit({ jsonrpc: '2.0', id: msg.id, result: errorPayload });
          } finally {
            inflight = null;
          }
          break;
        }
        case 'resources/list':
          emit({ jsonrpc: '2.0', id: msg.id, result: { resources: [] } });
          break;
        case 'prompts/list':
          emit({ jsonrpc: '2.0', id: msg.id, result: { prompts: [] } });
          break;
        default:
          emit({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: `Method not found: ${msg.method}` } });
      }
    } catch (error) {
      emit({ jsonrpc: '2.0', id: msg.id, error: { code: -32603, message: String(error.message || error) } });
    }
  }

  if (heartbeat) clearInterval(heartbeat);

  if (wantsSse) {
    if (!sseOpen) {
      res.writeHead(202, { ...CORS, ...sessionHeaders() });
      return res.end();
    }
    return res.end();
  }

  const headers = sessionHeaders();
  if (!responses.length) {
    res.writeHead(202, { ...CORS, ...headers });
    return res.end();
  }
  return sendJson(res, 200, batch ? responses : responses[0], headers);
}

// ---------------------------------------------------------------- activity API

function publicSession(session) {
  const conv = conversationFor(session);
  return {
    sessionId: session.id,
    provider: session.provider || null,
    slot: session.slot || null,
    source: session.lastSource || (conv ? 'sticky' : null),
    lastDecisionAt: session.lastDecisionAt || session.createdAt || 0,
    bound: Boolean(conv),
    conversationId: conv?.id || null,
    conversationUrl: conv?.url || null,
    verified: Boolean(conv?.verified),
    continuousInteraction: continuousFor(conv)
  };
}

function findConversationByUrl(url) {
  const norm = normalizeConversationUrl(url) || url;
  const id = urlToConversation.get(norm);
  return id ? conversations.get(id) : null;
}

function enqueue(conv, content) {
  const message = { id: crypto.randomUUID(), content, at: Date.now() };
  conv.queue.push(message);
  journal(conv, 'message.queued', { messageId: message.id, preview: content.slice(0, 200) });
  broadcast(conv.id, { sequence: conv.events.at(-1)?.sequence ?? 0, kind: 'activity.queue.changed', at: Date.now(), queued: conv.queue.length }, 'activity.queue.changed');
  for (const waiter of [...conv.waiters]) {
    if (conv.queue.length) waiter.resolve({ status: 'received', messages: conv.queue });
  }
  scheduleSave();
  return message;
}

async function handleActivity(req, res, url) {
  const p = url.pathname;

  if (req.method === 'OPTIONS') {
    res.writeHead(204, CORS);
    return res.end();
  }

  if (p === '/api/activity/v1/capabilities') {
    // The original extension hard-rejects a server unless service/version match and
    // BOTH features.serverSettings and features.folders are truthy.
    return sendJson(res, 200, {
      service: 'chatgpt-activity',
      providers: ['chatgpt', 'gemini'],
      version: 1,
      features: { serverSettings: true, folders: true, continuous: true },
      workspace: WORKSPACE
    });
  }

  if (p === '/api/activity/v1/folders') {
    if (req.method === 'GET') return sendJson(res, 200, { folders: {} });
    return sendJson(res, 200, { folders: {} });
  }

  // The visible extension tab tells the server which conversation a fresh MCP
  // session may adopt. Unknown URL -> no adoption, so activity_connect issues a
  // pair code instead of silently borrowing the previous conversation.
  if (p === '/api/activity/v1/active' && req.method === 'POST') {
    let body;
    try {
      body = JSON.parse(await readBody(req));
    } catch {
      return sendJson(res, 400, { error: 'invalid json' });
    }
    const supported = body.provider === 'chatgpt' || body.provider === 'gemini'
      ? body.provider
      : providerFromUrl(body.conversationUrl);
    if (body.conversationUrl == null) {
      // A null announce means "this tab is not looking at a conversation"
      // (chat list, settings, a reload). Do NOT delete the entry: another tab
      // may still be the one talking to the model, and clearing it here makes
      // every in-flight MCP session lose its binding mid-turn. TTL expires it.
      return sendJson(res, 200, { ok: true, provider: supported || null, cleared: false });
    }
    const conversationUrl = normalizeConversationUrl(body.conversationUrl);
    if (!conversationUrl || !supported) {
      return sendJson(res, 400, { error: 'invalid conversationUrl' });
    }
    const previous = activeEntry(supported);
    recordActiveTab(supported, conversationUrl);
    const cleanedTitle = cleanConversationTitle(body.title);
    if (cleanedTitle) {
      const existingId = urlToConversation.get(conversationUrl);
      if (existingId && conversations.has(existingId)) {
        const existingConv = conversations.get(existingId);
        if (existingConv.tabTitle !== cleanedTitle) {
          existingConv.tabTitle = cleanedTitle;
          scheduleSave();
        }
      }
    }
    const live = liveAnnounces(supported);
    if (!previous || previous.url !== conversationUrl) {
      logLine({ event: 'active.announce', provider: supported, url: conversationUrl, known: urlToConversation.has(conversationUrl), liveCount: live.length });
    }
    return sendJson(res, 200, { ok: true, provider: supported, conversationUrl, liveCount: live.length, ttlMs: ACTIVE_TTL_MS });
  }

  // One-click flow from the extension popup: bind + verify in a single call.
  // The code is fixed and shared with the extension, so no assistant message
  // and no activity_connect/verify_connect round-trip are needed.
  if (p === '/api/activity/v1/rename' && req.method === 'POST') {
    let body;
    try { body = await readJson(req); } catch { return sendJson(res, 400, { error: 'invalid JSON' }); }
    let conv = null;
    if (body.conversationId && conversations.has(String(body.conversationId))) {
      conv = conversations.get(String(body.conversationId));
    } else if (body.routeKey && routeKeyToConversation.has(String(body.routeKey))) {
      conv = conversations.get(routeKeyToConversation.get(String(body.routeKey)));
    } else if (body.conversationUrl) {
      const u = normalizeConversationUrl(body.conversationUrl);
      if (u && urlToConversation.has(u)) conv = conversations.get(urlToConversation.get(u));
    }
    if (!conv) return sendJson(res, 404, { error: 'conversation not found' });
    const rawTitle = String(body.title ?? '').replace(/\s+/g, ' ').trim().slice(0, 120);
    conv.customTitle = rawTitle || null;
    scheduleSave();
    logLine({ event: 'conversation.renamed', conversationId: conv.id, customTitle: conv.customTitle });
    return sendJson(res, 200, { ok: true, id: conv.id, url: conv.url, customTitle: conv.customTitle, tabTitle: conv.tabTitle || null });
  }

  if (p === '/api/activity/v1/quick-connect' && req.method === 'POST') {
    let body;
    try {
      body = JSON.parse(await readBody(req));
    } catch {
      return sendJson(res, 400, { error: 'invalid json' });
    }
    const code = String(body.code || '').toUpperCase();
    if (code !== FIXED_PAIR_CODE) return sendJson(res, 401, { error: 'invalid pairing code' });
    const conversationUrl = normalizeConversationUrl(body.conversationUrl);
    if (!conversationUrl) return sendJson(res, 400, { error: 'invalid conversationUrl' });
    const provider = providerFromUrl(conversationUrl);
    const conv = ensureConversation(conversationUrl);
    conv.verified = true;
    if (typeof body.continuous === 'boolean') {
      conv.continuous = body.continuous;
      conv.continuousExplicit = true;
    }
    if (typeof body.pin === 'boolean') {
      if (body.pin) pinnedConversations.set(provider, conv.id);
      else if (pinnedConversations.get(provider) === conv.id) pinnedConversations.delete(provider);
    }
    recordActiveTab(provider, conversationUrl);
    journal(conv, 'paired', { code, source: 'extension-popup' });
    journal(conv, 'verified', { source: 'extension-popup', continuous: conv.continuous, pinned: pinnedConversations.get(provider) === conv.id });
    return sendJson(res, 200, {
      status: 'connected',
      verified: true,
      pinned: pinnedConversations.get(provider) === conv.id,
      conversationId: conv.id,
      conversationUrl: conv.url,
      routeKey: conv.routeKey,
      slots: slotsForConversation(conv.id),
      continuousInteraction: continuousFor(conv)
    });
  }

  if (p === '/api/activity/v1/pending-bind' && req.method === 'GET') {
    const now = Date.now();
    const codes = [];
    for (const entry of pairCodes.values()) {
      if (entry.expiresAt <= now) continue;
      const session = sessions.get(entry.sessionId);
      codes.push({ code: entry.code, sessionId: entry.sessionId, expiresAt: entry.expiresAt, bound: Boolean(session?.conversationUrl) });
    }
    return sendJson(res, 200, { codes });
  }

  if (p === '/api/activity/v1/pending-bind' && req.method === 'POST') {
    let body;
    try {
      body = JSON.parse(await readBody(req));
    } catch {
      return sendJson(res, 400, { error: 'invalid json' });
    }
    const code = String(body.code || '').toUpperCase();
    const entry = pairCodes.get(code);
    if (!entry || entry.expiresAt <= Date.now()) {
      return sendJson(res, 404, { error: 'pairing code is invalid, expired, or ambiguous' });
    }
    const session = sessions.get(entry.sessionId);
    if (!session) return sendJson(res, 404, { error: 'session is gone' });
    const conversationUrl = normalizeConversationUrl(body.conversationUrl);
    if (!conversationUrl) {
      return sendJson(res, 400, { error: 'invalid conversationUrl' });
    }
    let conv;
    try {
      conv = bindSession(session, conversationUrl);
    } catch (error) {
      return sendJson(res, 409, { error: error.message });
    }
    pairCodes.delete(code);
    journal(conv, 'paired', { code });
    return sendJson(res, 200, { conversationId: conv.id, conversationUrl: conv.url, verified: Boolean(conv.verified) });
  }

  if (p === '/api/activity/v1/bind' && req.method === 'POST') {
    let body;
    try {
      body = JSON.parse(await readBody(req));
    } catch {
      return sendJson(res, 400, { error: 'invalid json' });
    }
    const ticket = bindTickets.get(String(body.ticket || '').toLowerCase());
    if (!ticket || ticket.expiresAt <= Date.now()) return sendJson(res, 404, { error: 'ticket invalid or expired' });
    const session = sessions.get(ticket.sessionId);
    if (!session) return sendJson(res, 404, { error: 'session is gone' });
    let conv;
    try {
      conv = bindSession(session, body.conversationUrl);
    } catch (error) {
      return sendJson(res, 409, { error: error.message });
    }
    bindTickets.delete(String(body.ticket).toLowerCase());
    journal(conv, 'paired', { ticket: true });
    return sendJson(res, 200, { conversationId: conv.id });
  }

  if (p === '/api/activity/v1/sessions' && req.method === 'GET') {
    return sendJson(res, 200, { sessions: [...sessions.values()].map(publicSession) });
  }

  // ---- conversation routes, mirroring the original API shape -----------------
  const convMatch = p.match(/^\/api\/activity\/v1\/conversations\/([0-9a-f-]{36})(\/.*)?$/);
  if (convMatch) {
    const conv = conversations.get(convMatch[1]);
    if (!conv) return sendJson(res, 404, { error: 'conversation not found' });
    const rest = convMatch[2] || '';

    if (rest === '/events' && req.method === 'GET') {
      const after = Number(url.searchParams.get('after') || 0);
      const limit = Math.min(Number(url.searchParams.get('limit') || 50), 200);
      const page = conv.events.filter(e => e.sequence > after).slice(-limit);
      return sendJson(res, 200, { conversationId: conv.id, events: page, nextCursor: page.at(-1)?.sequence || after });
    }
    if (rest === '/events' && req.method === 'DELETE') {
      conv.events.length = 0;
      return sendJson(res, 200, { ok: true });
    }
    if (/^\/events\/\d+$/.test(rest) && req.method === 'DELETE') {
      const seq = Number(rest.split('/').pop());
      conv.events = conv.events.filter(e => e.sequence !== seq);
      return sendJson(res, 200, { ok: true });
    }

    // Panel -> model. This is the endpoint the real extension uses.
    if (rest === '/immediate' && req.method === 'POST') {
      const body = JSON.parse(await readBody(req));
      const content = String(body.content || '').trim();
      if (!content) return sendJson(res, 400, { error: 'empty message' });
      if (content.length > 100000) return sendJson(res, 400, { error: 'message too long' });
      return sendJson(res, 200, { ok: true, message: enqueue(conv, content) });
    }
    if (rest === '/immediate' && req.method === 'GET') {
      return sendJson(res, 200, { messages: conv.queue });
    }
    if (/^\/immediate\/[^/]+$/.test(rest) && req.method === 'DELETE') {
      const id = decodeURIComponent(rest.split('/').pop());
      conv.queue = conv.queue.filter(m => m.id !== id);
      return sendJson(res, 200, { ok: true });
    }

    if (rest === '/user-turn' && req.method === 'POST') {
      const body = JSON.parse(await readBody(req));
      const userMessageId = String(body.userMessageId || '');
      if (!userMessageId || userMessageId.length > 256) return sendJson(res, 400, { error: 'invalid userMessageId' });
      journal(conv, 'user.turn', { userMessageId });
      return sendJson(res, 200, { ok: true });
    }

    if (rest === '/agent-progress' && req.method === 'POST') {
      const body = JSON.parse(await readBody(req));
      const msgText = String(body.message || '').slice(0, 8000);
      const event = journal(conv, 'progress', { message: msgText });
      telegram.onAgentProgress(conv, { message: msgText, title: body.title || null });
      return sendJson(res, 200, { ok: true, sequence: event.sequence });
    }

    if (rest === '/continuous' && req.method === 'PUT') {
      const body = JSON.parse(await readBody(req));
      conv.continuous = Boolean(body.enabled);
      conv.continuousExplicit = true;
      journal(conv, 'continuous.changed', { enabled: conv.continuous });
      broadcastAll({ type: 'panel.state.changed', conversationId: conv.id });
      scheduleSave();
      return sendJson(res, 200, { conversationId: conv.id, enabled: conv.continuous, continuousInteraction: continuousFor(conv) });
    }
    if (rest === '/mcp-usage' && req.method === 'PUT') {
      const body = JSON.parse(await readBody(req));
      journal(conv, 'mcp.usage', { enabled: Boolean(body.enabled) });
      return sendJson(res, 200, { enabled: Boolean(body.enabled) });
    }
    if (rest === '/stop' && req.method === 'POST') {
      const body = JSON.parse(await readBody(req));
      for (const waiter of [...conv.waiters]) waiter.resolve({ status: 'stopped', messages: [] });
      journal(conv, 'stopped', { reason: String(body.reason || '').slice(0, 500) });
      return sendJson(res, 200, { ok: true });
    }
    if (rest === '/control' && req.method === 'GET') {
      const prov = providerFromUrl(conv.url);
      return sendJson(res, 200, {
        conversationId: conv.id,
        conversationUrl: conv.url,
        provider: prov,
        verified: Boolean(conv.verified),
        pinned: prov ? pinnedConversations.get(prov) === conv.id : false,
        queue: conv.queue.length,
        waiters: conv.waiters.length,
        turnToolStreak: conv.turnToolStreak || 0,
        continuous: continuousFor(conv)
      });
    }
    if (rest === '/reopen' && req.method === 'POST') {
      journal(conv, 'reopened', {});
      return sendJson(res, 200, { ok: true });
    }
    return sendJson(res, 404, { error: 'not found' });
  }

  // Back-compat alias used by the bundled rebuild extension.
  if (p === '/api/activity/v1/messages' && req.method === 'POST') {
    const body = JSON.parse(await readBody(req));
    const conv = conversations.get(String(body.conversationId || ''));
    if (!conv) return sendJson(res, 404, { error: 'conversation not found' });
    const content = String(body.content || '').trim();
    if (!content) return sendJson(res, 400, { error: 'empty message' });
    return sendJson(res, 200, { ok: true, message: enqueue(conv, content) });
  }

  if (p === '/api/activity/v1/log' && req.method === 'GET') {
    const limit = Math.min(Number(url.searchParams.get('limit') || 200), 2000);
    return sendJson(res, 200, { lines: readLog(limit) });
  }

  if (p === '/api/activity/v1/telegram/status' && req.method === 'GET') {
    return sendJson(res, 200, telegram.status());
  }

  if (p === '/api/activity/v1/telegram/reload' && req.method === 'POST') {
    return sendJson(res, 200, telegram.reloadConfig());
  }

  if (p === '/api/activity/v1/telegram/pending-inject' && req.method === 'GET') {
    const conversationUrl = url.searchParams.get('conversationUrl') || '';
    return sendJson(res, 200, { jobs: telegram.getPendingInjectJobs(conversationUrl) });
  }

  if (p === '/api/activity/v1/telegram/inject-ack' && req.method === 'POST') {
    const body = JSON.parse(await readBody(req));
    const job = telegram.ackInjectJob(String(body.jobId || ''));
    return sendJson(res, 200, { ok: Boolean(job), job });
  }

  if (p === '/api/activity/v1/telegram/reply' && req.method === 'POST') {
    let body;
    try {
      body = JSON.parse(await readBody(req));
    } catch {
      return sendJson(res, 400, { error: 'invalid json' });
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return sendJson(res, 400, { error: 'json object required' });
    }
    const jid = String(body.jobId || '');
    if (jid.startsWith('swarm-')) {
      return sendJson(res, 200, swarm.onWorkerReply(jid, body));
    }
    if (jid.startsWith('pulse-')) {
      const prev = pulseReplies.get(jid) || { createdAt: Date.now() };
      pulseReplies.set(jid, {
        ...prev,
        status: 'done',
        content: String(body?.content || '').trim(),
        conversationUrl: body?.conversationUrl || prev.conversationUrl || '',
        repliedAt: Date.now()
      });
      return sendJson(res, 200, { ok: true, forwarded: false, pulse: true });
    }
    const out = await telegram.handleWebReply(body || {});
    return sendJson(res, 200, out);
  }

  if (p === '/api/activity/v1/pin' && req.method === 'POST') {
    let body;
    try {
      body = JSON.parse(await readBody(req));
    } catch {
      return sendJson(res, 400, { error: 'invalid json' });
    }
    const wantPinned = body.pinned !== false;
    let conv = body.conversationId ? conversations.get(String(body.conversationId)) : null;
    const normUrl = normalizeConversationUrl(body.conversationUrl);
    if (!conv && normUrl) {
      conv = findConversationByUrl(normUrl) || (wantPinned ? ensureConversation(normUrl) : null);
    }
    const provider = body.provider || (conv ? providerFromUrl(conv.url) : providerFromUrl(normUrl));
    if (!provider) return sendJson(res, 400, { error: 'provider or valid conversationUrl required' });

    if (!wantPinned) {
      const prevId = pinnedConversations.get(provider);
      if (!conv || prevId === conv.id) {
        pinnedConversations.delete(provider);
        const prevConv = prevId ? conversations.get(prevId) : null;
        if (prevConv) journal(prevConv, 'unpinned', { provider });
      }
      broadcastAll({ type: 'panel.state.changed', provider });
      scheduleSave();
      return sendJson(res, 200, { ok: true, provider, pinned: false, conversationId: null });
    }

    if (!conv) return sendJson(res, 404, { error: 'conversation not found' });
    if (body.verify !== false && !conv.verified) {
      conv.verified = true;
      journal(conv, 'verified', { source: 'panel-pin' });
    }
    pinnedConversations.set(provider, conv.id);
    recordActiveTab(provider, conv.url);
    journal(conv, 'pinned', { provider });
    broadcastAll({ type: 'panel.state.changed', provider, conversationId: conv.id });
    scheduleSave();
    return sendJson(res, 200, {
      ok: true,
      provider,
      pinned: true,
      conversationId: conv.id,
      conversationUrl: conv.url,
      verified: conv.verified
    });
  }

  if (p === '/api/activity/v1/slots' && req.method === 'GET') {
    const items = [];
    for (const [slot, cid] of slotRoutes) {
      const c = conversations.get(cid);
      items.push({
        slot,
        conversationId: cid,
        conversationUrl: c?.url || null,
        provider: c ? providerFromUrl(c.url) : null,
        mcpPath: `/mcp/${MCP_TOKEN}/s/${slot}`
      });
    }
    return sendJson(res, 200, { ok: true, mcpToken: MCP_TOKEN, slots: items });
  }

  if (p === '/api/activity/v1/slot' && req.method === 'POST') {
    let body;
    try {
      body = JSON.parse(await readBody(req));
    } catch {
      return sendJson(res, 400, { error: 'invalid json' });
    }
    const slot = String(body.slot || '').trim();
    if (!SLOT_NAME_RE.test(slot)) {
      return sendJson(res, 400, { error: 'invalid slot name (use 1-32 chars: A-Z, a-z, 0-9, _, -)' });
    }
    if (body.clear || body.conversationUrl === null) {
      slotRoutes.delete(slot);
      broadcastAll({ type: 'panel.state.changed', slot });
      scheduleSave();
      return sendJson(res, 200, { ok: true, slot, cleared: true, mcpPath: `/mcp/${MCP_TOKEN}/s/${slot}` });
    }
    let conv = body.conversationId ? conversations.get(String(body.conversationId)) : null;
    const normUrl = normalizeConversationUrl(body.conversationUrl);
    if (!conv && normUrl) {
      conv = ensureConversation(normUrl);
    }
    if (!conv) return sendJson(res, 400, { error: 'valid conversationUrl or conversationId required' });
    if (body.verify !== false && !conv.verified) {
      conv.verified = true;
      journal(conv, 'verified', { source: 'slot-assign', slot });
    }
    if (typeof body.continuous === 'boolean') {
      conv.continuous = body.continuous;
      conv.continuousExplicit = true;
    }
    slotRoutes.set(slot, conv.id);
    // Rebind any active sessions already using this slot
    for (const s of sessions.values()) {
      if (s.slot === slot) {
        s.conversationUrl = conv.url;
        s.verificationId = conv.verificationId;
        s.lastSource = 'slot';
        s.lastDecisionAt = Date.now();
      }
    }
    journal(conv, 'slot.assigned', { slot });
    broadcastAll({ type: 'panel.state.changed', slot, conversationId: conv.id });
    scheduleSave();
    return sendJson(res, 200, {
      ok: true,
      slot,
      conversationId: conv.id,
      conversationUrl: conv.url,
      routeKey: conv.routeKey,
      mcpPath: `/mcp/${MCP_TOKEN}/s/${slot}`,
      verified: conv.verified
    });
  }

  if (p === '/api/activity/v1/panel-state' && req.method === 'GET') {
    const now = Date.now();
    const active = {};
    const liveByProvider = {};
    for (const prov of ['chatgpt', 'gemini']) {
      const live = liveAnnounces(prov, now);
      liveByProvider[prov] = live.map(e => ({ conversationUrl: e.url, ageMs: e.ageMs }));
      if (live.length) {
        active[prov] = { conversationUrl: live[0].url, ageMs: live[0].ageMs };
      }
    }
    const liveUrlSet = new Set([
      ...liveByProvider.chatgpt.map(e => e.conversationUrl),
      ...liveByProvider.gemini.map(e => e.conversationUrl)
    ]);
    const queryUrl = normalizeConversationUrl(url.searchParams.get('conversationUrl') || '');
    const queryId = url.searchParams.get('conversationId') || '';
    const serializeConv = c => {
      const prov = providerFromUrl(c.url);
      return {
        id: c.id,
        url: c.url,
        routeKey: c.routeKey || null,
        slots: slotsForConversation(c.id),
        provider: prov,
        verified: Boolean(c.verified),
        continuous: Boolean(c.continuous),
        pinned: prov ? pinnedConversations.get(prov) === c.id : false,
        active: prov ? active[prov]?.conversationUrl === c.url : false,
        live: liveUrlSet.has(c.url),
        queueLength: c.queue.length,
        waiters: c.waiters.length,
        eventsCount: c.events.length,
        turnToolStreak: c.turnToolStreak || 0,
        lastSeenAt: c.lastSeenAt || c.createdAt || 0
      };
    };
    const allConvs = [...conversations.values()]
      .sort((a, b) => (b.lastSeenAt || 0) - (a.lastSeenAt || 0))
      .map(serializeConv);
    let current = null;
    if (queryId && conversations.has(queryId)) {
      current = serializeConv(conversations.get(queryId));
    } else if (queryUrl) {
      const found = findConversationByUrl(queryUrl);
      if (found) current = serializeConv(found);
    }
    return sendJson(res, 200, {
      ok: true,
      workspace: WORKSPACE,
      mcpToken: MCP_TOKEN,
      activeTtlMs: ACTIVE_TTL_MS,
      defaultContinuous: DEFAULT_CONTINUOUS,
      taskModeUnlimitedTools: TASK_MODE_UNLIMITED_TOOLS,
      active,
      liveAnnounces: liveByProvider,
      pinned: Object.fromEntries(pinnedConversations),
      slots: Object.fromEntries(slotRoutes),
      current,
      conversations: allConvs
    });
  }

  if (p === '/api/activity/v1/telegram/inject' && req.method === 'POST') {
    let body;
    try {
      body = JSON.parse(await readBody(req));
    } catch {
      return sendJson(res, 400, { error: 'invalid json' });
    }
    const content = String(body?.content || '').trim();
    const normUrl = normalizeConversationUrl(body?.conversationUrl || '');
    let conv = body?.conversationId ? conversations.get(String(body.conversationId)) : null;
    if (!conv && normUrl) conv = findConversationByUrl(normUrl) || ensureConversation(normUrl);
    if (!conv || !content) {
      return sendJson(res, 400, { error: 'conversationUrl/conversationId and content required' });
    }
    const job = {
      id: crypto.randomUUID(),
      conversationId: conv.id,
      conversationUrl: conv.url,
      provider: providerFromUrl(conv.url),
      content,
      createdAt: Date.now(),
      ackedAt: null,
      repliedAt: null
    };
    if (subscribers.size === 0) {
      await ensureEdgeAwake(15000);
    }
    broadcastAll({ type: 'telegram.inject', job });
    logLine({ event: 'local.inject_dispatched', jobId: job.id, conversationId: conv.id, chars: content.length });
    return sendJson(res, 200, { ok: true, job });
  }

  if (p === '/api/activity/v1/local-file' && req.method === 'GET') {
    const rawPath = url.searchParams.get('path') || '';
    const resolved = path.resolve(rawPath);
    const allowedRoots = [
      path.resolve('/home/huyhoang/stickman-shorts'),
      path.resolve('/tmp')
    ];
    const okRoot = allowedRoots.some(r => resolved === r || resolved.startsWith(r + path.sep));
    if (!okRoot || !fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) {
      return sendJson(res, 404, { error: 'file not found or outside allowed dirs' });
    }
    const ext = path.extname(resolved).toLowerCase();
    const mimeMap = {
      '.mp4': 'video/mp4', '.mov': 'video/quicktime', '.webm': 'video/webm', '.mkv': 'video/x-matroska',
      '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp', '.gif': 'image/gif', '.bmp': 'image/bmp', '.svg': 'image/svg+xml',
      '.ogg': 'audio/ogg', '.opus': 'audio/ogg', '.wav': 'audio/wav', '.mp3': 'audio/mpeg', '.m4a': 'audio/mp4', '.flac': 'audio/flac',
      '.pdf': 'application/pdf', '.doc': 'application/msword', '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      '.xls': 'application/vnd.ms-excel', '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      '.ppt': 'application/vnd.ms-powerpoint', '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
      '.csv': 'text/csv', '.rtf': 'application/rtf',
      '.py': 'text/x-python', '.js': 'text/javascript', '.mjs': 'text/javascript', '.ts': 'text/typescript', '.tsx': 'text/typescript', '.jsx': 'text/javascript',
      '.json': 'application/json', '.yaml': 'text/yaml', '.yml': 'text/yaml', '.toml': 'text/plain', '.xml': 'application/xml',
      '.html': 'text/html', '.css': 'text/css', '.sql': 'text/plain', '.c': 'text/plain', '.cpp': 'text/plain', '.h': 'text/plain', '.rs': 'text/plain', '.go': 'text/plain', '.java': 'text/plain',
      '.txt': 'text/plain', '.md': 'text/markdown', '.sh': 'text/x-shellscript', '.bash': 'text/x-shellscript', '.log': 'text/plain', '.ini': 'text/plain', '.conf': 'text/plain', '.ass': 'text/plain', '.srt': 'text/plain',
      '.zip': 'application/zip', '.tar': 'application/x-tar', '.gz': 'application/gzip'
    };
    const mime = mimeMap[ext] || 'application/octet-stream';
    const stat = fs.statSync(resolved);
    res.writeHead(200, {
      'content-type': mime,
      'content-length': stat.size,
      'access-control-allow-origin': '*',
      'cache-control': 'no-store'
    });
    fs.createReadStream(resolved).pipe(res);
    return;
  }

  if (p === '/api/activity/v1/gemini/new-audit-tab' && req.method === 'POST') {
    let body;
    try {
      body = JSON.parse(await readBody(req));
    } catch {
      return sendJson(res, 400, { error: 'invalid json' });
    }
    const content = String(body?.content || '').trim();
    const files = Array.isArray(body?.files) ? body.files.map(String).filter(Boolean) : [];
    if (!content) return sendJson(res, 400, { error: 'content required' });
    const job = {
      id: crypto.randomUUID(),
      url: String(body?.url || 'https://gemini.google.com/app'),
      content,
      files,
      createdAt: Date.now()
    };
    broadcastAll({ type: 'gemini.new_audit_tab', job });
    logLine({ event: 'local.new_audit_tab_dispatched', jobId: job.id, files: files.length, chars: content.length });
    return sendJson(res, 200, { ok: true, job: { id: job.id, url: job.url, files: files.length } });
  }

  if (p === '/api/activity/v1/telegram/send-file' && req.method === 'POST') {
    let body;
    try {
      body = JSON.parse(await readBody(req));
    } catch {
      return sendJson(res, 400, { error: 'invalid json' });
    }
    if (!body?.path && !body?.filePath) {
      return sendJson(res, 400, { error: 'path or filePath required' });
    }
    try {
      const result = await telegram.sendFile({
        filePath: String(body.path || body.filePath),
        caption: String(body.caption || ''),
        asPhoto: typeof body.asPhoto === 'boolean' ? body.asPhoto : null,
        chatId: body.chatId || null
      });
      return sendJson(res, 200, result);
    } catch (err) {
      return sendJson(res, 500, { ok: false, error: String(err.message || err) });
    }
  }

  if (p === '/api/activity/v1/extension/reload' && req.method === 'POST') {
    const at = Date.now();
    const count = subscribers.size;
    broadcastAll({ type: 'bridge.reload_extension', at });
    logLine({ event: 'extension.reload_requested', subscribers: count });
    return sendJson(res, 200, { ok: true, subscribers: count, at });
  }

  if (p === '/api/activity/v1/swarm/event' && req.method === 'POST') {
    let body;
    try {
      body = JSON.parse(await readBody(req));
    } catch {
      return sendJson(res, 400, { error: 'invalid json' });
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return sendJson(res, 400, { error: 'json object required' });
    }
    return sendJson(res, 200, swarm.onExtensionEvent(body));
  }

  if (p === '/api/activity/v1/pulse/ask' && req.method === 'POST') {
    let body;
    try {
      body = JSON.parse(await readBody(req));
    } catch {
      return sendJson(res, 400, { error: 'invalid json' });
    }
    const files = Array.isArray(body?.files) ? body.files.map(String).filter(Boolean) : [];
    const content = String(body?.content || '').trim() || (files.length ? 'Hãy xem tệp đính kèm và trả lời ngắn gọn bằng tiếng Việt.' : '');
    const mode = String(body?.mode || 'chat').toLowerCase() === 'task' ? 'task' : 'chat';
    const model = String(body?.model || 'auto').toLowerCase();
    const effort = String(body?.effort || 'low').toLowerCase();
    const newChat = Boolean(body?.newChat);
    if (!content) return sendJson(res, 400, { error: 'content required' });

    const now = Date.now();
    for (const [k, v] of pulseReplies.entries()) {
      if (now - (v.createdAt || 0) > 3600000) pulseReplies.delete(k);
    }

    const jobId = 'pulse-' + crypto.randomUUID();
    const job = {
      id: jobId,
      content,
      files,
      mode,
      model,
      effort,
      newChat,
      createdAt: now
    };
    pulseReplies.set(jobId, { status: 'streaming', content: '', conversationUrl: '', createdAt: now });
    if (subscribers.size === 0) {
      await ensureEdgeAwake(15000);
    }
    broadcastAll({ type: 'pulse.headless_ask', job });
    logLine({ event: 'pulse.headless_dispatched', jobId, mode, model, effort, newChat, files: files.length, chars: content.length });
    return sendJson(res, 200, { ok: true, jobId, mode: 'headless', geminiMode: mode });
  }

  if (p === '/api/activity/v1/pulse/stop' && req.method === 'POST') {
    let body = {};
    try {
      body = JSON.parse(await readBody(req));
    } catch {}
    const jid = String(body?.jobId || '');
    const prev = jid ? pulseReplies.get(jid) : null;
    if (prev && prev.status === 'streaming') {
      pulseReplies.set(jid, { ...prev, status: 'stopped', updatedAt: Date.now() });
    }
    broadcastAll({ type: 'pulse.headless_stop', jobId: jid });
    logLine({ event: 'pulse.headless_stop', jobId: jid });
    return sendJson(res, 200, { ok: true, jobId: jid });
  }

  if (p === '/api/activity/v1/pulse/partial' && req.method === 'POST') {
    let body;
    try {
      body = JSON.parse(await readBody(req));
    } catch {
      return sendJson(res, 400, { error: 'invalid json' });
    }
    const jid = String(body?.jobId || '');
    const prev = pulseReplies.get(jid);
    if (prev && prev.status !== 'done') {
      pulseReplies.set(jid, {
        ...prev,
        status: 'streaming',
        content: String(body?.content || ''),
        conversationUrl: body?.conversationUrl || prev.conversationUrl || '',
        updatedAt: Date.now()
      });
    }
    return sendJson(res, 200, { ok: true });
  }

  if (p === '/api/activity/v1/pulse/reply' && req.method === 'GET') {
    const jobId = url.searchParams.get('jobId') || '';
    const entry = pulseReplies.get(jobId);
    if (!entry) return sendJson(res, 404, { ok: false, error: 'job not found' });
    return sendJson(res, 200, { ok: true, jobId, ...entry });
  }

  if (p === '/api/activity/v1/status' && req.method === 'GET') {
    const now = Date.now();
    const active = {};
    const liveByProvider = {};
    for (const prov of ['chatgpt', 'gemini']) {
      const live = liveAnnounces(prov, now);
      liveByProvider[prov] = live.map(e => ({ conversationUrl: e.url, ageMs: e.ageMs }));
      if (live.length) {
        active[prov] = { conversationUrl: live[0].url, ageMs: live[0].ageMs };
      }
    }
    return sendJson(res, 200, {
      ok: true,
      workspace: WORKSPACE,
      researchDir: research.researchDir,
      conversations: conversations.size,
      sessions: sessions.size,
      slots: slotRoutes.size,
      pendingCodes: [...pairCodes.values()].filter(c => c.expiresAt > Date.now()).length,
      active,
      liveAnnounces: liveByProvider,
      telegram: telegram.status(),
      keepAwake: getKeepAwakeStatus(),
      wsSubscribers: subscribers.size
    });
  }

  if (p === '/activity' && req.method === 'GET') {
    const conversationId = url.searchParams.get('conversation') || '';
    return sendText(res, 200, operatorPage(conversationId), 'text/html; charset=utf-8');
  }

  return sendJson(res, 404, { error: 'not found' });
}

// ---------------------------------------------------------------- websocket

function wsAccept(key) {
  return crypto.createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
}

function wsFrame(opcode, payload) {
  const data = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
  let header;
  if (data.length < 126) {
    header = Buffer.from([0x80 | opcode, data.length]);
  } else if (data.length < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(data.length, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(data.length), 2);
  }
  return Buffer.concat([header, data]);
}

function attachWebSocket(req, socket) {
  const key = req.headers['sec-websocket-key'];
  if (!key) return socket.destroy();
  socket.write(
    'HTTP/1.1 101 Switching Protocols\r\n' +
      'Upgrade: websocket\r\n' +
      'Connection: Upgrade\r\n' +
      `Sec-WebSocket-Accept: ${wsAccept(key)}\r\n\r\n`
  );
  socket.setNoDelay(true);
  const client = { socket, conversationId: null, alive: true };
  subscribers.add(client);

  let buffer = Buffer.alloc(0);
  const send = obj => {
    if (!socket.writable) return;
    try {
      socket.write(wsFrame(0x1, JSON.stringify(obj)));
    } catch {}
  };

  const close = () => {
    client.alive = false;
    subscribers.delete(client);
    try {
      socket.end();
    } catch {}
  };

  socket.on('data', chunk => {
    buffer = Buffer.concat([buffer, chunk]);
    for (;;) {
      if (buffer.length < 2) return;
      const opcode = buffer[0] & 0x0f;
      const masked = Boolean(buffer[1] & 0x80);
      let length = buffer[1] & 0x7f;
      let offset = 2;
      if (length === 126) {
        if (buffer.length < 4) return;
        length = buffer.readUInt16BE(2);
        offset = 4;
      } else if (length === 127) {
        if (buffer.length < 10) return;
        length = Number(buffer.readBigUInt64BE(2));
        offset = 10;
      }
      const maskLength = masked ? 4 : 0;
      if (buffer.length < offset + maskLength + length) return;
      const mask = masked ? buffer.subarray(offset, offset + 4) : null;
      const payload = Buffer.from(buffer.subarray(offset + maskLength, offset + maskLength + length));
      if (mask) for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i % 4];
      buffer = buffer.subarray(offset + maskLength + length);

      if (opcode === 0x8) return close();
      if (opcode === 0x9) {
        socket.write(wsFrame(0xa, payload));
        continue;
      }
      if (opcode !== 0x1) continue;

      let msg;
      try {
        msg = JSON.parse(payload.toString('utf8'));
      } catch {
        continue;
      }
      if (msg.type === 'ping') send({ type: 'pong', at: Date.now() });
      else if (msg.type === 'subscribe') {
        const conv = findConversationByUrl(String(msg.conversationUrl || ''));
        client.conversationId = conv?.id || null;
        if (conv && Number(msg.after || 0) > 0) {
          for (const event of conv.events.filter(e => e.sequence > Number(msg.after))) send({ type: 'activity.event', event });
        }
        send({ type: 'subscribed', conversationId: client.conversationId, at: Date.now() });
      } else if (msg.type === 'unsubscribe') {
        client.conversationId = null;
      }
    }
  });

  socket.on('error', close);
  socket.on('close', close);
  const keepalive = setInterval(() => {
    if (!socket.writable) return clearInterval(keepalive);
    try {
      socket.write(wsFrame(0x9, Buffer.alloc(0)));
      socket.write(wsFrame(0x1, JSON.stringify({ type: 'keepalive', at: Date.now() })));
    } catch {}
  }, 18000);
  socket.on('close', () => clearInterval(keepalive));
}

function broadcast(conversationId, event, type = 'activity.event') {
  for (const client of subscribers) {
    if (client.conversationId !== conversationId) continue;
    try {
      client.socket.write(wsFrame(0x1, JSON.stringify({ type, event })));
    } catch {}
  }
}

function broadcastAll(obj) {
  const frame = wsFrame(0x1, JSON.stringify(obj));
  for (const client of subscribers) {
    try {
      client.socket.write(frame);
    } catch {}
  }
}

const telegram = createTelegramBridge({
  here: HERE,
  workspace: WORKSPACE,
  conversations,
  activeTabs,
  pinnedConversations,
  activeTtlMs: ACTIVE_TTL_MS,
  providerFromUrl,
  normalizeConversationUrl,
  ensureConversation,
  enqueue,
  journal,
  broadcastAll,
  scheduleSave,
  logLine,
  ops: {
    getKeepAwakeStatus: () => getKeepAwakeStatus(),
    setKeepAwake: (enabled) => {
      keepAwakeState.enabled = Boolean(enabled);
      if (enabled) startKeepAwake(true);
      else stopKeepAwake();
      return getKeepAwakeStatus();
    },
    getWsSubscribers: () => subscribers.size,
    reloadExtension: () => {
      const at = Date.now();
      const count = subscribers.size;
      broadcastAll({ type: 'bridge.reload_extension', at });
      logLine({ event: 'extension.reload_requested', subscribers: count, source: 'telegram' });
      return { ok: true, subscribers: count, at };
    },
    restartBridge: () => {
      const scriptPath = path.join(HERE, 'restart-bridge-linux.sh');
      const cmd = `sleep 1; KEEP_AWAKE=1 bash "${scriptPath}" > /tmp/bridge-restart.log 2>&1`;
      try {
        // Launch in a separate transient systemd user unit so `systemctl --user stop/restart chatcmd-bridge.service`
        // does not kill the restart script inside chatcmd-bridge.service's cgroup.
        const child = spawn(
          'systemd-run',
          ['--user', '--quiet', '--collect', '--', 'bash', '-c', cmd],
          { stdio: 'ignore', detached: true }
        );
        child.on('error', () => {
          try {
            const fb = spawn('setsid', ['-f', 'bash', '-c', cmd], { stdio: 'ignore', detached: true });
            fb.unref?.();
          } catch {}
        });
        child.unref?.();
      } catch {
        try {
          const fb = spawn('setsid', ['-f', 'bash', '-c', cmd], { stdio: 'ignore', detached: true });
          fb.unref?.();
        } catch {}
      }
    }
  }
});

// ---------------------------------------------------------------- operator page

function operatorPage(conversationId) {
  return `<!doctype html>
<html lang="vi">
<head>
<meta charset="utf-8">
<title>ChatCMD Activity Panel</title>
<style>
  :root { color-scheme: dark; }
  * { box-sizing: border-box; }
  body { font: 13px/1.5 system-ui, -apple-system, sans-serif; margin: 0; background: #0f1115; color: #e2e8f0; display: flex; flex-direction: column; height: 100vh; }
  header { padding: 12px 18px; background: #161922; border-bottom: 1px solid #262b38; display: flex; flex-wrap: wrap; gap: 10px; align-items: center; justify-content: space-between; }
  .title-row { display: flex; align-items: center; gap: 10px; }
  h1 { font-size: 15px; margin: 0; font-weight: 600; }
  .badge { font-size: 11px; padding: 2px 8px; border-radius: 999px; background: #232836; color: #94a3b8; border: 1px solid #31384a; }
  .badge.ok { background: rgba(16,185,129,.14); color: #34d399; border-color: rgba(16,185,129,.35); }
  .badge.pin { background: rgba(245,158,11,.14); color: #fbbf24; border-color: rgba(245,158,11,.35); }
  .badge.warn { background: rgba(239,68,68,.14); color: #f87171; border-color: rgba(239,68,68,.35); }
  .toolbar { padding: 10px 18px; background: #13161e; border-bottom: 1px solid #262b38; display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
  select, textarea, button { font: inherit; border-radius: 7px; border: 1px solid #2e3446; background: #1b202c; color: #e2e8f0; }
  select { padding: 6px 10px; min-width: 280px; max-width: 440px; }
  button { padding: 6px 11px; cursor: pointer; transition: background .15s; }
  button:hover { background: #262d3d; }
  button.primary { background: #2563eb; border-color: #3b82f6; color: #fff; font-weight: 500; }
  button.primary:hover { background: #1d4ed8; }
  button.active-toggle { background: rgba(16,185,129,.16); border-color: rgba(16,185,129,.45); color: #34d399; }
  button.pin-toggle { background: rgba(245,158,11,.16); border-color: rgba(245,158,11,.45); color: #fbbf24; }
  #log { flex: 1; overflow-y: auto; padding: 14px 18px; display: flex; flex-direction: column; gap: 6px; }
  .ev { padding: 7px 10px; border-radius: 7px; background: #161922; border: 1px solid #222736; white-space: pre-wrap; word-break: break-word; }
  .ev-head { display: flex; justify-content: space-between; font-size: 11px; color: #64748b; margin-bottom: 2px; }
  .ev.progress { border-left: 3px solid #10b981; background: #131d1b; }
  .ev.tool { border-left: 3px solid #3b82f6; }
  .ev.error { border-left: 3px solid #ef4444; background: #211518; }
  .ev.queue { border-left: 3px solid #f59e0b; }
  footer { padding: 12px 18px; background: #161922; border-top: 1px solid #262b38; display: flex; gap: 10px; align-items: flex-end; }
  textarea { flex: 1; padding: 8px 10px; resize: vertical; min-height: 40px; max-height: 140px; }
  .meta { font-size: 11px; color: #94a3b8; }
</style>
</head>
<body>
<header>
  <div class="title-row">
    <h1>ChatCMD Activity Panel</h1>
    <span id="wsBadge" class="badge">Connecting…</span>
    <span id="verifiedBadge" class="badge">—</span>
    <span id="streakBadge" class="badge">Streak: 0</span>
  </div>
  <div class="meta" id="wsPath">Workspace: …</div>
</header>
<div class="toolbar">
  <select id="convSelect"><option value="">Đang tải danh sách hội thoại…</option></select>
  <button id="btnContinuous" type="button">Continuous: —</button>
  <button id="btnPin" type="button">Pin routing: —</button>
  <button id="btnStop" type="button" title="Dừng agent_continuous_wait đang treo">Stop wait</button>
  <button id="btnClearQueue" type="button" title="Xoá tin nhắn đang chờ trong queue">Clear queue (0)</button>
  <button id="btnClearLog" type="button" title="Xoá nhật ký hiển thị">Clear log</button>
</div>
<div id="log"></div>
<footer>
  <textarea id="msg" rows="2" placeholder="Nhập lệnh gửi vào hàng đợi continuous (Enter để gửi, Shift+Enter xuống dòng)…"></textarea>
  <button id="send" class="primary" type="button">Gửi lệnh</button>
</footer>
<script>
let cid = ${JSON.stringify(conversationId)};
let panelState = null;
const logEl = document.getElementById('log');
const convSelect = document.getElementById('convSelect');
const btnContinuous = document.getElementById('btnContinuous');
const btnPin = document.getElementById('btnPin');
const btnClearQueue = document.getElementById('btnClearQueue');

function shortUrl(u) {
  return String(u || '').replace(/^https:\/\/(chatgpt\.com\/c\/|gemini\.google\.com\/)/, '');
}

async function loadPanelState() {
  const r = await fetch('/api/activity/v1/panel-state' + (cid ? '?conversationId=' + encodeURIComponent(cid) : ''));
  if (!r.ok) return;
  panelState = await r.json();
  document.getElementById('wsPath').textContent = 'Workspace: ' + (panelState.workspace || '');
  const list = panelState.conversations || [];
  if (!cid && list.length) {
    const preferred = list.find(c => c.pinned) || list.find(c => c.active) || list[0];
    cid = preferred.id;
    history.replaceState(null, '', '/activity?conversation=' + encodeURIComponent(cid));
  }
  convSelect.innerHTML = '';
  if (!list.length) {
    const opt = document.createElement('option');
    opt.value = '';
    opt.textContent = '(Chưa có hội thoại nào được ghép nối)';
    convSelect.appendChild(opt);
  } else {
    for (const c of list) {
      const opt = document.createElement('option');
      opt.value = c.id;
      const tags = [c.provider?.toUpperCase() || 'WEB'];
      if (c.slots && c.slots.length) tags.push('SLOT:' + c.slots.join(','));
      if (c.pinned) tags.push('PIN');
      if (c.live) tags.push('LIVE');
      tags.push(c.continuous ? 'CHAT' : 'TASK');
      opt.textContent = '[' + tags.join(' · ') + '] ' + shortUrl(c.url);
      if (c.id === cid) opt.selected = true;
      convSelect.appendChild(opt);
    }
  }
  const cur = list.find(c => c.id === cid) || null;
  const vBadge = document.getElementById('verifiedBadge');
  const sBadge = document.getElementById('streakBadge');
  if (cur) {
    vBadge.textContent = cur.verified ? 'Verified' : 'Unverified';
    vBadge.className = 'badge ' + (cur.verified ? 'ok' : 'warn');
    if (cur.continuous) {
      sBadge.textContent = 'Tool streak: ' + (cur.turnToolStreak || 0);
      sBadge.className = 'badge ' + ((cur.turnToolStreak || 0) >= 8 ? 'warn' : '');
    } else {
      sBadge.textContent = 'Task mode: ∞ tools';
      sBadge.className = 'badge ok';
    }
    btnContinuous.textContent = 'Continuous: ' + (cur.continuous ? 'BẬT' : 'TẮT');
    btnContinuous.className = cur.continuous ? 'active-toggle' : '';
    btnPin.textContent = cur.pinned ? 'Đã ghim (Pinned)' : 'Ghim tab này';
    btnPin.className = cur.pinned ? 'pin-toggle' : '';
    btnClearQueue.textContent = 'Clear queue (' + (cur.queueLength || 0) + ')';
  } else {
    vBadge.textContent = 'Chưa chọn tab';
    vBadge.className = 'badge';
  }
}

function renderEvents(events) {
  const atBottom = logEl.scrollHeight - logEl.scrollTop - logEl.clientHeight < 60;
  logEl.innerHTML = '';
  for (const e of events) {
    const evName = e.payload?.event || e.kind;
    const div = document.createElement('div');
    let cls = 'ev';
    if (e.kind === 'progress' && evName === 'progress') cls += ' progress';
    else if (e.payload?.status === 'failed' || evName.includes('error')) cls += ' error';
    else if (evName.startsWith('message.')) cls += ' queue';
    else if (e.kind === 'tool') cls += ' tool';
    div.className = cls;

    const head = document.createElement('div');
    head.className = 'ev-head';
    head.innerHTML = '<span>#' + e.sequence + ' · ' + evName + '</span><span>' + new Date(e.at).toLocaleTimeString() + '</span>';
    const body = document.createElement('div');
    body.textContent = e.payload?.message || e.title || '';
    div.appendChild(head);
    div.appendChild(body);
    logEl.appendChild(div);
  }
  if (atBottom) logEl.scrollTop = logEl.scrollHeight;
}

async function refresh() {
  await loadPanelState();
  if (!cid) return;
  const r = await fetch('/api/activity/v1/conversations/' + cid + '/events?limit=120');
  if (!r.ok) return;
  const data = await r.json();
  renderEvents(data.events || []);
}

convSelect.onchange = () => {
  cid = convSelect.value;
  if (cid) history.replaceState(null, '', '/activity?conversation=' + encodeURIComponent(cid));
  refresh();
};

btnContinuous.onclick = async () => {
  if (!cid || !panelState) return;
  const cur = (panelState.conversations || []).find(c => c.id === cid);
  if (!cur) return;
  await fetch('/api/activity/v1/conversations/' + cid + '/continuous', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ enabled: !cur.continuous })
  });
  refresh();
};

btnPin.onclick = async () => {
  if (!cid || !panelState) return;
  const cur = (panelState.conversations || []).find(c => c.id === cid);
  if (!cur) return;
  await fetch('/api/activity/v1/pin', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ conversationId: cid, provider: cur.provider, pinned: !cur.pinned })
  });
  refresh();
};

btnStop.onclick = async () => {
  if (!cid) return;
  await fetch('/api/activity/v1/conversations/' + cid + '/stop', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ reason: 'operator-panel' })
  });
  refresh();
};

btnClearQueue.onclick = async () => {
  if (!cid) return;
  const q = await fetch('/api/activity/v1/conversations/' + cid + '/immediate').then(r => r.json());
  for (const m of q.messages || []) {
    await fetch('/api/activity/v1/conversations/' + cid + '/immediate/' + encodeURIComponent(m.id), { method: 'DELETE' });
  }
  refresh();
};

document.getElementById('btnClearLog').onclick = async () => {
  if (!cid) return;
  await fetch('/api/activity/v1/conversations/' + cid + '/events', { method: 'DELETE' });
  refresh();
};

async function sendMessage() {
  const box = document.getElementById('msg');
  const content = box.value.trim();
  if (!content || !cid) return;
  box.value = '';
  await fetch('/api/activity/v1/conversations/' + cid + '/immediate', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ content })
  });
  refresh();
}

document.getElementById('send').onclick = sendMessage;
document.getElementById('msg').addEventListener('keydown', e => {
  if (e.key === 'Enter' && !e.shiftKey) {
    e.preventDefault();
    sendMessage();
  }
});

function connectWs() {
  const badge = document.getElementById('wsBadge');
  const ws = new WebSocket((location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/api/activity/v1/stream');
  ws.onopen = () => { badge.textContent = 'Live WS'; badge.className = 'badge ok'; };
  ws.onmessage = () => refresh();
  ws.onclose = () => { badge.textContent = 'Polling'; badge.className = 'badge'; setTimeout(connectWs, 3000); };
}

connectWs();
setInterval(refresh, 2500);
refresh();
</script>
</body>
</html>`;
}

// ---------------------------------------------------------------- server

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || '127.0.0.1'}`);
  try {
    if (url.pathname.startsWith('/mcp/')) {
      const rest = url.pathname.slice('/mcp/'.length).replace(/\/+$/, '');
      const queryProfile = url.searchParams.get('profile');
      // Supported routes:
      //   /mcp/<token>
      //   /mcp/<token>/s/<slot>
      //   /mcp/<token>/p/<profile>  or  /mcp/<token>/<profile>
      //   /mcp/<token>/p/<profile>/s/<slot>  or  /mcp/<token>/<profile>/s/<slot>
      const profileSlotMatch = rest.match(/^([^/]+)\/(?:p\/)?(full|dev|pc|research)\/s\/([A-Za-z0-9_-]{1,32})$/);
      if (profileSlotMatch) {
        return await handleMcp(req, res, profileSlotMatch[1], profileSlotMatch[3], profileSlotMatch[2]);
      }
      const profileOnlyMatch = rest.match(/^([^/]+)\/(?:p\/)?(full|dev|pc|research)$/);
      if (profileOnlyMatch) {
        return await handleMcp(req, res, profileOnlyMatch[1], null, profileOnlyMatch[2]);
      }
      const slotMatch = rest.match(/^([^/]+)\/s\/([A-Za-z0-9_-]{1,32})$/);
      if (slotMatch) {
        return await handleMcp(req, res, slotMatch[1], slotMatch[2], queryProfile || 'full');
      }
      return await handleMcp(req, res, rest, null, queryProfile || 'full');
    }
    if (url.pathname === '/api/activity/v1/stream') {
      return sendJson(res, 426, { error: 'websocket upgrade required' });
    }
    if (url.pathname === '/activity' || url.pathname.startsWith('/api/')) {
      return await handleActivity(req, res, url);
    }
    if (url.pathname === '/health') return sendJson(res, 200, { ok: true });
    return sendText(res, 404, 'not found');
  } catch (error) {
    console.error('[bridge]', error);
    return sendJson(res, 500, { error: String(error.message || error) });
  }
});

server.on('upgrade', (req, socket) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  if (url.pathname !== '/api/activity/v1/stream') return socket.destroy();
  attachWebSocket(req, socket);
});

// Prevent OS sleep/suspend (Windows Modern Standby, Linux systemd-logind s2idle/S3,
// macOS idle sleep) from freezing CPU/RAM/Wi-Fi/Edge/Telegram when the screen locks
// or turns off. Allows display blanking/locking to save power while keeping the system awake.
let keepAwakeChild = null;
let sessionInhibitChild = null;
const keepAwakeState = {
  enabled: KEEP_AWAKE,
  active: false,
  platform: process.platform,
  method: null,
  what: null,
  pid: null,
  sessionInhibitActive: false,
  sessionInhibitPid: null,
  error: null
};
function getKeepAwakeStatus() {
  return { ...keepAwakeState };
}
function startKeepAwake(force = false) {
  if ((!KEEP_AWAKE && !force) || keepAwakeChild) return;
  keepAwakeState.error = null;
  if (process.platform === 'win32') {
    const ps = [
      '$sig = "[DllImport(\"kernel32.dll\", SetLastError=true)] public static extern uint SetThreadExecutionState(uint esFlags);";',
      '$k32 = Add-Type -MemberDefinition $sig -Name "BridgeKeepAwake" -Namespace "Win32" -PassThru;',
      '$ES_CONTINUOUS = [uint32]2147483648;',
      '$ES_SYSTEM_REQUIRED = [uint32]1;',
      'while ($true) { [void]$k32::SetThreadExecutionState($ES_CONTINUOUS -bor $ES_SYSTEM_REQUIRED); Start-Sleep -Seconds 30 }'
    ].join(' ');
    try {
      keepAwakeChild = spawn('powershell.exe', ['-NoProfile', '-WindowStyle', 'Hidden', '-Command', ps], {
        stdio: 'ignore',
        windowsHide: true
      });
      keepAwakeChild.unref?.();
      keepAwakeState.method = 'win32:SetThreadExecutionState';
      keepAwakeState.what = 'ES_SYSTEM_REQUIRED';
      keepAwakeState.pid = keepAwakeChild.pid || null;
      keepAwakeState.active = Boolean(keepAwakeChild.pid);
      keepAwakeChild.on('error', (err) => {
        keepAwakeState.active = false;
        keepAwakeState.pid = null;
        keepAwakeState.error = String(err.message || err);
        keepAwakeChild = null;
        logLine({ event: 'power.keep_awake_error', platform: 'win32', error: keepAwakeState.error });
      });
      keepAwakeChild.on('exit', () => {
        keepAwakeState.active = false;
        keepAwakeState.pid = null;
        keepAwakeChild = null;
      });
      logLine({ event: 'power.keep_awake_started', platform: 'win32', pid: keepAwakeChild.pid });
    } catch (err) {
      keepAwakeState.error = String(err.message || err);
      logLine({ event: 'power.keep_awake_error', platform: 'win32', error: keepAwakeState.error });
    }
    return;
  }
  if (process.platform === 'linux') {
    // Use systemd-inhibit wrapping `cat` with an open stdin pipe:
    // - Holds a systemd-logind block inhibitor (default: sleep:idle:handle-lid-switch)
    // - Still lets X11/Cinnamon lock & blank the screen (DPMS)
    // - Auto-releases immediately if Node exits or is SIGKILLed (EOF closes `cat`)
    const what = KEEP_AWAKE_WHAT || 'sleep:idle:handle-lid-switch';
    const args = [
      `--what=${what}`,
      '--who=ChatCMD Bridge',
      '--why=Keep CPU/RAM/network awake for Telegram and AI bridge',
      '--mode=block',
      'cat'
    ];
    try {
      const child = spawn('systemd-inhibit', args, {
        stdio: ['pipe', 'ignore', 'pipe']
      });
      keepAwakeChild = child;
      keepAwakeState.method = 'linux:systemd-inhibit';
      keepAwakeState.what = what;
      keepAwakeState.pid = child.pid || null;
      keepAwakeState.active = Boolean(child.pid);
      let errBuf = '';
      child.stderr?.on('data', (chunk) => {
        if (errBuf.length < 512) errBuf += chunk.toString('utf8');
      });
      child.stdin?.on('error', () => {});
      child.on('error', (err) => {
        keepAwakeState.active = false;
        keepAwakeState.pid = null;
        keepAwakeState.error = String(err.message || err);
        keepAwakeChild = null;
        logLine({ event: 'power.keep_awake_error', platform: 'linux', error: keepAwakeState.error });
      });
      child.on('exit', (code, signal) => {
        keepAwakeState.active = false;
        keepAwakeState.pid = null;
        if (code && code !== 0 && !closing) {
          keepAwakeState.error = errBuf.trim() || `exited with code ${code}`;
          logLine({ event: 'power.keep_awake_exit', platform: 'linux', code, signal, error: keepAwakeState.error });
        }
        keepAwakeChild = null;
      });
      logLine({ event: 'power.keep_awake_started', platform: 'linux', method: 'systemd-inhibit', what, pid: child.pid });
    } catch (err) {
      keepAwakeState.error = String(err.message || err);
      logLine({ event: 'power.keep_awake_error', platform: 'linux', error: keepAwakeState.error });
    }
    // Also inhibit Cinnamon/GNOME SessionManager suspend (flag 4 = suspend only;
    // display blanking/locking still works). Auto-releases on stdin EOF/exit.
    if (!sessionInhibitChild && process.env.DBUS_SESSION_BUS_ADDRESS) {
      const py = [
        'import sys',
        'from gi.repository import Gio, GLib',
        'bus = Gio.bus_get_sync(Gio.BusType.SESSION, None)',
        'res = bus.call_sync("org.gnome.SessionManager", "/org/gnome/SessionManager", "org.gnome.SessionManager", "Inhibit", GLib.Variant("(susu)", ("ChatCMD Bridge", 0, "Keep CPU/RAM/network awake for Telegram and AI bridge", 4)), GLib.VariantType("(u)"), Gio.DBusCallFlags.NONE, -1, None)',
        'cookie = res.unpack()[0]',
        'try:',
        '    sys.stdin.read()',
        'finally:',
        '    try: bus.call_sync("org.gnome.SessionManager", "/org/gnome/SessionManager", "org.gnome.SessionManager", "Uninhibit", GLib.Variant("(u)", (cookie,)), None, Gio.DBusCallFlags.NONE, -1, None)',
        '    except Exception: pass'
      ].join('\n');
      try {
        const sChild = spawn('python3', ['-c', py], { stdio: ['pipe', 'ignore', 'ignore'] });
        sessionInhibitChild = sChild;
        keepAwakeState.sessionInhibitPid = sChild.pid || null;
        keepAwakeState.sessionInhibitActive = Boolean(sChild.pid);
        sChild.stdin?.on('error', () => {});
        sChild.on('error', () => {
          keepAwakeState.sessionInhibitActive = false;
          keepAwakeState.sessionInhibitPid = null;
          sessionInhibitChild = null;
        });
        sChild.on('exit', () => {
          keepAwakeState.sessionInhibitActive = false;
          keepAwakeState.sessionInhibitPid = null;
          sessionInhibitChild = null;
        });
        logLine({ event: 'power.session_inhibit_started', platform: 'linux', pid: sChild.pid });
      } catch {}
    }
    return;
  }
  if (process.platform === 'darwin') {
    try {
      const child = spawn('caffeinate', ['-i', '-s', '-w', String(process.pid)], { stdio: 'ignore' });
      keepAwakeChild = child;
      child.unref?.();
      keepAwakeState.method = 'darwin:caffeinate';
      keepAwakeState.what = 'idle:system';
      keepAwakeState.pid = child.pid || null;
      keepAwakeState.active = Boolean(child.pid);
      child.on('error', (err) => {
        keepAwakeState.active = false;
        keepAwakeState.pid = null;
        keepAwakeState.error = String(err.message || err);
        keepAwakeChild = null;
      });
      child.on('exit', () => {
        keepAwakeState.active = false;
        keepAwakeState.pid = null;
        keepAwakeChild = null;
      });
      logLine({ event: 'power.keep_awake_started', platform: 'darwin', pid: child.pid });
    } catch (err) {
      keepAwakeState.error = String(err.message || err);
      logLine({ event: 'power.keep_awake_error', platform: 'darwin', error: keepAwakeState.error });
    }
  }
}
function stopKeepAwake() {
  if (keepAwakeChild) {
    try { keepAwakeChild.stdin?.end(); } catch {}
    try { keepAwakeChild.kill(); } catch {}
    keepAwakeChild = null;
    keepAwakeState.active = false;
    keepAwakeState.pid = null;
  }
  if (sessionInhibitChild) {
    try { sessionInhibitChild.stdin?.end(); } catch {}
    try { sessionInhibitChild.kill(); } catch {}
    sessionInhibitChild = null;
    keepAwakeState.sessionInhibitActive = false;
    keepAwakeState.sessionInhibitPid = null;
  }
}

server.listen(PORT, '127.0.0.1', () => {
  loadState();
  console.log(`ChatCMD bridge listening on http://127.0.0.1:${PORT}`);
  console.log(`MCP endpoint:  http://127.0.0.1:${PORT}/mcp/${MCP_TOKEN}`);
  console.log(`Activity API:  http://127.0.0.1:${PORT}/api/activity/v1/capabilities`);
  console.log(`Workspace:     ${WORKSPACE}`);
  console.log(`Research dir:  ${research.researchDir}`);
  console.log(`Auto-adopt:    ${AUTO_ADOPT ? 'on' : 'off'}   heartbeat: ${HEARTBEAT_MS}ms`);
  console.log(`CUA driver:    ${cua ? cua.bin || '(not found — set CUA_DRIVER_BIN)' : 'disabled (CUA=0)'}`);
  startKeepAwake();
  console.log(`Keep-awake:    ${keepAwakeState.active ? `on (${keepAwakeState.method}, what=${keepAwakeState.what}, pid=${keepAwakeState.pid})` : (KEEP_AWAKE ? `inactive (${keepAwakeState.error || 'unsupported platform'})` : 'off (KEEP_AWAKE=0)')}`);
  telegram.start();
});

// The driver is a child process; leaving it orphaned would keep input hooks and
// the agent cursor alive after the bridge exits.
let closing = false;
function flushState() {
  try {
    fs.mkdirSync(path.dirname(STATE_FILE), { recursive: true });
    fs.writeFileSync(STATE_FILE, JSON.stringify(snapshot()));
  } catch (error) {
    console.error('[state] flush failed', error.message);
  }
}
function shutdown(signal) {
  if (closing) return;
  closing = true;
  logLine({ event: 'server.shutdown', signal });
  if (saveTimer) {
    clearTimeout(saveTimer);
    saveTimer = null;
  }
  devtools.stopAll();
  swarm.shutdown();
  stopKeepAwake();
  telegram.stop();
  flushState();
  Promise.resolve(cua?.close()).finally(() => process.exit(0));
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGHUP', () => shutdown('SIGHUP'));
