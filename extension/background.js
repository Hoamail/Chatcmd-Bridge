// Service worker: the only place that talks to the local bridge.
// Content scripts are subject to the page origin; the worker is not.

const API_BASE = 'http://127.0.0.1:9998/api/activity/v1';
const WS_URL = 'ws://127.0.0.1:9998/api/activity/v1/stream';
const FIXED_PAIR_CODE = '5471A96D';
const KEEPALIVE_ALARM = 'cmd-bridge-keepalive';

const CHATGPT_URL_RE = /^(https:\/\/chatgpt\.com\/c\/[0-9a-f-]{36})\/?(?:[?#].*)?$/i;
const GEMINI_URL_RE = /^https:\/\/gemini\.google\.com\/(?:u\/\d+\/)?(app|gem|g)\/([A-Za-z0-9_-]{6,})\/?(?:[?#].*)?$/i;

function cleanConversationUrl(value) {
  if (typeof value !== 'string') return null;
  const raw = value.trim().replace(/^[<]+|[>]+$/g, '');
  const cg = raw.match(CHATGPT_URL_RE);
  if (cg) return cg[1];
  const gm = raw.match(GEMINI_URL_RE);
  if (gm) return `https://gemini.google.com/${gm[1].toLowerCase()}/${gm[2]}`;
  return null;
}

function notify(title, messageBody) {
  return new Promise(resolve => {
    chrome.notifications.create(
      { type: 'basic', iconUrl: 'icon.png', title, message: String(messageBody).slice(0, 160) },
      () => resolve()
    );
  });
}

async function api(path, init = {}) {
  const response = await fetch(API_BASE + path, {
    ...init,
    cache: 'no-store',
    credentials: 'omit',
    headers: { 'content-type': 'application/json', ...(init.headers || {}) },
    signal: AbortSignal.timeout(15000)
  });
  const text = await response.text();
  let value = null;
  try {
    value = text ? JSON.parse(text) : null;
  } catch {
    value = text;
  }
  if (!response.ok) {
    const error = new Error(value?.error || `HTTP ${response.status}`);
    error.status = response.status;
    throw error;
  }
  return value;
}

// Reloading the unpacked extension orphans the content scripts that are already
// running in open tabs: they keep their old JS context, chrome.runtime calls
// throw, and the tab silently stops announcing (so the bridge loses the active
// tab and every new MCP session is rejected). Re-inject on install/startup; the
// script is idempotent through its __cmdBridgeMount guard.
const MAX_PROTECTED_TABS = 12;
const PROTECTED_TAB_IDLE_MS = 30 * 60 * 1000;
const protectedTabs = new Map(); // tabId -> lastTouchedAt

async function pruneProtectedTabs(now = Date.now()) {
  if (protectedTabs.size <= MAX_PROTECTED_TABS) return;
  const entries = [...protectedTabs.entries()].sort((a, b) => a[1] - b[1]);
  for (const [tid, ts] of entries) {
    if (protectedTabs.size <= MAX_PROTECTED_TABS) break;
    if (now - ts < PROTECTED_TAB_IDLE_MS && protectedTabs.size <= MAX_PROTECTED_TABS + 4) continue;
    try {
      const tab = await chrome.tabs.get(tid);
      if (tab?.active) {
        protectedTabs.set(tid, now);
        continue;
      }
      await chrome.tabs.update(tid, { autoDiscardable: true });
    } catch {}
    protectedTabs.delete(tid);
  }
}

async function releaseBackgroundTabs() {
  let released = 0;
  for (const [tid] of [...protectedTabs.entries()]) {
    try {
      const tab = await chrome.tabs.get(tid);
      if (tab?.active) continue;
      await chrome.tabs.update(tid, { autoDiscardable: true });
      protectedTabs.delete(tid);
      released += 1;
    } catch {
      protectedTabs.delete(tid);
    }
  }
  return released;
}

async function protectTabFromSleep(tabId) {
  if (tabId == null) return;
  protectedTabs.set(tabId, Date.now());
  try {
    await chrome.tabs.update(tabId, { autoDiscardable: false });
  } catch {
    protectedTabs.delete(tabId);
    return;
  }
  await pruneProtectedTabs();
}

async function ensureContentScripts() {
  let tabs = [];
  try {
    tabs = await chrome.tabs.query({ url: ['https://chatgpt.com/*', 'https://gemini.google.com/*'] });
  } catch {
    return;
  }
  for (const tab of tabs) {
    if (tab.id == null) continue;
    await protectTabFromSleep(tab.id);
    if (tab.discarded) continue;
    try {
      await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['content.js'] });
    } catch {
      // chrome:// pages, discarded tabs, or no host permission for that URL.
    }
  }
}

// Automatically protect newly opened or navigated ChatGPT/Gemini tabs from Edge Sleeping Tabs
chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  const url = changeInfo.url || tab?.url || '';
  if (url.startsWith('https://chatgpt.com/') || url.startsWith('https://gemini.google.com/')) {
    protectTabFromSleep(tabId);
  }
});

chrome.tabs.onRemoved.addListener(tabId => {
  protectedTabs.delete(tabId);
});

// ---------------------------------------------------------------- Telegram auto-inject dispatch

/** jobId -> dispatchedAt timestamp */
const dispatchedJobs = new Map();

function pruneDispatchedJobs() {
  const cutoff = Date.now() - 5 * 60 * 1000;
  for (const [id, at] of dispatchedJobs) {
    if (at < cutoff) dispatchedJobs.delete(id);
  }
}

/** tabId -> expiresAt timestamp for background reply-nudge polling while locked */
const activeReplyWatchTabs = new Map();

async function waitForTabComplete(tabId, timeoutMs = 15000) {
  return new Promise(resolve => {
    let done = false;
    const finish = ok => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      chrome.tabs.onUpdated.removeListener(onUpd);
      resolve(ok);
    };
    const onUpd = (id, info) => {
      if (id === tabId && info.status === 'complete') finish(true);
    };
    const timer = setTimeout(() => finish(false), timeoutMs);
    chrome.tabs.onUpdated.addListener(onUpd);
  });
}

async function sendInjectToTab(tab, job) {
  const tabId = tab.id;
  await protectTabFromSleep(tabId);
  try { await chrome.tabs.update(tabId, { active: true }); } catch {}

  // If Edge Sleeping Tabs / Memory Saver discarded this tab while locked, wake it by reloading.
  if (tab.discarded) {
    try {
      const waitLoad = waitForTabComplete(tabId, 15000);
      await chrome.tabs.reload(tabId);
      await waitLoad;
      await new Promise(r => setTimeout(r, 1200));
    } catch {
      return false;
    }
  }

  try {
    const res = await chrome.tabs.sendMessage(tabId, { type: 'cmd.injectPrompt', job });
    if (res?.ok) {
      activeReplyWatchTabs.set(tabId, Date.now() + 60 * 60 * 1000);
      return true;
    }
  } catch {
    // Content script might have been orphaned by extension reload or tab wake; re-inject and retry once.
  }

  try {
    await chrome.scripting.executeScript({ target: { tabId }, files: ['content.js'] });
    await new Promise(r => setTimeout(r, 250));
    const res = await chrome.tabs.sendMessage(tabId, { type: 'cmd.injectPrompt', job });
    if (res?.ok) {
      activeReplyWatchTabs.set(tabId, Date.now() + 60 * 60 * 1000);
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

async function nudgeActiveReplyTabs() {
  const now = Date.now();
  for (const [tabId, exp] of activeReplyWatchTabs) {
    if (exp < now) {
      activeReplyWatchTabs.delete(tabId);
      continue;
    }
    try {
      const res = await chrome.tabs.sendMessage(tabId, { type: 'cmd.checkReply' });
      if (res?.idle) activeReplyWatchTabs.delete(tabId);
    } catch {
      activeReplyWatchTabs.delete(tabId);
    }
  }
}

/** canonicalUrl -> openedAt timestamp to avoid opening duplicate tabs */
const openingTabs = new Map();

async function ensureTabOpenForUrl(rawUrl) {
  const canonical = cleanConversationUrl(rawUrl);
  if (!canonical) return null;

  let tabs = [];
  try {
    tabs = await chrome.tabs.query({ url: ['https://chatgpt.com/*', 'https://gemini.google.com/*'] });
  } catch {
    return null;
  }

  const existing = tabs.find(t => t.id != null && cleanConversationUrl(t.url || '') === canonical);
  if (existing) {
    await protectTabFromSleep(existing.id);
    if (existing.discarded) {
      try {
        const waitLoad = waitForTabComplete(existing.id, 15000);
        await chrome.tabs.reload(existing.id);
        await waitLoad;
        await new Promise(r => setTimeout(r, 1200));
      } catch {}
    }
    return existing;
  }

  const lastOpen = openingTabs.get(canonical) || 0;
  if (Date.now() - lastOpen < 20000) return null;
  openingTabs.set(canonical, Date.now());

  try {
    const created = await chrome.tabs.create({ url: canonical, active: false });
    if (created?.id == null) return null;
    await protectTabFromSleep(created.id);
    await waitForTabComplete(created.id, 18000);
    await new Promise(r => setTimeout(r, 1800));
    try {
      await chrome.scripting.executeScript({ target: { tabId: created.id }, files: ['content.js'] });
    } catch {}
    return created;
  } catch {
    return null;
  }
}

function arrayBufferToBase64(buf) {
  const bytes = new Uint8Array(buf);
  const chunk = 0x8000;
  let binary = '';
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}



let pulseWorkerTabId = null;
let activePulseJobId = null;

async function getStoredPulseWorkerId() {
  if (pulseWorkerTabId != null) return pulseWorkerTabId;
  try {
    const data = await chrome.storage.local.get('pulseWorkerTabId');
    if (typeof data?.pulseWorkerTabId === 'number') {
      pulseWorkerTabId = data.pulseWorkerTabId;
      return pulseWorkerTabId;
    }
  } catch {}
  return null;
}

async function setStoredPulseWorkerId(tabId) {
  pulseWorkerTabId = tabId;
  try {
    if (tabId == null) {
      await chrome.storage.local.remove('pulseWorkerTabId');
    } else {
      await chrome.storage.local.set({ pulseWorkerTabId: tabId });
    }
  } catch {}
}

function sendTabMessageTimeout(tabId, msg, timeoutMs = 800) {
  return Promise.race([
    chrome.tabs.sendMessage(tabId, msg).catch(() => null),
    new Promise(resolve => setTimeout(() => resolve(null), timeoutMs))
  ]);
}

async function waitForPulseEditor(tabId, maxMs = 15000) {
  const deadline = Date.now() + maxMs;
  while (Date.now() < deadline) {
    let r = await sendTabMessageTimeout(tabId, { type: 'cmd.pulseReady' }, 1000);
    if (!r) {
      await Promise.race([
        chrome.scripting.executeScript({ target: { tabId }, files: ['content.js'] }).catch(() => {}),
        new Promise(res => setTimeout(res, 2000))
      ]);
      await new Promise(res => setTimeout(res, 250));
      r = await sendTabMessageTimeout(tabId, { type: 'cmd.pulseReady' }, 1000);
    }
    if (r?.hasEditor) return true;
    await new Promise(res => setTimeout(res, 300));
  }
  return false;
}

async function ensurePulseWorkerTab() {
  // 1. Reuse ONLY our own tracked worker tab (persisted in chrome.storage.local -> survives extension reload, never hijacks user-pinned tabs!)
  const trackedId = await getStoredPulseWorkerId();
  if (trackedId != null) {
    try {
      const existing = await chrome.tabs.get(trackedId);
      if (existing && /^https:\/\/gemini\.google\.com\//.test(existing.url || '')) {
        return existing;
      }
    } catch {}
    await setStoredPulseWorkerId(null);
  }
  // 2. Parallel fast probe (max 600ms) for any tab carrying our sessionStorage worker marker
  try {
    const allGem = await chrome.tabs.query({ url: ['https://gemini.google.com/*'] });
    const probes = await Promise.all(
      allGem.filter(t => t.id != null && !t.discarded).map(async t => {
        const r = await sendTabMessageTimeout(t.id, { type: 'cmd.pulseReady' }, 600);
        return r?.isWorker ? t : null;
      })
    );
    const found = probes.find(Boolean);
    if (found?.id != null) {
      await setStoredPulseWorkerId(found.id);
      return found;
    }
  } catch {}
  // 3. Create ONE dedicated silent background worker (minimized window if Edge has 0 open windows!)
  let wins = [];
  try {
    wins = await chrome.windows.getAll({ windowTypes: ['normal'] });
  } catch {}

  let created = null;
  if (wins.length === 0) {
    const w = await chrome.windows.create({
      url: 'https://gemini.google.com/app',
      focused: false,
      state: 'minimized'
    });
    created = w?.tabs?.[0] || null;
    if (created?.id != null) {
      await chrome.tabs.update(created.id, { pinned: true }).catch(() => {});
    }
  } else {
    created = await chrome.tabs.create({
      url: 'https://gemini.google.com/app',
      active: false,
      pinned: true
    });
  }
  if (!created?.id) return null;
  await setStoredPulseWorkerId(created.id);
  await waitForTabComplete(created.id, 15000);
  return created;
}

async function handlePulseStop(jobId) {
  const tid = await getStoredPulseWorkerId();
  if (tid != null) {
    await chrome.tabs.sendMessage(tid, { type: 'cmd.pulseStop', jobId }).catch(() => {});
  }
  if (!jobId || activePulseJobId === jobId) {
    activePulseJobId = null;
  }
}

async function handlePulseHeadlessJob(job) {
  if (!job?.id || !job?.content) return;
  const reportStage = (msg) =>
    api('/pulse/partial', {
      method: 'POST',
      body: JSON.stringify({ jobId: job.id, content: '', conversationUrl: msg })
    }).catch(() => {});

  try {
    let tab = await ensurePulseWorkerTab();
    if (!tab?.id) {
      await reportStage('ERR:no_worker_tab');
      return;
    }

    let ready = await waitForPulseEditor(tab.id, 6000);
    if (!ready) {
      // Stored worker tab may be wedged/discarded — discard ID and spawn a fresh worker tab
      await setStoredPulseWorkerId(null);
      tab = await ensurePulseWorkerTab();
      if (!tab?.id) {
        await reportStage('ERR:no_worker_tab');
        return;
      }
      ready = await waitForPulseEditor(tab.id, 15000);
    }
    if (!ready) {
      await reportStage('ERR:editor_not_ready');
      return;
    }

    // Isolate this worker tab from MCP/Telegram active-tab routing
    await sendTabMessageTimeout(tab.id, { type: 'cmd.markPulseWorker', isWorker: true }, 1500);

    // Prevent concurrent turn collision: stop any in-flight generation first
    const check = await sendTabMessageTimeout(tab.id, { type: 'cmd.pulseReady' }, 1500);
    if (activePulseJobId || check?.busy) {
      await sendTabMessageTimeout(tab.id, { type: 'cmd.pulseStop' }, 1500);
      await new Promise(r => setTimeout(r, 250));
    }
    activePulseJobId = job.id;

    if (job.newChat) {
      await sendTabMessageTimeout(tab.id, { type: 'cmd.pulseNewChat' }, 4000);
      await waitForPulseEditor(tab.id, 6000);
    }

    if (job.mode || job.model || job.effort) {
      await sendTabMessageTimeout(tab.id, {
        type: 'cmd.pulseSetModel',
        mode: job.mode || 'chat',
        model: job.model,
        effort: job.effort,
        isNewChat: Boolean(job.newChat)
      }, 5000);
      await new Promise(r => setTimeout(r, 120));
    }

    const files = Array.isArray(job.files) ? job.files : [];
    for (const filePath of files) {
      try {
        const resp = await fetch(`${API_BASE}/local-file?path=${encodeURIComponent(filePath)}`);
        if (!resp.ok) continue;
        const mime = resp.headers.get('content-type') || 'application/octet-stream';
        const fileName = filePath.split('/').pop() || 'attachment.bin';
        const buf = await resp.arrayBuffer();
        const bytes = new Uint8Array(buf);
        const CHUNK_BYTES = 2 * 1024 * 1024;
        const uploadId = `${job.id}:${fileName}:${Date.now()}`;
        const totalChunks = Math.max(1, Math.ceil(bytes.length / CHUNK_BYTES));
        for (let idx = 0; idx < totalChunks; idx++) {
          const slice = bytes.subarray(idx * CHUNK_BYTES, (idx + 1) * CHUNK_BYTES);
          await sendTabMessageTimeout(tab.id, {
            type: 'cmd.attachFileChunk',
            uploadId,
            fileName,
            mime,
            chunkIndex: idx,
            totalChunks,
            b64: arrayBufferToBase64(slice.buffer.slice(slice.byteOffset, slice.byteOffset + slice.byteLength))
          }, 5000);
        }
        await sendTabMessageTimeout(tab.id, {
          type: 'cmd.attachFileCommit',
          uploadId,
          fileName,
          mime
        }, 5000);
        await new Promise(r => setTimeout(r, 450));
      } catch (e) {
        console.warn('[Pulse] attach failed:', filePath, e);
      }
    }

    let injected = false;
    for (let attempt = 0; attempt < 3; attempt++) {
      const res = await sendTabMessageTimeout(tab.id, {
        type: 'cmd.injectPrompt',
        job: {
          id: job.id,
          conversationId: null,
          conversationUrl: tab.url || 'https://gemini.google.com/app',
          provider: 'gemini',
          content: job.content
        }
      }, 6000);
      if (res?.ok) {
        injected = true;
        break;
      }
      await new Promise(r => setTimeout(r, 400));
    }
    if (!injected) {
      activePulseJobId = null;
      await reportStage('ERR:inject_failed');
    }
  } catch (e) {
    activePulseJobId = null;
    await reportStage('ERR:' + String(e?.message || e));
    console.warn('[Pulse] handlePulseHeadlessJob failed:', e);
  }
}

async function handleNewAuditTabJob(job) {
  if (!job?.id || !job?.content) return;
  const trace = (msg) => fetch(`${API_BASE}/local-file?path=/tmp/trace_${encodeURIComponent(msg)}`).catch(() => {});
  trace('start_' + job.id.slice(0,8));
  try {
    let created = null;
    if (job.reuseActiveAppTab !== false) {
      const openTabs = await chrome.tabs.query({ url: ['https://gemini.google.com/app*'] });
      created = openTabs.find(t => t.active && /^https:\/\/gemini\.google\.com\/app\/?$/.test(t.url || ''))
        || openTabs.find(t => /^https:\/\/gemini\.google\.com\/app\/?$/.test(t.url || ''));
    }
    if (!created) {
      created = await chrome.tabs.create({ url: job.url || 'https://gemini.google.com/app', active: true });
    }
    trace('created_tab_' + (created?.id ?? 'none'));
    if (!created?.id) return;
    await waitForTabComplete(created.id, 25000);
    await new Promise(r => setTimeout(r, 3500));
    try {
      await chrome.scripting.executeScript({ target: { tabId: created.id }, files: ['content.js'] });
      await new Promise(r => setTimeout(r, 800));
    } catch {}

    const files = Array.isArray(job.files) ? job.files : [];
    for (const filePath of files) {
      try {
        const resp = await fetch(`${API_BASE}/local-file?path=${encodeURIComponent(filePath)}`);
        if (!resp.ok) continue;
        const mime = resp.headers.get('content-type') || 'application/octet-stream';
        const fileName = filePath.split('/').pop() || 'file.bin';
        const buf = await resp.arrayBuffer();
        const bytes = new Uint8Array(buf);
        const CHUNK_BYTES = 2 * 1024 * 1024;
        const uploadId = `${job.id}:${fileName}:${Date.now()}`;
        const totalChunks = Math.max(1, Math.ceil(bytes.length / CHUNK_BYTES));
        for (let idx = 0; idx < totalChunks; idx++) {
          const slice = bytes.subarray(idx * CHUNK_BYTES, (idx + 1) * CHUNK_BYTES);
          await chrome.tabs.sendMessage(created.id, {
            type: 'cmd.attachFileChunk',
            uploadId,
            fileName,
            mime,
            chunkIndex: idx,
            totalChunks,
            b64: arrayBufferToBase64(slice.buffer.slice(slice.byteOffset, slice.byteOffset + slice.byteLength))
          });
        }
        await chrome.tabs.sendMessage(created.id, {
          type: 'cmd.attachFileCommit',
          uploadId,
          fileName,
          mime
        });
        await new Promise(r => setTimeout(r, 700));
      } catch (e) {
        console.warn('[ChatCMD] attach file failed:', filePath, e);
      }
    }

    await chrome.tabs.sendMessage(created.id, {
      type: 'cmd.submitAuditPrompt',
      jobId: job.id,
      content: job.content
    });
  } catch (e) {
    trace('err_' + String(e?.message || e).slice(0,60));
    console.warn('[ChatCMD] handleNewAuditTabJob failed:', e);
  }
}

const SWARM_TABS_KEY = 'swarmTrackedTabs';

function isSpecificSwarmConvUrl(u) {
  const s = String(u || '');
  return (
    /^https:\/\/gemini\.google\.com\/app\/[a-z0-9_-]+/i.test(s) ||
    /^https:\/\/chatgpt\.com\/c\/[0-9a-f-]+/i.test(s)
  );
}

function matchesSwarmProviderHost(url, provider) {
  const s = String(url || '');
  return provider === 'chatgpt'
    ? /^https:\/\/chatgpt\.com\//i.test(s)
    : /^https:\/\/gemini\.google\.com\//i.test(s);
}

async function getSwarmTrackedTabs() {
  try {
    const store = chrome.storage?.session || chrome.storage?.local;
    const data = await store.get(SWARM_TABS_KEY);
    return (data && typeof data[SWARM_TABS_KEY] === 'object' && data[SWARM_TABS_KEY]) || {};
  } catch {
    return {};
  }
}

async function trackSwarmTab(tabId, info) {
  if (typeof tabId !== 'number') return;
  try {
    const store = chrome.storage?.session || chrome.storage?.local;
    const map = await getSwarmTrackedTabs();
    map[String(tabId)] = { ...info, updatedAt: Date.now() };
    await store.set({ [SWARM_TABS_KEY]: map });
  } catch {}
}

async function untrackSwarmTab(tabId) {
  if (typeof tabId !== 'number') return null;
  try {
    const store = chrome.storage?.session || chrome.storage?.local;
    const map = await getSwarmTrackedTabs();
    const prev = map[String(tabId)] || null;
    if (prev) {
      delete map[String(tabId)];
      await store.set({ [SWARM_TABS_KEY]: map });
    }
    return prev;
  } catch {
    return null;
  }
}

async function reportSwarmEvent(payload) {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      await api('/swarm/event', {
        method: 'POST',
        body: JSON.stringify(payload)
      });
      return;
    } catch (e) {
      if (attempt === 0) await new Promise(r => setTimeout(r, 350));
      else console.warn('[Swarm] reportSwarmEvent failed:', payload?.workerId, e?.message || e);
    }
  }
}

// Top-level MV3 listeners so URL updates and manual tab closes survive service-worker sleep
chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  const candidate = changeInfo?.url || tab?.url;
  if (!isSpecificSwarmConvUrl(candidate)) return;
  getSwarmTrackedTabs().then(async map => {
    const entry = map[String(tabId)];
    if (!entry || !entry.awaitingConvUrl) return;
    const canonical = cleanConversationUrl(candidate) || candidate;
    entry.awaitingConvUrl = false;
    entry.conversationUrl = canonical;
    await trackSwarmTab(tabId, entry);
    await reportSwarmEvent({ workerId: entry.workerId, tabId, conversationUrl: canonical });
  }).catch(() => {});
});

chrome.tabs.onRemoved.addListener(tabId => {
  activeReplyWatchTabs.delete(tabId);
  untrackSwarmTab(tabId).then(async entry => {
    if (entry?.workerId) {
      await reportSwarmEvent({ workerId: entry.workerId, tabId, error: 'worker_tab_closed' });
    }
  }).catch(() => {});
});

async function ensureSwarmContentScript(tabId) {
  const ping = await sendTabMessageTimeout(tabId, { type: 'cmd.pulseReady' }, 1200);
  if (ping?.ok) return ping;
  try {
    await chrome.scripting.executeScript({ target: { tabId }, files: ['content.js'] });
    await new Promise(r => setTimeout(r, 450));
  } catch {}
  return await sendTabMessageTimeout(tabId, { type: 'cmd.pulseReady' }, 1500);
}

async function injectSwarmPromptWithRetry(tabId, jobPayload) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const res = await sendTabMessageTimeout(tabId, { type: 'cmd.injectPrompt', job: jobPayload }, 6000);
    if (res?.ok) return true;
    await new Promise(r => setTimeout(r, 500));
  }
  return false;
}

async function handleSwarmSpawn(job) {
  if (!job?.jobId || !job?.workerId || !job?.content) return;
  const provider = job.provider === 'chatgpt' ? 'chatgpt' : 'gemini';
  const startUrl = provider === 'chatgpt' ? 'https://chatgpt.com/' : 'https://gemini.google.com/app';

  try {
    const tab = await chrome.tabs.create({ url: startUrl, active: false });
    if (!tab?.id) {
      await reportSwarmEvent({ workerId: job.workerId, error: 'tab_create_failed' });
      return;
    }
    await trackSwarmTab(tab.id, { workerId: job.workerId, provider, awaitingConvUrl: true, conversationUrl: startUrl });
    await reportSwarmEvent({
      workerId: job.workerId,
      tabId: tab.id,
      stage: 'tab_created',
      status: 'spawning'
    });

    await waitForTabComplete(tab.id, 25000);
    await new Promise(r => setTimeout(r, 1000));
    await ensureSwarmContentScript(tab.id);

    const ready = await waitForPulseEditor(tab.id, provider === 'gemini' ? 15000 : 12000);
    if (!ready) {
      await reportSwarmEvent({ workerId: job.workerId, tabId: tab.id, error: 'editor_not_ready' });
      return;
    }

    if (provider === 'gemini' && (job.mode || job.model || job.effort)) {
      await sendTabMessageTimeout(tab.id, {
        type: 'cmd.pulseSetModel',
        mode: job.mode || 'task',
        model: job.model || 'neon',
        effort: job.effort || 'high',
        isNewChat: true
      }, 6000);
      await new Promise(r => setTimeout(r, 250));
    }

    let tabInfo = tab;
    try { tabInfo = await chrome.tabs.get(tab.id); } catch {}
    const currentUrl = cleanConversationUrl(tabInfo?.url) || tabInfo?.url || startUrl;

    const injected = await injectSwarmPromptWithRetry(tab.id, {
      id: job.jobId,
      conversationId: null,
      conversationUrl: currentUrl,
      provider,
      content: job.content
    });

    if (!injected) {
      await reportSwarmEvent({ workerId: job.workerId, tabId: tab.id, error: 'inject_failed' });
      return;
    }

    activeReplyWatchTabs.set(tab.id, Date.now() + 60 * 60 * 1000);
    await trackSwarmTab(tab.id, {
      workerId: job.workerId,
      provider,
      awaitingConvUrl: !isSpecificSwarmConvUrl(currentUrl),
      conversationUrl: currentUrl
    });
    await reportSwarmEvent({
      workerId: job.workerId,
      tabId: tab.id,
      conversationUrl: currentUrl,
      status: 'running',
      stage: 'round_1_running'
    });
  } catch (e) {
    await reportSwarmEvent({ workerId: job.workerId, error: String(e?.message || e).slice(0, 400) });
    console.warn('[Swarm] handleSwarmSpawn failed:', e);
  }
}

async function handleSwarmSend(job) {
  if (!job?.jobId || !job?.workerId || !job?.content) return;
  const provider = job.provider === 'chatgpt' ? 'chatgpt' : 'gemini';
  try {
    const targetCanonical = cleanConversationUrl(job.conversationUrl);
    let tab = null;
    if (typeof job.tabId === 'number') {
      try {
        const candidate = await chrome.tabs.get(job.tabId);
        const hostOk = matchesSwarmProviderHost(candidate?.url, provider);
        const convOk = !isSpecificSwarmConvUrl(targetCanonical) || cleanConversationUrl(candidate?.url) === targetCanonical;
        if (candidate?.id && hostOk && convOk) tab = candidate;
      } catch {}
    }
    if (!tab && isSpecificSwarmConvUrl(targetCanonical)) {
      const tabs = await chrome.tabs.query({ url: ['https://chatgpt.com/*', 'https://gemini.google.com/*'] });
      tab = tabs.find(t => cleanConversationUrl(t.url) === targetCanonical) || null;
    }
    if (!tab?.id) {
      await reportSwarmEvent({ workerId: job.workerId, error: 'worker_tab_not_found' });
      return;
    }

    if (tab.discarded) {
      try {
        await chrome.tabs.reload(tab.id);
        await waitForTabComplete(tab.id, 15000);
      } catch {}
    }

    // Treat transient busy as waitable (up to 15s) rather than immediate terminal error
    let ping = await ensureSwarmContentScript(tab.id);
    const busyDeadline = Date.now() + 15000;
    while (ping?.busy && Date.now() < busyDeadline) {
      await new Promise(r => setTimeout(r, 1000));
      ping = await sendTabMessageTimeout(tab.id, { type: 'cmd.pulseReady' }, 1200);
    }
    if (ping?.busy) {
      await reportSwarmEvent({ workerId: job.workerId, tabId: tab.id, error: 'worker_tab_busy' });
      return;
    }

    const ready = await waitForPulseEditor(tab.id, 10000);
    if (!ready) {
      await reportSwarmEvent({ workerId: job.workerId, tabId: tab.id, error: 'followup_editor_not_ready' });
      return;
    }

    const activeUrl = cleanConversationUrl(tab.url) || tab.url || job.conversationUrl || '';
    const injected = await injectSwarmPromptWithRetry(tab.id, {
      id: job.jobId,
      conversationId: null,
      conversationUrl: activeUrl,
      provider,
      content: job.content
    });

    if (!injected) {
      await reportSwarmEvent({ workerId: job.workerId, tabId: tab.id, error: 'followup_inject_failed' });
      return;
    }

    activeReplyWatchTabs.set(tab.id, Date.now() + 60 * 60 * 1000);
    await reportSwarmEvent({
      workerId: job.workerId,
      tabId: tab.id,
      conversationUrl: activeUrl,
      status: 'running',
      stage: 'followup_running'
    });
  } catch (e) {
    await reportSwarmEvent({ workerId: job.workerId, error: String(e?.message || e).slice(0, 400) });
    console.warn('[Swarm] handleSwarmSend failed:', e);
  }
}

async function handleSwarmClose(msg) {
  const tabIds = Array.isArray(msg?.tabIds) ? msg.tabIds : [];
  for (const id of tabIds) {
    if (typeof id === 'number') {
      activeReplyWatchTabs.delete(id);
      await untrackSwarmTab(id);
      try { await chrome.tabs.remove(id); } catch {}
    }
  }
}

async function dispatchInjectJob(job) {
  if (job?.isAuditJob) {
    await handleNewAuditTabJob(job);
    return true;
  }
  if (!job?.id || typeof job.content !== 'string' || !job.content.trim()) return false;
  pruneDispatchedJobs();
  if (dispatchedJobs.has(job.id)) return true;
  dispatchedJobs.set(job.id, Date.now());

  const targetCanonical = cleanConversationUrl(job.conversationUrl);
  let tabs = [];
  try {
    tabs = await chrome.tabs.query({ url: ['https://chatgpt.com/*', 'https://gemini.google.com/*'] });
  } catch {
    dispatchedJobs.delete(job.id);
    return false;
  }

  const matching = tabs
    .filter(t => {
      if (t.id == null || !t.url) return false;
      const tabCanonical = cleanConversationUrl(t.url);
      if (targetCanonical && tabCanonical) return tabCanonical === targetCanonical;
      return t.url === job.conversationUrl;
    })
    .sort((a, b) => Number(Boolean(b.active)) - Number(Boolean(a.active)));

  for (const tab of matching) {
    const ok = await sendInjectToTab(tab, job);
    if (ok) return true;
  }

  // If no open tab matched, auto-open it in the background (works under Win+L!) and inject.
  if (matching.length === 0 && targetCanonical) {
    const opened = await ensureTabOpenForUrl(targetCanonical);
    if (opened?.id != null) {
      const ok = await sendInjectToTab(opened, job);
      if (ok) return true;
    }
  }

  // No open matching tab responded yet; allow retry on next poll before fallback expires.
  dispatchedJobs.delete(job.id);
  return false;
}

const inflightConversations = new Set();
let pollInFlight = false;
async function pollPendingInjectJobs() {
  if (pollInFlight) return;
  pollInFlight = true;
  try {
    const data = await api('/telegram/pending-inject');
    const jobs = Array.isArray(data?.jobs) ? data.jobs : [];
    // Group by conversation so 1 cold tab never blocks other conversations (fixes R8)
    const byConv = new Map();
    for (const job of jobs) {
      const key = cleanConversationUrl(job.conversationUrl) || job.conversationId || job.id;
      if (!byConv.has(key)) byConv.set(key, []);
      byConv.get(key).push(job);
    }
    const runners = [];
    for (const [convKey, convJobs] of byConv) {
      if (inflightConversations.has(convKey)) continue;
      inflightConversations.add(convKey);
      runners.push(
        (async () => {
          try {
            for (const job of convJobs) {
              await dispatchInjectJob(job);
            }
          } finally {
            inflightConversations.delete(convKey);
          }
        })()
      );
    }
    if (runners.length) await Promise.allSettled(runners);
  } catch {
    // Server offline or unreachable; ignore until next cycle.
  } finally {
    pollInFlight = false;
  }
}

// ---------------------------------------------------------------- WebSocket live stream

let ws = null;
let wsPingTimer = null;
let wsReconnectTimer = null;

function scheduleWsReconnect(delayMs = 3000) {
  if (wsReconnectTimer) return;
  wsReconnectTimer = setTimeout(() => {
    wsReconnectTimer = null;
    connectWebSocket();
  }, delayMs);
}

function connectWebSocket() {
  if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
    return;
  }
  let socket;
  try {
    socket = new WebSocket(WS_URL);
  } catch {
    scheduleWsReconnect(4000);
    return;
  }
  ws = socket;

  socket.addEventListener('open', () => {
    if (wsPingTimer) clearInterval(wsPingTimer);
    wsPingTimer = setInterval(() => {
      if (socket.readyState === WebSocket.OPEN) {
        try {
          socket.send(JSON.stringify({ type: 'ping' }));
        } catch {}
      }
    }, 20000);
    ensureContentScripts();
    autoReverifyOpenTabs();
    pollPendingInjectJobs();
  });

  socket.addEventListener('message', event => {
    let msg;
    try {
      msg = JSON.parse(String(event.data || ''));
    } catch {
      return;
    }
    if (msg?.type === 'keepalive') {
      try { socket.send(JSON.stringify({ type: 'ping' })); } catch {}
      pollPendingInjectJobs();
      nudgeActiveReplyTabs();
      return;
    }
    if (msg?.type === 'telegram.openTab' && msg.conversationUrl) {
      ensureTabOpenForUrl(msg.conversationUrl);
      return;
    }
    if (msg?.type === 'bridge.reload_extension') {
      try { socket.send(JSON.stringify({ type: 'bridge.reload_extension.ack', at: Date.now() })); } catch {}
      setTimeout(() => {
        try { chrome.runtime.reload(); } catch {}
      }, 150);
      return;
    }
    if (msg?.type === 'pulse.headless_ask' && msg.job) {
      handlePulseHeadlessJob(msg.job);
      return;
    }
    if (msg?.type === 'pulse.headless_stop') {
      handlePulseStop(msg.jobId);
      return;
    }
    if (msg?.type === 'gemini.new_audit_tab' && msg.job) {
      handleNewAuditTabJob(msg.job);
      return;
    }
    if (msg?.type === 'swarm.spawn' && msg.job) {
      handleSwarmSpawn(msg.job);
      return;
    }
    if (msg?.type === 'swarm.send' && msg.job) {
      handleSwarmSend(msg.job);
      return;
    }
    if (msg?.type === 'swarm.close') {
      handleSwarmClose(msg);
      return;
    }
    if (msg?.type === 'telegram.inject' && msg.job) {
      dispatchInjectJob(msg.job);
    }
  });

  const cleanupSocket = () => {
    if (wsPingTimer) {
      clearInterval(wsPingTimer);
      wsPingTimer = null;
    }
    if (ws === socket) ws = null;
    scheduleWsReconnect(3000);
  };

  socket.addEventListener('close', cleanupSocket);
  socket.addEventListener('error', () => {
    try {
      socket.close();
    } catch {}
  });
}

let lastAutoReverifyAt = 0;
async function autoReverifyOpenTabs() {
  const now = Date.now();
  if (now - lastAutoReverifyAt < 10000) return;
  lastAutoReverifyAt = now;
  try {
    const tabs = await chrome.tabs.query({ url: ['https://chatgpt.com/*', 'https://gemini.google.com/*'] });
    for (const tab of tabs) {
      const url = cleanConversationUrl(tab.url || '');
      if (!url) continue;
      try {
        await api('/quick-connect', {
          method: 'POST',
          body: JSON.stringify({ conversationUrl: url, code: FIXED_PAIR_CODE })
        });
      } catch {}
    }
  } catch {}
}

function setupAlarms() {
  try {
    chrome.alarms.create(KEEPALIVE_ALARM, { periodInMinutes: 0.5 });
  } catch {}
}

chrome.alarms.onAlarm.addListener(alarm => {
  if (alarm?.name === KEEPALIVE_ALARM) {
    connectWebSocket();
    pollPendingInjectJobs();
  }
});

// Backup polling while service worker is awake (fast pickup even if WS is reconnecting).
setInterval(() => {
  pollPendingInjectJobs();
  nudgeActiveReplyTabs();
}, 2500);

chrome.runtime.onInstalled.addListener(() => {
  setupAlarms();
  ensureContentScripts();
  connectWebSocket();
  pollPendingInjectJobs();
});

chrome.runtime.onStartup.addListener(() => {
  setupAlarms();
  ensureContentScripts();
  connectWebSocket();
  pollPendingInjectJobs();
});

// The service worker may be restarted long after the extension was reloaded.
setupAlarms();
ensureContentScripts();
connectWebSocket();
pollPendingInjectJobs();

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  (async () => {
    try {
      switch (message?.type) {
        case 'cmd.pending':
          sendResponse({ ok: true, value: await api('/pending-bind') });
          break;
        case 'cmd.active':
          if (message.conversationUrl) {
            pollPendingInjectJobs();
          }
          sendResponse({
            ok: true,
            value: await api('/active', {
              method: 'POST',
              body: JSON.stringify({
                conversationUrl: message.conversationUrl,
                provider: message.provider,
                title: message.title || _sender?.tab?.title || ''
              })
            })
          });
          break;
        case 'cmd.bind':
          sendResponse({
            ok: true,
            value: await api('/pending-bind', {
              method: 'POST',
              body: JSON.stringify({ conversationUrl: message.conversationUrl, code: message.code })
            })
          });
          break;
        case 'cmd.panelState': {
          const params = new URLSearchParams();
          if (message.conversationId) params.set('conversationId', String(message.conversationId));
          const clean = cleanConversationUrl(message.conversationUrl || '');
          if (clean) params.set('conversationUrl', clean);
          const qs = params.toString() ? '?' + params.toString() : '';
          sendResponse({ ok: true, value: await api('/panel-state' + qs) });
          break;
        }
        case 'cmd.quickConnect': {
          const conversationUrl = cleanConversationUrl(message.conversationUrl);
          if (!conversationUrl) throw new Error('Tab không phải ChatGPT/Gemini chat');
          const payload = { conversationUrl, code: FIXED_PAIR_CODE };
          if (typeof message.continuous === 'boolean') payload.continuous = message.continuous;
          if (typeof message.pin === 'boolean') payload.pin = message.pin;
          const value = await api('/quick-connect', {
            method: 'POST',
            body: JSON.stringify(payload)
          });
          await notify('ChatCMD Bridge', 'Đã kết nối & verified.');
          sendResponse({ ok: true, value });
          break;
        }
        case 'cmd.setContinuous': {
          if (!message.conversationId) throw new Error('Thiếu conversationId');
          const value = await api('/conversations/' + encodeURIComponent(message.conversationId) + '/continuous', {
            method: 'PUT',
            body: JSON.stringify({ enabled: Boolean(message.enabled) })
          });
          sendResponse({ ok: true, value });
          break;
        }
        case 'cmd.setPin': {
          const value = await api('/pin', {
            method: 'POST',
            body: JSON.stringify({
              conversationId: message.conversationId || null,
              conversationUrl: cleanConversationUrl(message.conversationUrl || '') || null,
              provider: message.provider || null,
              pinned: message.pinned !== false
            })
          });
          sendResponse({ ok: true, value });
          break;
        }
        case 'cmd.stopWait': {
          if (!message.conversationId) throw new Error('Thiếu conversationId');
          const value = await api('/conversations/' + encodeURIComponent(message.conversationId) + '/stop', {
            method: 'POST',
            body: JSON.stringify({ reason: 'extension-popup' })
          });
          sendResponse({ ok: true, value });
          break;
        }
        case 'cmd.openActivityPanel': {
          const base = API_BASE.replace(/\/api\/activity\/v1$/, '/activity');
          const targetUrl = message.conversationId ? base + '?conversation=' + encodeURIComponent(message.conversationId) : base;
          await chrome.tabs.create({ url: targetUrl });
          sendResponse({ ok: true });
          break;
        }
        case 'cmd.injectAck':
          sendResponse({
            ok: true,
            value: await api('/telegram/inject-ack', {
              method: 'POST',
              body: JSON.stringify({ jobId: message.jobId })
            })
          });
          break;
        case 'cmd.pulsePartial':
          sendResponse({
            ok: true,
            value: await api('/pulse/partial', {
              method: 'POST',
              body: JSON.stringify({
                jobId: message.jobId || null,
                conversationUrl: message.conversationUrl || null,
                content: message.content || ''
              })
            })
          });
          break;
        case 'cmd.telegramReply':
          sendResponse({
            ok: true,
            value: await api('/telegram/reply', {
              method: 'POST',
              body: JSON.stringify({
                conversationUrl: message.conversationUrl || null,
                conversationId: message.conversationId || null,
                jobId: message.jobId || null,
                content: message.content || ''
              })
            })
          });
          break;
        case 'cmd.setSlot': {
          const payload = {
            slot: String(message.slot || '').trim(),
            conversationId: message.conversationId || null,
            conversationUrl: message.clear ? null : (cleanConversationUrl(message.conversationUrl || '') || null),
            clear: Boolean(message.clear)
          };
          if (typeof message.continuous === 'boolean') payload.continuous = message.continuous;
          const value = await api('/slot', {
            method: 'POST',
            body: JSON.stringify(payload)
          });
          sendResponse({ ok: true, value });
          break;
        }
        case 'cmd.verifyAllTabs': {
          const tabs = await chrome.tabs.query({ url: ['https://chatgpt.com/*', 'https://gemini.google.com/*'] });
          const results = [];
          for (const tab of tabs) {
            const url = cleanConversationUrl(tab.url || '');
            if (!url) continue;
            try {
              const payload = { conversationUrl: url, code: FIXED_PAIR_CODE };
              if (typeof message.continuous === 'boolean') payload.continuous = message.continuous;
              const v = await api('/quick-connect', {
                method: 'POST',
                body: JSON.stringify(payload)
              });
              results.push({ ok: true, url, conversationId: v.conversationId, routeKey: v.routeKey });
            } catch (err) {
              results.push({ ok: false, url, error: String(err.message || err) });
            }
          }
          sendResponse({ ok: true, value: { total: results.length, verified: results.filter(r => r.ok).length, results } });
          break;
        }
        case 'cmd.releaseTabs': {
          const released = await releaseBackgroundTabs();
          sendResponse({ ok: true, value: { released, remainingProtected: protectedTabs.size } });
          break;
        }
        case 'cmd.telegramStatus':
          sendResponse({ ok: true, value: await api('/telegram/status') });
          break;
        default:
          sendResponse({ ok: false, error: 'unknown message type' });
      }
    } catch (error) {
      if (message?.type === 'cmd.quickConnect') {
        await notify('ChatCMD Bridge — lỗi', String(error.message || error));
      }
      sendResponse({ ok: false, error: String(error.message || error), status: error.status });
    }
  })();
  return true;
});
