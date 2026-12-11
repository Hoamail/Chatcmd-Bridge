// Extension Popup Panel controller (Multi-Chat v0.3.1):
// - Canonical URL matching (supports Gemini /u/N/app/..., query strings, hashes)
// - Immediate reactive UI sync when interacting with convList, checkboxes, slots, or buttons
// - Copy routeKey & Slot path, Verify all open chats, Release background tabs

const bridgeDot = document.getElementById('bridgeDot');
const providerPill = document.getElementById('providerPill');
const tabSlugEl = document.getElementById('tabSlug');
const connPill = document.getElementById('connPill');
const connectBtn = document.getElementById('connect');
const routeMetaEl = document.getElementById('routeMeta');
const copyRouteKeyBtn = document.getElementById('copyRouteKey');
const multiBannerEl = document.getElementById('multiBanner');
const statusEl = document.getElementById('status');
const chkContinuous = document.getElementById('chkContinuous');
const chkPin = document.getElementById('chkPin');
const slotSelect = document.getElementById('slotSelect');
const slotBadge = document.getElementById('slotBadge');
const assignSlotBtn = document.getElementById('assignSlot');
const clearSlotBtn = document.getElementById('clearSlot');
const copySlotUrlBtn = document.getElementById('copySlotUrl');
const convListEl = document.getElementById('convList');
const convCountEl = document.getElementById('convCount');
const pinSelectedBtn = document.getElementById('pinSelected');
const stopSelectedBtn = document.getElementById('stopSelected');
const verifyAllBtn = document.getElementById('verifyAll');
const releaseTabsBtn = document.getElementById('releaseTabs');
const openPanelBtn = document.getElementById('openPanel');
const workspaceFoot = document.getElementById('workspaceFoot');

const CHATGPT_URL_RE = /^(https:\/\/chatgpt\.com\/c\/[0-9a-f-]{36})\/?(?:[?#].*)?$/i;
const GEMINI_URL_RE = /^https:\/\/gemini\.google\.com\/(?:u\/\d+\/)?(app|gem|g)\/([A-Za-z0-9_-]{6,})\/?(?:[?#].*)?$/i;

let activeTabUrl = '';
let selectedConvId = null; // null = follow active tab
let lastState = null;
let allConversations = [];
let slotsMap = {};
let mcpToken = '';
let busy = false;

function cleanConversationUrl(value) {
  if (typeof value !== 'string') return '';
  const raw = value.trim().replace(/^[<]+|[>]+$/g, '');
  const cg = raw.match(CHATGPT_URL_RE);
  if (cg) return cg[1];
  const gm = raw.match(GEMINI_URL_RE);
  if (gm) return `https://gemini.google.com/${gm[1].toLowerCase()}/${gm[2]}`;
  return '';
}

function detectProvider(url) {
  const clean = cleanConversationUrl(url);
  if (clean.startsWith('https://chatgpt.com/')) return 'chatgpt';
  if (clean.startsWith('https://gemini.google.com/')) return 'gemini';
  return null;
}

function shortSlug(url) {
  return String(url || '').replace(/^https:\/\/(chatgpt\.com\/c\/|gemini\.google\.com\/)/i, '') || '—';
}

function setStatus(text, cls = '') {
  statusEl.textContent = text;
  statusEl.className = cls;
}

async function sendRpc(message) {
  const res = await chrome.runtime.sendMessage(message);
  if (!res?.ok) throw new Error(res?.error || 'Bridge không phản hồi');
  return res.value;
}

function getTargetConversation() {
  if (selectedConvId) {
    const picked = allConversations.find(c => c.id === selectedConvId);
    if (picked) return picked;
  }
  if (lastState?.current) return lastState.current;
  const clean = cleanConversationUrl(activeTabUrl);
  if (clean) {
    return allConversations.find(c => cleanConversationUrl(c.url) === clean) || null;
  }
  return null;
}

function renderSlotOptions(target) {
  const prev = slotSelect.value || '1';
  slotSelect.innerHTML = '';
  for (let i = 1; i <= 10; i++) {
    const key = String(i);
    const opt = document.createElement('option');
    opt.value = key;
    const ownerId = slotsMap[key];
    if (ownerId) {
      const owner = allConversations.find(c => c.id === ownerId);
      const isHere = target && ownerId === target.id;
      opt.textContent = isHere
        ? `Slot ${key} (★ tab này)`
        : `Slot ${key} (${owner ? shortSlug(owner.url).slice(0, 16) : 'đã gán'})`;
    } else {
      opt.textContent = `Slot ${key} (trống)`;
    }
    slotSelect.appendChild(opt);
  }
  if (target?.slots?.length && !slotSelect.dataset.userPicked) {
    slotSelect.value = target.slots[0];
  } else {
    slotSelect.value = prev;
  }
}

function renderTargetControls() {
  const target = getTargetConversation();
  const targetUrl = target?.url || cleanConversationUrl(activeTabUrl);
  const prov = target?.provider || detectProvider(activeTabUrl);

  providerPill.textContent = prov ? prov.toUpperCase() : 'KHÁC';
  tabSlugEl.textContent = targetUrl ? shortSlug(targetUrl) : 'Mở tab ChatGPT/Gemini';

  if (target) {
    connPill.textContent = target.verified ? (target.continuous ? 'Verified · CHAT' : 'Verified · TASK') : 'Chưa verify';
    connPill.className = 'pill ' + (target.verified ? 'ok' : '');
    chkContinuous.checked = Boolean(target.continuous);
    chkPin.checked = Boolean(target.pinned);
    chkContinuous.disabled = false;
    chkPin.disabled = false;
    connectBtn.textContent = target.verified ? 'Re-verify & đồng bộ' : 'Connect & verify';
    routeMetaEl.textContent = `routeKey: ${target.routeKey || '—'}`;
    copyRouteKeyBtn.disabled = !target.routeKey;
    if (target.slots?.length) {
      slotBadge.textContent = 'Slot ' + target.slots.join(',');
      slotBadge.className = 'pill ok';
    } else {
      slotBadge.textContent = 'Chưa gán';
      slotBadge.className = 'pill';
    }
  } else {
    connPill.textContent = prov ? 'Chưa ghép nối' : 'Ngoài trang chat';
    connPill.className = 'pill';
    chkContinuous.checked = lastState ? lastState.defaultContinuous !== false : true;
    chkPin.checked = false;
    chkContinuous.disabled = !prov;
    chkPin.disabled = !prov;
    connectBtn.textContent = 'Connect & verify';
    routeMetaEl.textContent = 'routeKey: —';
    copyRouteKeyBtn.disabled = true;
    slotBadge.textContent = 'Chưa gán';
    slotBadge.className = 'pill';
  }

  renderSlotOptions(target);
}

async function refreshPanel(silent = false) {
  if (busy && silent) return;
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    activeTabUrl = cleanConversationUrl(tab?.url || '');
  } catch {
    activeTabUrl = '';
  }

  try {
    const state = await sendRpc({
      type: 'cmd.panelState',
      conversationUrl: activeTabUrl,
      conversationId: selectedConvId || undefined
    });
    lastState = state;
    bridgeDot.className = 'dot ok';
    workspaceFoot.textContent = 'Workspace: ' + (state.workspace || '—');
    mcpToken = state.mcpToken || '';
    slotsMap = state.slots || {};
    allConversations = Array.isArray(state.conversations) ? state.conversations : [];

    // Multi-tab warning banner
    const prov = detectProvider(activeTabUrl);
    const liveProv = prov && state.liveAnnounces?.[prov] ? state.liveAnnounces[prov] : [];
    const totalLive = (state.liveAnnounces?.gemini?.length || 0) + (state.liveAnnounces?.chatgpt?.length || 0);
    if (liveProv.length > 1) {
      multiBannerEl.textContent = `⚠ Có ${liveProv.length} tab ${prov.toUpperCase()} đang live cùng lúc. Gán Slot hoặc dùng routeKey để tránh ghi nhầm.`;
      multiBannerEl.className = 'banner show';
    } else if (!prov && totalLive > 1) {
      multiBannerEl.textContent = `ℹ Đang có ${totalLive} tab chat live. Chọn hội thoại bên dưới để xem/cấu hình.`;
      multiBannerEl.className = 'banner show';
    } else {
      multiBannerEl.className = 'banner';
      multiBannerEl.textContent = '';
    }

    const filtered = prov ? allConversations.filter(c => c.provider === prov) : allConversations;
    convCountEl.textContent = String(filtered.length);
    const currentTarget = getTargetConversation();
    convListEl.innerHTML = '';
    if (!filtered.length) {
      const opt = document.createElement('option');
      opt.value = '';
      opt.textContent = '(Chưa có hội thoại nào)';
      convListEl.appendChild(opt);
    } else {
      for (const c of filtered) {
        const opt = document.createElement('option');
        opt.value = c.id;
        const tags = [];
        if (c.slots?.length) tags.push('S' + c.slots.join(','));
        if (c.pinned) tags.push('PIN');
        if (c.live) tags.push('LIVE');
        tags.push(c.continuous ? 'CHAT' : 'TASK');
        opt.textContent = `[${tags.join('·')}] ${shortSlug(c.url)}`;
        if (currentTarget && c.id === currentTarget.id) opt.selected = true;
        convListEl.appendChild(opt);
      }
    }

    renderTargetControls();
  } catch (err) {
    bridgeDot.className = 'dot err';
    connPill.textContent = 'Bridge Offline';
    connPill.className = 'pill';
    if (!silent) {
      setStatus('Không kết nối được server :9998 — ' + String(err.message || err).slice(0, 80), 'err');
    }
  }
}

convListEl.addEventListener('change', () => {
  selectedConvId = convListEl.value || null;
  delete slotSelect.dataset.userPicked;
  renderTargetControls();
  const target = getTargetConversation();
  if (target) {
    setStatus(`Đang xem: ${shortSlug(target.url)} (${target.continuous ? 'CHAT' : 'TASK'})`);
  }
});

slotSelect.addEventListener('change', () => {
  slotSelect.dataset.userPicked = '1';
});

copyRouteKeyBtn.addEventListener('click', async () => {
  const target = getTargetConversation();
  if (!target?.routeKey) return;
  try {
    await navigator.clipboard.writeText(target.routeKey);
    setStatus(`Đã copy routeKey: ${target.routeKey}`, 'ok');
  } catch {
    setStatus(`routeKey: ${target.routeKey}`, 'ok');
  }
});

connectBtn.addEventListener('click', async () => {
  const target = getTargetConversation();
  const targetUrl = target?.url || activeTabUrl;
  if (!targetUrl) {
    setStatus('Hãy mở 1 tab ChatGPT/Gemini hoặc chọn hội thoại trong danh sách.', 'err');
    return;
  }
  busy = true;
  connectBtn.disabled = true;
  setStatus('Đang kết nối…');
  try {
    const res = await sendRpc({
      type: 'cmd.quickConnect',
      conversationUrl: targetUrl,
      continuous: chkContinuous.checked,
      pin: chkPin.checked
    });
    selectedConvId = res.conversationId || selectedConvId;
    setStatus(`Đã kết nối & verified (routeKey: ${res.routeKey || '—'}).`, 'ok');
    await refreshPanel();
  } catch (err) {
    setStatus('Lỗi: ' + String(err.message || err).slice(0, 110), 'err');
  } finally {
    busy = false;
    connectBtn.disabled = false;
  }
});

chkContinuous.addEventListener('change', async () => {
  const enabled = chkContinuous.checked;
  const target = getTargetConversation();
  busy = true;
  chkContinuous.disabled = true;
  setStatus(enabled ? 'Đang bật Chat mode (Continuous)…' : 'Đang bật Task mode (không giới hạn tool)…');
  try {
    if (!target) {
      if (!activeTabUrl) throw new Error('Chưa có tab ChatGPT/Gemini hợp lệ');
      const res = await sendRpc({
        type: 'cmd.quickConnect',
        conversationUrl: activeTabUrl,
        continuous: enabled,
        pin: chkPin.checked
      });
      selectedConvId = res.conversationId || null;
    } else {
      await sendRpc({
        type: 'cmd.setContinuous',
        conversationId: target.id,
        enabled
      });
    }
    setStatus(enabled ? 'Đã bật Chat mode (Continuous).' : 'Đã bật Task mode (không giới hạn tool call).', 'ok');
    await refreshPanel();
  } catch (err) {
    setStatus('Lỗi: ' + String(err.message || err).slice(0, 110), 'err');
    await refreshPanel();
  } finally {
    busy = false;
    chkContinuous.disabled = false;
  }
});

chkPin.addEventListener('change', async () => {
  const pinned = chkPin.checked;
  const target = getTargetConversation();
  const targetUrl = target?.url || activeTabUrl;
  busy = true;
  chkPin.disabled = true;
  setStatus(pinned ? 'Đang ghim định tuyến…' : 'Đang bỏ ghim…');
  try {
    await sendRpc({
      type: 'cmd.setPin',
      conversationId: target?.id || null,
      conversationUrl: targetUrl,
      provider: target?.provider || detectProvider(targetUrl),
      pinned
    });
    setStatus(pinned ? 'Đã ghim cố định hội thoại này.' : 'Đã bỏ ghim hội thoại.', 'ok');
    await refreshPanel();
  } catch (err) {
    setStatus('Lỗi: ' + String(err.message || err).slice(0, 110), 'err');
    await refreshPanel();
  } finally {
    busy = false;
    chkPin.disabled = false;
  }
});

assignSlotBtn.addEventListener('click', async () => {
  const slot = slotSelect.value;
  const target = getTargetConversation();
  const targetUrl = target?.url || activeTabUrl;
  if (!slot || !targetUrl) {
    setStatus('Hãy mở tab chat hoặc chọn hội thoại trước khi gán Slot.', 'err');
    return;
  }
  busy = true;
  assignSlotBtn.disabled = true;
  try {
    const res = await sendRpc({
      type: 'cmd.setSlot',
      slot,
      conversationId: target?.id || null,
      conversationUrl: targetUrl,
      continuous: chkContinuous.checked
    });
    selectedConvId = res.conversationId || selectedConvId;
    delete slotSelect.dataset.userPicked;
    setStatus(`Đã gán vào Slot ${slot} (${res.mcpPath})`, 'ok');
    await refreshPanel();
  } catch (err) {
    setStatus('Lỗi gán slot: ' + String(err.message || err).slice(0, 110), 'err');
  } finally {
    busy = false;
    assignSlotBtn.disabled = false;
  }
});

clearSlotBtn.addEventListener('click', async () => {
  const slot = slotSelect.value;
  if (!slot) return;
  busy = true;
  clearSlotBtn.disabled = true;
  try {
    await sendRpc({ type: 'cmd.setSlot', slot, clear: true });
    delete slotSelect.dataset.userPicked;
    setStatus(`Đã gỡ Slot ${slot}.`, 'ok');
    await refreshPanel();
  } catch (err) {
    setStatus('Lỗi gỡ slot: ' + String(err.message || err).slice(0, 110), 'err');
  } finally {
    busy = false;
    clearSlotBtn.disabled = false;
  }
});

copySlotUrlBtn.addEventListener('click', async () => {
  const slot = slotSelect.value || '1';
  if (!mcpToken) {
    setStatus('Chưa lấy được MCP token từ bridge.', 'err');
    return;
  }
  const pathStr = `/mcp/${mcpToken}/s/${slot}`;
  try {
    await navigator.clipboard.writeText(pathStr);
    setStatus(`Đã copy path Slot ${slot}: ${pathStr}`, 'ok');
  } catch {
    setStatus(`Path Slot ${slot}: ${pathStr}`, 'ok');
  }
});

pinSelectedBtn.addEventListener('click', async () => {
  const id = convListEl.value;
  if (!id) return;
  const target = allConversations.find(c => c.id === id);
  busy = true;
  try {
    await sendRpc({
      type: 'cmd.setPin',
      conversationId: id,
      provider: target?.provider || detectProvider(activeTabUrl),
      pinned: true
    });
    selectedConvId = id;
    setStatus('Đã ghim hội thoại: ' + shortSlug(target?.url || id), 'ok');
    await refreshPanel();
  } catch (err) {
    setStatus('Lỗi: ' + String(err.message || err).slice(0, 110), 'err');
  } finally {
    busy = false;
  }
});

stopSelectedBtn.addEventListener('click', async () => {
  const target = getTargetConversation();
  const id = convListEl.value || target?.id;
  if (!id) return;
  try {
    await sendRpc({ type: 'cmd.stopWait', conversationId: id });
    setStatus('Đã gửi lệnh dừng wait.', 'ok');
    await refreshPanel();
  } catch (err) {
    setStatus('Lỗi: ' + String(err.message || err).slice(0, 110), 'err');
  }
});

verifyAllBtn.addEventListener('click', async () => {
  busy = true;
  verifyAllBtn.disabled = true;
  setStatus('Đang verify tất cả các tab ChatGPT/Gemini đang mở…');
  try {
    const res = await sendRpc({ type: 'cmd.verifyAllTabs' });
    setStatus(`Đã verify ${res.verified}/${res.total} tab đang mở.`, 'ok');
    await refreshPanel();
  } catch (err) {
    setStatus('Lỗi: ' + String(err.message || err).slice(0, 110), 'err');
  } finally {
    busy = false;
    verifyAllBtn.disabled = false;
  }
});

releaseTabsBtn.addEventListener('click', async () => {
  try {
    const res = await sendRpc({ type: 'cmd.releaseTabs' });
    setStatus(`Đã nhả ${res.released} tab nền (còn bảo vệ ${res.remainingProtected} tab).`, 'ok');
  } catch (err) {
    setStatus('Lỗi: ' + String(err.message || err).slice(0, 110), 'err');
  }
});

openPanelBtn.addEventListener('click', async () => {
  const target = getTargetConversation();
  const id = target?.id || convListEl.value || '';
  await chrome.runtime.sendMessage({ type: 'cmd.openActivityPanel', conversationId: id });
  window.close();
});

refreshPanel();
setInterval(() => refreshPanel(true), 3000);
