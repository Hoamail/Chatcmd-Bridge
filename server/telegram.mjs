// Telegram Bot bidirectional bridge for ChatCMD Bridge (Way 1: built-in long-polling).
// Synced with Extension Popup & /activity Panel (pinnedConversations, per-conversation continuous).
// Zero external dependencies. Node >= 20 (built-in fetch).

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { exec as cpExec } from 'node:child_process';

export function parseDotEnv(raw) {
  const out = {};
  for (const line of String(raw || '').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq <= 0) continue;
    let key = trimmed.slice(0, eq).trim();
    if (key.startsWith('export ')) key = key.slice(7).trim();
    let val = trimmed.slice(eq + 1).trim();
    if (
      val.length >= 2 &&
      ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'")))
    ) {
      val = val.slice(1, -1);
    }
    if (key) out[key] = val;
  }
  return out;
}

function escapeHtml(text) {
  return String(text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function shortSlug(url) {
  return String(url || '').replace(/^https:\/\/(chatgpt\.com\/c\/|gemini\.google\.com\/)/i, '');
}

export function markdownToTelegramHtml(input) {
  const str = String(input || '');
  const slots = [];
  const hold = html => {
    const token = `\u0000TGSLOT${slots.length}\u0000`;
    slots.push(html);
    return token;
  };

  // 1. Fenced code blocks
  let work = str.replace(/```[^\n`]*\n([\s\S]*?)```/g, (_m, code) =>
    hold(`<pre><code>${escapeHtml(code.replace(/\n$/, ''))}</code></pre>`)
  );

  // 2. Inline code
  work = work.replace(/`([^`\n]+)`/g, (_m, code) => hold(`<code>${escapeHtml(code)}</code>`));

  // 3. Escape remaining HTML entities
  work = escapeHtml(work);

  // 4. Bold (**text**)
  work = work.replace(/\*\*([^\n*][\s\S]*?[^\n*]|[^\n*])\*\*/g, '<b>$1</b>');

  // 5. Restore placeholders
  work = work.replace(/\u0000TGSLOT(\d+)\u0000/g, (_m, idx) => slots[Number(idx)] ?? '');
  return work;
}

export function splitChunks(text, maxLen = 3900) {
  const str = String(text || '').trim();
  if (!str) return [];
  if (str.length <= maxLen) return [str];
  const chunks = [];
  let rest = str;
  while (rest.length > maxLen) {
    let cut = rest.lastIndexOf('\n\n', maxLen);
    if (cut < Math.floor(maxLen * 0.4)) cut = rest.lastIndexOf('\n', maxLen);
    if (cut < Math.floor(maxLen * 0.4)) cut = rest.lastIndexOf(' ', maxLen);
    if (cut < Math.floor(maxLen * 0.4)) cut = maxLen;
    chunks.push(rest.slice(0, cut).trimEnd());
    rest = rest.slice(cut).trimStart();
  }
  if (rest) chunks.push(rest);
  return chunks;
}

export function createTelegramBridge({
  here,
  workspace,
  conversations,
  activeTabs,
  pinnedConversations = new Map(),
  activeTtlMs,
  providerFromUrl,
  normalizeConversationUrl = null,
  ensureConversation = null,
  enqueue,
  journal,
  broadcastAll,
  scheduleSave = () => {},
  logLine,
  ops = {}
}) {
  const envFile =
    process.env.ENV_FILE === 'none'
      ? null
      : path.resolve(process.env.ENV_FILE || path.join(here, '.env'));

  const initialEnvKeys = new Set(Object.keys(process.env));
  let fileEnv = {};

  function readEnvConfig() {
    if (envFile) {
      try {
        const parsed = parseDotEnv(fs.readFileSync(envFile, 'utf8'));
        fileEnv = parsed;
      } catch {
        fileEnv = {};
      }
    }
    const get = (key, fallback = '') => {
      if (initialEnvKeys.has(key) && process.env[key] !== undefined && process.env[key] !== '') {
        return String(process.env[key]);
      }
      if (fileEnv[key] !== undefined && fileEnv[key] !== '') {
        return String(fileEnv[key]);
      }
      return fallback;
    };

    const token = get('TELEGRAM_BOT_TOKEN', '').trim();
    const rawChatIds = get('TELEGRAM_CHAT_ID', '').trim();
    const allowedChatIds = new Set(
      rawChatIds
        .split(/[,\s]+/)
        .map(s => s.trim())
        .filter(Boolean)
    );
    const apiBase = get('TELEGRAM_API_BASE', 'https://api.telegram.org').replace(/\/+$/, '');
    const pollTimeoutSec = Math.min(Math.max(Number(get('TELEGRAM_POLL_TIMEOUT_S', '25')) || 25, 1), 50);
    const forwardProgress = get('TELEGRAM_FORWARD_PROGRESS', '1') !== '0';
    const forwardAllReplies = get('TELEGRAM_FORWARD_ALL_REPLIES', '0') === '1';
    const injectFallbackMs = Math.max(Number(get('TELEGRAM_INJECT_FALLBACK_MS', '35000')) || 35000, 500);

    return {
      token,
      allowedChatIds,
      apiBase,
      pollTimeoutSec,
      forwardProgress,
      forwardAllReplies,
      injectFallbackMs
    };
  }

  let config = readEnvConfig();
  let running = false;
  let pollAbort = null;
  let pollLoopPromise = null;
  let lastUpdateId = 0;
  let botInfo = null;
  let lastPollError = null;
  let preferredProvider = null;
  const startedAtSec = Math.floor(Date.now() / 1000) - 5;

  /** inject jobs waiting for browser extension to type into Gemini/ChatGPT */
  const injectJobs = [];
  /** conversationId -> Array<{ text, at }> */
  const progressHistory = new Map();
  /** conversationId -> { jobId, startedAt, source } */
  const activeTelegramTurns = new Map();
  const TURNS_FILE = path.join(here, 'telegram-turns.json');
  const INBOX_DIR = path.resolve(process.env.TELEGRAM_INBOX_DIR || path.join(here, '..', 'inbox'));

  const TURN_TTL_MS = 3 * 60 * 60 * 1000;
  const OUTBOUND_FILE = path.join(here, 'telegram-outbound.json');

  function loadActiveTurns() {
    try {
      const raw = JSON.parse(fs.readFileSync(TURNS_FILE, 'utf8'));
      const cutoff = Date.now() - TURN_TTL_MS;
      for (const [cid, entry] of Object.entries(raw || {})) {
        if (entry && Number(entry.startedAt) >= cutoff) {
          activeTelegramTurns.set(cid, entry);
        }
      }
    } catch {}
  }

  function saveActiveTurns() {
    try {
      const cutoff = Date.now() - TURN_TTL_MS;
      const obj = {};
      for (const [cid, entry] of [...activeTelegramTurns.entries()]) {
        if (entry && Number(entry.startedAt) >= cutoff) {
          obj[cid] = entry;
        } else {
          activeTelegramTurns.delete(cid);
        }
      }
      const tmp = TURNS_FILE + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(obj));
      fs.renameSync(tmp, TURNS_FILE);
    } catch {}
  }

  loadActiveTurns();

  function recordProgressSent(convId, text) {
    if (!convId || !text) return;
    const list = progressHistory.get(convId) || [];
    list.push({ text: String(text).trim(), at: Date.now() });
    if (list.length > 20) list.splice(0, list.length - 20);
    progressHistory.set(convId, list);
  }

  function wasRecentlyForwarded(convId, text) {
    const clean = String(text || '').trim();
    if (!clean) return true;
    const list = progressHistory.get(convId) || [];
    const cutoff = Date.now() - 45000;
    return list.some(item => item.at >= cutoff && item.text === clean);
  }

  async function tgApi(method, payload = null, { signal, timeoutMs = 35000, forceClose = false } = {}) {
    if (!config.token) throw new Error('TELEGRAM_BOT_TOKEN is not set');
    const url = `${config.apiBase}/bot${config.token}/${method}`;
    const maxAttempts = method === 'getUpdates' ? 1 : 4;
    let lastErr = null;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      const combinedSignal = signal
        ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)])
        : AbortSignal.timeout(timeoutMs);
      try {
        const headers = { 'content-type': 'application/json' };
        if (forceClose || attempt > 1) headers.connection = 'close';
        const res = await fetch(url, {
          method: 'POST',
          headers,
          body: payload ? JSON.stringify(payload) : '{}',
          signal: combinedSignal
        });
        const data = await res.json();
        if (!data?.ok) {
          const err = new Error(data?.description || `Telegram API ${method} failed (HTTP ${res.status})`);
          err.telegramError = data;
          throw err;
        }
        return data.result;
      } catch (err) {
        lastErr = err;
        if (err?.telegramError || signal?.aborted || attempt >= maxAttempts) {
          throw err;
        }
        await new Promise(r => setTimeout(r, 1500 * attempt));
      }
    }
    throw lastErr;
  }

  // Persistent outbound retry queue so transient fetch/timeout blips or restarts never drop Gemini -> Telegram replies
  const outboundQueue = [];
  let outboundTimer = null;
  const OUTBOUND_MAX_QUEUE = 50;
  const OUTBOUND_MAX_RETRIES = 12;
  const OUTBOUND_TTL_MS = 6 * 60 * 60 * 1000;

  function saveOutboundQueue() {
    try {
      const cutoff = Date.now() - OUTBOUND_TTL_MS;
      const valid = outboundQueue.filter(it => it && Number(it.queuedAt || 0) >= cutoff);
      const tmp = OUTBOUND_FILE + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(valid));
      fs.renameSync(tmp, OUTBOUND_FILE);
    } catch {}
  }

  function loadOutboundQueue() {
    try {
      const raw = JSON.parse(fs.readFileSync(OUTBOUND_FILE, 'utf8'));
      const cutoff = Date.now() - OUTBOUND_TTL_MS;
      if (Array.isArray(raw)) {
        for (const it of raw) {
          if (it && typeof it.text === 'string' && Number(it.queuedAt || 0) >= cutoff) {
            outboundQueue.push({
              text: it.text,
              opts: it.opts && typeof it.opts === 'object' ? it.opts : {},
              attempts: Number(it.attempts || 0),
              queuedAt: Number(it.queuedAt || Date.now())
            });
          }
        }
      }
    } catch {}
  }

  loadOutboundQueue();

  function scheduleOutboundFlush(delayMs = 3000) {
    if (outboundTimer || outboundQueue.length === 0) return;
    outboundTimer = setTimeout(async () => {
      outboundTimer = null;
      await flushOutboundQueue();
    }, delayMs);
    outboundTimer.unref?.();
  }

  async function flushOutboundQueue() {
    while (outboundQueue.length > 0) {
      const item = outboundQueue[0];
      try {
        await sendText(item.text, item.opts);
        outboundQueue.shift();
        saveOutboundQueue();
        logLine({
          event: 'telegram.outbound_delivered',
          attempt: item.attempts + 1,
          remaining: outboundQueue.length,
          chars: item.text.length
        });
      } catch (err) {
        item.attempts += 1;
        const isApiErr = Boolean(err?.telegramError);
        if (isApiErr || item.attempts >= OUTBOUND_MAX_RETRIES) {
          outboundQueue.shift();
          saveOutboundQueue();
          logLine({
            event: 'telegram.outbound_dropped',
            attempts: item.attempts,
            error: String(err?.message || err),
            chars: item.text.length
          });
          continue;
        }
        saveOutboundQueue();
        const backoffMs = Math.min(60000, 3000 * Math.pow(2, item.attempts - 1));
        logLine({
          event: 'telegram.outbound_retry_scheduled',
          attempt: item.attempts,
          nextRetryMs: backoffMs,
          error: String(err?.message || err)
        });
        scheduleOutboundFlush(backoffMs);
        return;
      }
    }
  }

  async function sendTextReliable(text, opts = {}) {
    try {
      return await sendText(text, opts);
    } catch (err) {
      if (err?.telegramError) throw err;
      if (outboundQueue.length >= OUTBOUND_MAX_QUEUE) outboundQueue.shift();
      outboundQueue.push({ text, opts, attempts: 1, queuedAt: Date.now() });
      saveOutboundQueue();
      logLine({
        event: 'telegram.outbound_queued',
        queueSize: outboundQueue.length,
        error: String(err?.message || err),
        chars: String(text || '').length
      });
      scheduleOutboundFlush(4000);
      return { ok: false, queued: true, error: String(err?.message || err) };
    }
  }

  function primaryChatId() {
    for (const id of config.allowedChatIds) return id;
    return null;
  }

  async function sendText(text, { chatId = null, html = true, rawHtml = false, disablePreview = true, replyMarkup = null } = {}) {
    const targetChat = chatId || primaryChatId();
    if (!config.token || !targetChat) return { ok: false, skipped: true };

    const raw = String(text || '').trim();
    if (!raw) return { ok: false, skipped: true };

    // rawHtml=true means caller already constructed safe Telegram HTML (<b>, <code>, <i>).
    // Otherwise convert Markdown to Telegram HTML unless a long code fence would split mid-block.
    const useHtml = rawHtml || (html && !(raw.includes('```') && raw.length > 3600));
    const formatted = rawHtml ? raw : useHtml ? markdownToTelegramHtml(raw) : raw;
    const chunks = splitChunks(formatted, 3900);

    for (let i = 0; i < chunks.length; i++) {
      const prefix = chunks.length > 1 ? `[${i + 1}/${chunks.length}]\n` : '';
      const chunkText = prefix + chunks[i];
      try {
        const isLast = i === chunks.length - 1;
        await tgApi('sendMessage', {
          chat_id: targetChat,
          text: chunkText,
          ...(useHtml ? { parse_mode: 'HTML' } : {}),
          ...(isLast && replyMarkup ? { reply_markup: replyMarkup } : {}),
          disable_web_page_preview: disablePreview
        });
      } catch (error) {
        if (useHtml) {
          // Fallback to plain text if HTML entity parsing failed
          const plainChunks = splitChunks(raw, 3900);
          for (let j = i; j < plainChunks.length; j++) {
            const pPrefix = plainChunks.length > 1 ? `[${j + 1}/${plainChunks.length}]\n` : '';
            await tgApi('sendMessage', {
              chat_id: targetChat,
              text: pPrefix + plainChunks[j],
              disable_web_page_preview: disablePreview
            });
          }
          break;
        }
        throw error;
      }
    }
    return { ok: true, chunks: chunks.length };
  }

  async function sendFile({ filePath, caption = '', asPhoto = null, chatId = null } = {}) {
    const targetChat = String(chatId || primaryChatId() || '').trim();
    if (!targetChat) throw new Error('TELEGRAM_CHAT_ID is not configured');
    if (!config.token) throw new Error('TELEGRAM_BOT_TOKEN is not set');
    const resolved = path.resolve(String(filePath || ''));
    if (!fs.existsSync(resolved)) throw new Error(`File not found: ${resolved}`);
    const stat = fs.statSync(resolved);
    if (!stat.isFile()) throw new Error(`Not a file: ${resolved}`);
    if (stat.size > 49 * 1024 * 1024) throw new Error('File exceeds Telegram 50MB Bot API limit');

    const ext = path.extname(resolved).toLowerCase();
    const isImg = ['.png', '.jpg', '.jpeg', '.webp'].includes(ext);
    const usePhoto = asPhoto === true || (asPhoto === null && isImg && stat.size < 10 * 1024 * 1024);
    const method = usePhoto ? 'sendPhoto' : 'sendDocument';
    const field = usePhoto ? 'photo' : 'document';

    const buf = fs.readFileSync(resolved);
    const form = new FormData();
    form.set('chat_id', targetChat);
    if (caption) {
      form.set('caption', String(caption).slice(0, 1024));
    }
    form.set(field, new Blob([buf]), path.basename(resolved));

    const url = `${config.apiBase}/bot${config.token}/${method}`;
    const res = await fetch(url, {
      method: 'POST',
      body: form,
      signal: AbortSignal.timeout(60000)
    });
    const data = await res.json().catch(() => null);
    if (!res.ok || !data?.ok) {
      throw new Error(data?.description || `Telegram HTTP ${res.status}`);
    }
    logLine({ event: 'telegram.file_sent', method, file: path.basename(resolved), bytes: stat.size });
    return { ok: true, method, file: resolved, bytes: stat.size, messageId: data.result?.message_id || null };
  }

  async function downloadTelegramMedia(msg) {
    let fileId = null;
    let origName = '';
    let mime = '';
    let kind = '';
    if (Array.isArray(msg.photo) && msg.photo.length) {
      const best = msg.photo[msg.photo.length - 1];
      fileId = best.file_id;
      origName = 'photo.jpg';
      mime = 'image/jpeg';
      kind = 'photo';
    } else if (msg.document?.file_id) {
      fileId = msg.document.file_id;
      origName = msg.document.file_name || 'document.bin';
      mime = msg.document.mime_type || 'application/octet-stream';
      kind = 'document';
    } else if (msg.voice?.file_id) {
      fileId = msg.voice.file_id;
      origName = 'voice.ogg';
      mime = msg.voice.mime_type || 'audio/ogg';
      kind = 'voice';
    } else if (msg.audio?.file_id) {
      fileId = msg.audio.file_id;
      origName = msg.audio.file_name || 'audio.mp3';
      mime = msg.audio.mime_type || 'audio/mpeg';
      kind = 'audio';
    } else if (msg.video?.file_id) {
      fileId = msg.video.file_id;
      origName = msg.video.file_name || 'video.mp4';
      mime = msg.video.mime_type || 'video/mp4';
      kind = 'video';
    }
    if (!fileId) return null;

    const meta = await tgApi('getFile', { file_id: fileId }, { timeoutMs: 20000 });
    const remotePath = meta?.file_path;
    if (!remotePath) throw new Error('Telegram getFile returned no file_path');

    const dlUrl = `${config.apiBase}/file/bot${config.token}/${remotePath}`;
    const res = await fetch(dlUrl, { signal: AbortSignal.timeout(60000) });
    if (!res.ok) throw new Error(`Download failed HTTP ${res.status}`);
    const arrBuf = await res.arrayBuffer();
    const buf = Buffer.from(arrBuf);

    fs.mkdirSync(INBOX_DIR, { recursive: true });
    const ts = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 15);
    const safeName = path.basename(origName || path.basename(remotePath)).replace(/[^a-zA-Z0-9._-]+/g, '_');
    const localPath = path.join(INBOX_DIR, `${ts}_${safeName}`);
    fs.writeFileSync(localPath, buf);
    logLine({ event: 'telegram.media_saved', kind, path: localPath, bytes: buf.length, mime });
    return { kind, localPath, bytes: buf.length, mime, fileName: path.basename(localPath) };
  }

  function runLocalShell(command, timeoutMs = 8000) {
    return new Promise(resolve => {
      cpExec(command, { timeout: timeoutMs, env: { ...process.env, DISPLAY: process.env.DISPLAY || ':0' } }, (err, stdout, stderr) => {
        resolve({ ok: !err, stdout: String(stdout || '').trim(), stderr: String(stderr || '').trim(), error: err ? String(err.message || err) : null });
      });
    });
  }

  function canonicalizeConnectUrl(rawUrl) {
    if (typeof rawUrl !== 'string') return null;
    const cleaned = rawUrl.trim().replace(/^[<(\[\s]+|[>)\]\s.,;]+$/g, '');
    const valid = normalizeConversationUrl ? normalizeConversationUrl(cleaned) : cleaned;
    if (!valid || !providerFromUrl(valid)) return null;
    return valid.replace(/[?#].*$/, '').replace(/\/+$/, '');
  }

  async function connectConversationFromTelegram(chatId, rawUrl, modeArg = '') {
    const url = canonicalizeConnectUrl(rawUrl);
    if (!url) {
      await sendText(
        '⚠️ URL không hợp lệ.\n' +
          'Hãy gửi đúng link hội thoại Gemini hoặc ChatGPT, ví dụ:\n' +
          '<code>/connect https://gemini.google.com/app/&lt;id&gt;</code>\n' +
          '<code>/connect https://chatgpt.com/c/&lt;uuid&gt;</code>\n\n' +
          'Tuỳ chọn thêm ở cuối: <code>cont</code> (bật chờ liên tục) hoặc <code>once</code> (1 lượt / Task).',
        { chatId, rawHtml: true }
      );
      return true;
    }

    let conv = null;
    for (const c of conversations.values()) {
      if (c.url === url || canonicalizeConnectUrl(c.url) === url) {
        conv = c;
        break;
      }
    }
    const isNew = !conv;
    if (!conv) {
      if (typeof ensureConversation !== 'function') {
        await sendText('⚠️ Bridge hiện chưa hỗ trợ tạo hội thoại mới từ Telegram.', { chatId, rawHtml: true });
        return true;
      }
      conv = ensureConversation(url);
    }

    conv.verified = true;
    const mode = String(modeArg || '').trim().toLowerCase();
    if (['cont', 'on', '1', 'true', 'continuous'].includes(mode)) {
      conv.continuous = true;
      conv.continuousExplicit = true;
    } else if (['once', 'off', '0', 'false', 'task', '1-shot'].includes(mode)) {
      conv.continuous = false;
      conv.continuousExplicit = true;
    }

    setConversationPinned(conv, true);
    journal(conv, 'paired', { source: 'telegram-connect', isNew });
    journal(conv, 'verified', { source: 'telegram-connect', continuous: Boolean(conv.continuous) });
    broadcastAll({ type: 'telegram.openTab', conversationUrl: conv.url, conversationId: conv.id });

    const prov = (providerFromUrl(conv.url) || 'web').toUpperCase();
    await sendText(
      `✅ <b>Đã kết nối, verify &amp; ghim tab ${isNew ? 'mới' : 'hiện có'}!</b>\n\n` +
        `• Hội thoại: [${escapeHtml(prov)}] <code>${escapeHtml(shortSlug(conv.url))}</code>\n` +
        `• Định tuyến: 📌 Pinned (đồng bộ Extension &amp; Panel)\n` +
        `• Continuous mode: <b>${conv.continuous ? 'BẬT (chờ liên tục)' : 'TẮT (1 lượt / Task)'}</b>\n` +
        `• Trình duyệt: đã gửi tín hiệu mở/giữ tab nền trên Edge.`,
      { chatId, rawHtml: true }
    );
    return true;
  }

  function displayTitle(conv) {
    if (!conv) return '';
    if (typeof conv.customTitle === 'string' && conv.customTitle.trim()) return conv.customTitle.trim();
    if (typeof conv.tabTitle === 'string' && conv.tabTitle.trim()) return conv.tabTitle.trim();
    if (Array.isArray(conv.events)) {
      for (let i = conv.events.length - 1; i >= 0; i--) {
        const ev = conv.events[i];
        if (ev?.type === 'progress' && ev?.payload?.title) {
          const t = String(ev.payload.title).trim();
          if (t) return t.slice(0, 120);
        }
      }
    }
    return '';
  }

  function isPinned(conv) {
    if (!conv) return false;
    const prov = providerFromUrl(conv.url);
    return Boolean(prov && pinnedConversations.get(prov) === conv.id);
  }

  function isActiveTab(conv, now = Date.now()) {
    if (!conv) return false;
    const prov = providerFromUrl(conv.url);
    const entry = prov ? activeTabs.get(prov) : null;
    if (!entry) return false;
    if (entry instanceof Map) {
      const at = entry.get(conv.url);
      return Boolean(at && now - at <= activeTtlMs);
    }
    return Boolean(now - entry.at <= activeTtlMs && entry.url === conv.url);
  }

  function listSortedConversations() {
    const now = Date.now();
    return [...conversations.values()].sort((a, b) => {
      const score = c => (isPinned(c) ? 4 : 0) + (isActiveTab(c, now) ? 2 : 0) + (c.verified ? 1 : 0);
      const diff = score(b) - score(a);
      if (diff !== 0) return diff;
      return (b.lastSeenAt || 0) - (a.lastSeenAt || 0);
    });
  }

  function resolveTargetConversation() {
    const now = Date.now();

    // 1. Pinned conversation matching preferredProvider (if user selected via /use or /pin)
    if (preferredProvider) {
      const prefId = pinnedConversations.get(preferredProvider);
      if (prefId && conversations.has(prefId)) {
        return conversations.get(prefId);
      }
    }

    // 2. Any pinned conversation synced with Panel / Extension Popup
    const pinnedList = [];
    for (const [prov, convId] of pinnedConversations.entries()) {
      const conv = conversations.get(convId);
      if (conv) pinnedList.push({ prov, conv });
      else pinnedConversations.delete(prov);
    }
    if (pinnedList.length) {
      pinnedList.sort((a, b) => {
        const aAct = isActiveTab(a.conv, now) ? 1 : 0;
        const bAct = isActiveTab(b.conv, now) ? 1 : 0;
        if (bAct !== aAct) return bAct - aAct;
        return (b.conv.lastSeenAt || 0) - (a.conv.lastSeenAt || 0);
      });
      return pinnedList[0].conv;
    }

    // 3. Visible active tab announced by extension
    const activeList = [];
    for (const [, entry] of activeTabs.entries()) {
      if (!entry) continue;
      if (entry instanceof Map) {
        for (const [url, at] of entry.entries()) {
          if (now - at <= activeTtlMs) activeList.push({ url, at });
        }
      } else if (entry.url && now - entry.at <= activeTtlMs) {
        activeList.push({ url: entry.url, at: entry.at });
      }
    }
    activeList.sort((a, b) => b.at - a.at);

    for (const entry of activeList) {
      for (const conv of conversations.values()) {
        if (conv.url === entry.url && conv.verified) return conv;
      }
    }

    // 4. Most recently seen verified conversation
    const verified = [...conversations.values()]
      .filter(c => c.verified)
      .sort((a, b) => (b.lastSeenAt || 0) - (a.lastSeenAt || 0));
    if (verified.length) return verified[0];

    // 5. Any known conversation
    const all = [...conversations.values()].sort((a, b) => (b.lastSeenAt || 0) - (a.lastSeenAt || 0));
    return all[0] || null;
  }

  function setConversationContinuous(conv, enabled) {
    conv.continuous = Boolean(enabled);
    conv.continuousExplicit = true;
    journal(conv, 'continuous.changed', { enabled: conv.continuous, source: 'telegram' });
    broadcastAll({ type: 'panel.state.changed', conversationId: conv.id });
    scheduleSave();
    return conv.continuous;
  }

  function setConversationPinned(conv, pinned) {
    const prov = providerFromUrl(conv.url);
    if (!prov) return false;
    if (pinned) {
      if (!conv.verified) {
        conv.verified = true;
        journal(conv, 'verified', { source: 'telegram-pin' });
      }
      pinnedConversations.set(prov, conv.id);
      preferredProvider = prov;
      let tabMap = activeTabs.get(prov);
      if (!(tabMap instanceof Map)) {
        tabMap = new Map();
        activeTabs.set(prov, tabMap);
      }
      tabMap.set(conv.url, Date.now());
      journal(conv, 'pinned', { provider: prov, source: 'telegram' });
    } else {
      if (pinnedConversations.get(prov) === conv.id) {
        pinnedConversations.delete(prov);
      }
      if (preferredProvider === prov) preferredProvider = null;
      journal(conv, 'unpinned', { provider: prov, source: 'telegram' });
    }
    broadcastAll({ type: 'panel.state.changed', provider: prov, conversationId: conv.id });
    scheduleSave();
    return pinned;
  }

  function pruneInjectJobs() {
    const cutoff = Date.now() - 5 * 60 * 1000;
    while (injectJobs.length > 0 && (injectJobs.length > 50 || injectJobs[0].createdAt < cutoff)) {
      injectJobs.shift();
    }
  }

  function getPendingInjectJobs(conversationUrl = '') {
    pruneInjectJobs();
    const cutoff = Date.now() - 2 * 60 * 1000;
    return injectJobs.filter(job => {
      if (job.ackedAt || job.createdAt < cutoff) return false;
      if (!conversationUrl) return true;
      return job.conversationUrl === conversationUrl;
    });
  }

  function ackInjectJob(jobId) {
    const job = injectJobs.find(j => j.id === jobId);
    if (!job) return null;
    if (!job.ackedAt) {
      job.ackedAt = Date.now();
      activeTelegramTurns.set(job.conversationId, {
        jobId: job.id,
        startedAt: Date.now(),
        source: 'inject'
      });
      const conv = conversations.get(job.conversationId);
      if (conv) {
        journal(conv, 'telegram.injected', { jobId: job.id, preview: job.content.slice(0, 200) });
      }
      logLine({ event: 'telegram.inject_acked', jobId: job.id, conversationId: job.conversationId });
    }
    return job;
  }

  async function handleWebReply({ conversationUrl, conversationId, jobId, content }) {
    const clean = String(content || '').trim();
    if (!clean) return { ok: false, error: 'empty content' };

    let conv = conversationId ? conversations.get(conversationId) : null;
    if (!conv && conversationUrl) {
      for (const c of conversations.values()) {
        if (c.url === conversationUrl) {
          conv = c;
          break;
        }
      }
    }
    if (!conv) return { ok: false, error: 'conversation not found' };

    const turn = activeTelegramTurns.get(conv.id);
    const isTelegramTurn = Boolean(jobId || (turn && Date.now() - turn.startedAt < 3 * 60 * 60 * 1000));
    if (!isTelegramTurn && !config.forwardAllReplies) {
      return { ok: true, forwarded: false, reason: 'not-telegram-turn' };
    }

    // Claim job + dedupe state synchronously BEFORE awaiting network I/O
    // so concurrent POSTs from multiple WS/content-script observers never double-send.
    if (jobId) {
      const job = injectJobs.find(j => j.id === jobId);
      if (job) {
        if (job.repliedAt) return { ok: true, forwarded: false, reason: 'already-replied' };
        job.repliedAt = Date.now();
      }
    }
    activeTelegramTurns.delete(conv.id);
    saveActiveTurns();

    if (wasRecentlyForwarded(conv.id, clean)) {
      return { ok: true, forwarded: false, reason: 'deduplicated' };
    }

    recordProgressSent(conv.id, clean);
    const delivery = await sendTextReliable(clean);
    journal(conv, 'telegram.reply_forwarded', { preview: clean.slice(0, 200), queued: Boolean(delivery?.queued) });
    return { ok: true, forwarded: true, queued: Boolean(delivery?.queued) };
  }

  async function routeIncomingPrompt(chatId, text) {
    const conv = resolveTargetConversation();
    if (!conv) {
      await sendText(
        '⚠️ Chưa có tab Gemini/ChatGPT nào được kết nối với ChatCMD Bridge.\n' +
          'Hãy mở Gemini hoặc ChatGPT trên máy tính và bấm <b>Connect &amp; verify</b> trong extension.',
        { chatId, rawHtml: true }
      );
      return;
    }

    const provider = providerFromUrl(conv.url) || 'web';
    logLine({
      event: 'telegram.prompt_received',
      chatId: String(chatId),
      conversationId: conv.id,
      provider,
      pinned: isPinned(conv),
      continuous: Boolean(conv.continuous),
      waiters: conv.waiters.length,
      chars: text.length
    });

    // Path A: Model is actively waiting in agent_continuous_wait -> deliver immediately via MCP!
    if (conv.waiters.length > 0) {
      activeTelegramTurns.set(conv.id, {
        jobId: null,
        startedAt: Date.now(),
        source: 'waiter'
      });
      saveActiveTurns();
      enqueue(conv, text);
      await sendText(
        `⚡ Đã chuyển thẳng vào phiên <b>${escapeHtml(provider)}</b> (<code>${escapeHtml(shortSlug(conv.url))}</code>)...`,
        { chatId, rawHtml: true }
      );
      return;
    }

    // Path B: Model turn has ended / idle -> inject prompt directly into browser tab via extension!
    pruneInjectJobs();
    const job = {
      id: crypto.randomUUID(),
      conversationId: conv.id,
      conversationUrl: conv.url,
      provider,
      content: text,
      createdAt: Date.now(),
      ackedAt: null,
      repliedAt: null
    };
    injectJobs.push(job);
    activeTelegramTurns.set(conv.id, {
      jobId: job.id,
      startedAt: Date.now(),
      source: 'inject'
    });
    saveActiveTurns();
    journal(conv, 'telegram.inject_queued', { jobId: job.id, preview: text.slice(0, 200) });
    broadcastAll({ type: 'telegram.inject', job });

    await sendText(
      `📨 Đã gửi tới tab <b>${escapeHtml(provider)}</b> (<code>${escapeHtml(shortSlug(conv.url))}</code>)...`,
      { chatId, rawHtml: true }
    );

    // Fallback if browser extension does not pick up the inject job within injectFallbackMs
    const fallbackTimer = setTimeout(async () => {
      if (job.ackedAt) return;
      const idx = injectJobs.indexOf(job);
      if (idx !== -1) injectJobs.splice(idx, 1);
      enqueue(conv, text);
      logLine({ event: 'telegram.inject_fallback_queued', jobId: job.id, conversationId: conv.id });
      try {
        await sendText(
          '⚠️ Tab trình duyệt chưa phản hồi inject tự động (tab có thể đang đóng hoặc extension cần Reload). Tin nhắn đã được đưa vào hàng đợi panel.',
          { chatId, rawHtml: true }
        );
      } catch {}
    }, config.injectFallbackMs);
    fallbackTimer.unref?.();
  }

  function formatStatusMessage(chatId) {
    const conv = resolveTargetConversation();
    const prov = conv ? providerFromUrl(conv.url) || 'web' : null;
    const pinned = isPinned(conv);
    const active = isActiveTab(conv);
    const mode = conv
      ? conv.waiters.length > 0
        ? '⚡ Continuous wait (nhận ngay lập tức)'
        : '🌐 Sẵn sàng auto-inject qua trình duyệt'
      : '⚪ Chưa có tab kết nối';
    const contLabel = conv ? (conv.continuous ? 'BẬT (chờ liên tục)' : 'TẮT (1 lượt / Task)') : '—';
    const streak = conv ? conv.turnToolStreak || 0 : 0;

    return (
      `📊 <b>Trạng thái ChatCMD Bridge</b>\n\n` +
      `• Tab mục tiêu: ${conv ? `<b>${escapeHtml(prov.toUpperCase())}</b> ${displayTitle(conv) ? `<b>${escapeHtml(displayTitle(conv))}</b> ` : ''}<code>${escapeHtml(shortSlug(conv.url))}</code>` : '<i>không có</i>'}\n` +
      `• Định tuyến: ${conv ? (pinned ? '📌 Đã ghim cố định (Pinned)' : active ? '🟢 Theo tab đang mở (Active)' : '🕒 Fallback gần nhất') : '—'}\n` +
      `• Continuous mode: <b>${contLabel}</b>\n` +
      `• Chế độ nhận lệnh: ${mode}\n` +
      `• Tool streak: <code>${streak}</code>${streak >= 8 ? ' ⚠️ (sắp cần checkpoint)' : ''}\n` +
      `• Hàng đợi panel: <code>${conv ? conv.queue.length : 0}</code> · Tổng tab: <code>${conversations.size}</code>\n` +
      `• Workspace: <code>${escapeHtml(workspace)}</code>`
    );
  }

  async function handleCommand(chatId, rawText) {
    const parts = rawText.trim().split(/\s+/);
    const cmd = parts[0].toLowerCase().replace(/@.+$/, '');
    const arg1 = (parts[1] || '').trim().toLowerCase();

    if (cmd === '/id') {
      await sendText(`🆔 Chat ID của bạn: <code>${escapeHtml(String(chatId))}</code>`, { chatId, rawHtml: true });
      return true;
    }

    if (cmd === '/start' || cmd === '/help') {
      const conv = resolveTargetConversation();
      const targetInfo = conv
        ? `<code>${escapeHtml(shortSlug(conv.url))}</code> (${isPinned(conv) ? '📌 Pinned' : 'Auto'}, ${conv.continuous ? 'CONT:ON' : '1-SHOT'})`
        : '<i>chưa kết nối tab nào</i>';
      await sendText(
        `🤖 <b>ChatCMD Bridge Telegram (Đồng bộ Panel)</b>\n\n` +
          `• Tab mục tiêu: ${targetInfo}\n` +
          `• Workspace: <code>${escapeHtml(workspace)}</code>\n\n` +
          `<b>Lệnh điều khiển đồng bộ Panel:</b>\n` +
          `/status — Xem trạng thái tab, pin, continuous &amp; tool streak\n` +
          `/tabs — Liệt kê tất cả hội thoại đã lưu\n` +
          `/connect &lt;url&gt; [cont|once] — Kết nối, verify &amp; ghim tab mới từ xa\n` +
          `/use &lt;số&gt; — Chọn &amp; ghim hội thoại số N từ /tabs\n` +
          `/rename [số] &lt;tên mới&gt; — Đổi tên hội thoại hiện tại hoặc số N (dùng clear để xóa tên)\n` +
          `/pin [on|off|số] — Ghim hoặc bỏ ghim định tuyến tab\n` +
          `/unpin — Bỏ ghim để tự động theo tab đang mở\n` +
          `/continuous [on|off] — Bật/tắt Continuous mode riêng cho tab này\n` +
          `/stop — Dừng phiên agent_continuous_wait đang treo\n` +
          `/clear — Xoá hàng đợi panel đang tồn đọng\n` +
          `/sys — Xem pin, RAM, CPU, Keep-Awake &amp; Extension\n` +
          `/lock — Hạ sáng 0%, khóa màn hình &amp; tắt hiển thị\n` +
          `/awake [on|off] — Bật/tắt chế độ chống ngủ Linux\n` +
          `/extreload — Reload browser extension từ xa\n` +
          `/restart — Khởi động lại ChatCMD Bridge\n` +
          `/reload — Nạp lại cấu hình .env\n` +
          `/id — Xem Chat ID\n\n` +
          `Gửi bất kỳ tin nhắn văn bản nào để điều khiển Gemini/ChatGPT trên máy tính.`,
        { chatId, rawHtml: true }
      );
      return true;
    }

    if (cmd === '/status') {
      const replyMarkup = {
        inline_keyboard: [
          [
            { text: '📑 Tabs', callback_data: 'cmd:tabs' },
            { text: '🐶 DRL Watchdog', callback_data: 'cmd:drl' }
          ],
          [
            { text: '🔄 Reload Ext', callback_data: 'cmd:extreload' },
            { text: '🩺 Restart Bridge', callback_data: 'cmd:restart' }
          ],
          [
            { text: '📊 Làm mới', callback_data: 'cmd:status' }
          ]
        ]
      };
      await sendText(formatStatusMessage(chatId), { chatId, rawHtml: true, replyMarkup });
      return true;
    }

    if (cmd === '/drl') {
      const r = await runLocalShell(
        "echo ACTIVE=$(systemctl --user is-active drl-watchdog.service 2>/dev/null || echo unknown); " +
        "echo DRIVERS=$(pgrep -fc 'playwright/driver/node' 2>/dev/null || echo 0); " +
        "systemctl --user show drl-watchdog.service -p MemoryCurrent,MemorySwapCurrent,TasksCurrent,StatusText 2>/dev/null || true; " +
        "free -h | awk '/^Mem:|^Swap:/{print $1,$3"/"$2}'",
        6000
      );
      const out = String(r.stdout || r.stderr || '').trim() || '(không đọc được trạng thái)';
      await sendText(`🐶 <b>DRL Watchdog</b>\n<pre>${escapeHtml(out)}</pre>`, {
        chatId,
        rawHtml: true,
        replyMarkup: {
          inline_keyboard: [[
            { text: '🔄 Làm mới DRL', callback_data: 'cmd:drl' },
            { text: '📊 Bridge Status', callback_data: 'cmd:status' }
          ]]
        }
      });
      return true;
    }

    if (cmd === '/tabs' || cmd === '/list') {
      const list = listSortedConversations();
      if (!list.length) {
        await sendText('⚪ Chưa có hội thoại nào trong bridge. Mở Gemini/ChatGPT và bấm <b>Connect &amp; verify</b> trong extension.', { chatId, rawHtml: true });
        return true;
      }
      const target = resolveTargetConversation();
      const now = Date.now();
      const lines = list.slice(0, 15).map((c, idx) => {
        const prov = (providerFromUrl(c.url) || 'web').toUpperCase();
        const title = displayTitle(c);
        const titlePart = title
          ? `<b>${escapeHtml(title)}</b>${c.customTitle ? ' ✏️' : ''}`
          : '<i>(chưa có tên)</i>';
        const flags = [`<code>${escapeHtml(shortSlug(c.url))}</code>`];
        if (target && c.id === target.id) flags.push('👉 TARGET');
        if (isPinned(c)) flags.push('📌 PIN');
        if (isActiveTab(c, now)) flags.push('🟢 ACTIVE');
        flags.push(c.continuous ? 'CONT:ON' : '1-SHOT');
        if (c.queue.length) flags.push(`Q:${c.queue.length}`);
        return `<b>${idx + 1}.</b> [${prov}] ${titlePart}\n   ${flags.join(' · ')}`;
      });
      const btnCount = Math.min(list.length, 8);
      const rows = [];
      for (let i = 0; i < btnCount; i += 4) {
        const row = [];
        for (let j = i; j < Math.min(i + 4, btnCount); j++) {
          const isCur = target && list[j].id === target.id;
          row.push({ text: `${isCur ? '✅ ' : '👉 '}#${j + 1}`, callback_data: `use:${j + 1}` });
        }
        rows.push(row);
      }
      rows.push([
        { text: '🔄 Làm mới', callback_data: 'cmd:tabs' },
        { text: '📊 Status', callback_data: 'cmd:status' }
      ]);
      await sendText(
        `📑 <b>Danh sách hội thoại (${list.length})</b>\n\n${lines.join('\n')}\n\nBấm nút bên dưới để chuyển tab ngay, hoặc dùng <code>/use &lt;số&gt;</code>.`,
        { chatId, rawHtml: true, replyMarkup: { inline_keyboard: rows } }
      );
      return true;
    }

    if (cmd === '/rename' || cmd === '/name') {
      const rest = rawText.replace(/^\/(?:rename|name)(?:@[\w_]+)?\s*/i, '').trim();
      if (!rest) {
        await sendText(
          '✏️ <b>Đổi tên hội thoại</b>\n\n' +
          '• <code>/rename Tên mới</code> — đổi tên tab mục tiêu hiện tại\n' +
          '• <code>/rename 2 Tên mới</code> — đổi tên tab số 2 trong /tabs\n' +
          '• <code>/rename clear</code> hoặc <code>/rename 2 clear</code> — xóa tên tùy chỉnh',
          { chatId, rawHtml: true }
        );
        return true;
      }
      const list = listSortedConversations();
      let conv = null;
      let newName = rest;
      const numMatch = rest.match(/^(\d+)\s+([\s\S]+)$/);
      if (numMatch) {
        const idx = parseInt(numMatch[1], 10);
        if (idx >= 1 && idx <= list.length) {
          conv = list[idx - 1];
          newName = numMatch[2].trim();
        }
      }
      if (!conv) {
        conv = resolveTargetConversation();
      }
      if (!conv) {
        await sendText('⚠️ Chưa có tab mục tiêu nào. Dùng <code>/tabs</code> rồi <code>/rename &lt;số&gt; &lt;tên&gt;</code>.', { chatId, rawHtml: true });
        return true;
      }
      if (/^(clear|reset|-)$/i.test(newName)) {
        conv.customTitle = null;
        scheduleSave();
        const fallback = displayTitle(conv) || shortSlug(conv.url);
        await sendText(`🧹 Đã xóa tên tùy chỉnh của <code>${escapeHtml(shortSlug(conv.url))}</code> (hiển thị lại: <b>${escapeHtml(fallback)}</b>).`, { chatId, rawHtml: true });
        return true;
      }
      const cleaned = newName.replace(/\s+/g, ' ').trim().slice(0, 120);
      conv.customTitle = cleaned;
      scheduleSave();
      logLine({ event: 'telegram.conversation_renamed', conversationId: conv.id, customTitle: cleaned });
      await sendText(
        `✏️ Đã đổi tên tab <code>${escapeHtml(shortSlug(conv.url))}</code> thành:\n<b>${escapeHtml(cleaned)}</b>`,
        { chatId, rawHtml: true }
      );
      return true;
    }

    if (cmd === '/connect' || cmd === '/bind') {
      const rawUrlArg = (parts[1] || '').trim();
      const modeArg = (parts[2] || '').trim();
      if (!rawUrlArg) {
        const cur = resolveTargetConversation();
        await sendText(
          '🔗 <b>Cách dùng /connect:</b>\n' +
            '<code>/connect https://gemini.google.com/app/&lt;id&gt;</code>\n' +
            '<code>/connect https://chatgpt.com/c/&lt;uuid&gt; once</code>\n\n' +
            (cur ? `Tab mục tiêu hiện tại: <code>${escapeHtml(shortSlug(cur.url))}</code>` : 'Chưa có tab nào được ghép nối.'),
          { chatId, rawHtml: true }
        );
        return true;
      }
      return await connectConversationFromTelegram(chatId, rawUrlArg, modeArg);
    }

    if (cmd === '/use' || cmd === '/tab') {
      const rawArg1 = (parts[1] || '').trim();
      if (/^https?:\/\//i.test(rawArg1)) {
        return await connectConversationFromTelegram(chatId, rawArg1, (parts[2] || '').trim());
      }
      const list = listSortedConversations();
      const idx = Number(arg1);
      if (!idx || idx < 1 || idx > list.length) {
        await sendText(`⚠️ Hãy nhập số thứ tự hợp lệ (1..${list.length}). Xem danh sách bằng <code>/tabs</code>.`, { chatId, rawHtml: true });
        return true;
      }
      const chosen = list[idx - 1];
      setConversationPinned(chosen, true);
      const prov = (providerFromUrl(chosen.url) || 'web').toUpperCase();
      await sendText(
        `📌 Đã chọn &amp; ghim tab <b>#${idx}</b>: [${prov}] <code>${escapeHtml(shortSlug(chosen.url))}</code>\n` +
          `• Continuous mode: <b>${chosen.continuous ? 'BẬT' : 'TẮT'}</b> (đã đồng bộ với Extension Popup &amp; Panel)`,
        { chatId, rawHtml: true }
      );
      return true;
    }

    if (cmd === '/unpin') {
      const conv = resolveTargetConversation();
      if (!conv) {
        await sendText('⚠️ Chưa có hội thoại nào đang hoạt động.', { chatId, rawHtml: true });
        return true;
      }
      setConversationPinned(conv, false);
      await sendText(
        `🔓 Đã bỏ ghim <code>${escapeHtml(shortSlug(conv.url))}</code>. Bridge sẽ tự động đi theo tab đang mở (đã đồng bộ Panel).`,
        { chatId, rawHtml: true }
      );
      return true;
    }

    if (cmd === '/pin') {
      const list = listSortedConversations();
      if (/^\d+$/.test(arg1)) {
        const idx = Number(arg1);
        if (idx < 1 || idx > list.length) {
          await sendText(`⚠️ Số thứ tự không hợp lệ (1..${list.length}).`, { chatId, rawHtml: true });
          return true;
        }
        const chosen = list[idx - 1];
        setConversationPinned(chosen, true);
        await sendText(`📌 Đã ghim cố định tab #${idx}: <code>${escapeHtml(shortSlug(chosen.url))}</code> (đã đồng bộ Panel).`, { chatId, rawHtml: true });
        return true;
      }
      const conv = resolveTargetConversation();
      if (!conv) {
        await sendText('⚠️ Chưa có hội thoại nào để ghim.', { chatId, rawHtml: true });
        return true;
      }
      let nextPin;
      if (arg1 === 'on' || arg1 === '1' || arg1 === 'true') nextPin = true;
      else if (arg1 === 'off' || arg1 === '0' || arg1 === 'false') nextPin = false;
      else nextPin = !isPinned(conv);
      setConversationPinned(conv, nextPin);
      await sendText(
        nextPin
          ? `📌 Đã ghim cố định tab <code>${escapeHtml(shortSlug(conv.url))}</code> (đã đồng bộ Extension &amp; Panel).`
          : `🔓 Đã bỏ ghim tab <code>${escapeHtml(shortSlug(conv.url))}</code> (đã đồng bộ Extension &amp; Panel).`,
        { chatId, rawHtml: true }
      );
      return true;
    }

    if (cmd === '/continuous' || cmd === '/cont') {
      const conv = resolveTargetConversation();
      if (!conv) {
        await sendText('⚠️ Chưa có hội thoại mục tiêu để đổi Continuous mode.', { chatId, rawHtml: true });
        return true;
      }
      let nextVal;
      if (arg1 === 'on' || arg1 === '1' || arg1 === 'true') nextVal = true;
      else if (arg1 === 'off' || arg1 === '0' || arg1 === 'false') nextVal = false;
      else nextVal = !conv.continuous;

      setConversationContinuous(conv, nextVal);
      if (!nextVal && conv.waiters.length > 0) {
        for (const waiter of [...conv.waiters]) {
          waiter.resolve({ status: 'stopped', messages: [] });
        }
      }
      await sendText(
        `🔁 <b>Continuous mode</b> cho <code>${escapeHtml(shortSlug(conv.url))}</code>: <b>${nextVal ? 'BẬT (chờ lệnh liên tục)' : 'TẮT (1 lượt / Task)'}</b>\n(Đã đồng bộ với Extension Popup &amp; Activity Panel)`,
        { chatId, rawHtml: true }
      );
      return true;
    }

    if (cmd === '/clear') {
      const conv = resolveTargetConversation();
      if (!conv) {
        await sendText('⚠️ Chưa có hội thoại nào đang hoạt động.', { chatId, rawHtml: true });
        return true;
      }
      const count = conv.queue.length;
      conv.queue.length = 0;
      broadcastAll({ type: 'panel.state.changed', conversationId: conv.id });
      scheduleSave();
      await sendText(
        count > 0
          ? `🧹 Đã xoá <b>${count}</b> tin nhắn tồn đọng trong hàng đợi panel của <code>${escapeHtml(shortSlug(conv.url))}</code>.`
          : 'ℹ️ Hàng đợi panel hiện đang trống.',
        { chatId, rawHtml: true }
      );
      return true;
    }

    if (cmd === '/workspace' || cmd === '/ws') {
      await sendText(`📂 Workspace: <code>${escapeHtml(workspace)}</code>`, { chatId, rawHtml: true });
      return true;
    }

    if (cmd === '/stop') {
      const conv = resolveTargetConversation();
      if (!conv) {
        await sendText('⚠️ Chưa có hội thoại nào đang hoạt động.', { chatId, rawHtml: true });
        return true;
      }
      const count = conv.waiters.length;
      for (const waiter of [...conv.waiters]) {
        waiter.resolve({ status: 'stopped', messages: [] });
      }
      journal(conv, 'stopped', { reason: 'telegram /stop' });
      await sendText(
        count > 0
          ? `🛑 Đã dừng ${count} phiên chờ continuous.`
          : 'ℹ️ Hiện không có phiên chờ continuous nào đang treo.',
        { chatId, rawHtml: true }
      );
      return true;
    }

    if (cmd === '/reload') {
      const state = reloadConfig();
      await sendText(
        `🔄 Đã nạp lại cấu hình <code>.env</code>.\n• Bot active: <b>${state.running}</b>\n• Allowed Chat IDs: <code>${escapeHtml([...config.allowedChatIds].join(', ') || '(trống)')}</code>`,
        { chatId, rawHtml: true }
      );
      return true;
    }

    if (cmd === '/sys') {
      const totalMemGb = (os.totalmem() / (1024 ** 3)).toFixed(1);
      const usedMemGb = ((os.totalmem() - os.freemem()) / (1024 ** 3)).toFixed(1);
      const load = os.loadavg().map(n => n.toFixed(2)).join(', ');
      const upMin = Math.floor(os.uptime() / 60);
      const upStr = `${Math.floor(upMin / 60)}h ${upMin % 60}m`;
      let batStr = 'N/A';
      try {
        const bats = fs.readdirSync('/sys/class/power_supply').filter(n => n.startsWith('BAT'));
        if (bats.length) {
          const cap = fs.readFileSync(`/sys/class/power_supply/${bats[0]}/capacity`, 'utf8').trim();
          const st = fs.readFileSync(`/sys/class/power_supply/${bats[0]}/status`, 'utf8').trim();
          batStr = `${cap}% (${st})`;
        }
      } catch {}
      const ka = ops.getKeepAwakeStatus ? ops.getKeepAwakeStatus() : null;
      const wsCount = ops.getWsSubscribers ? ops.getWsSubscribers() : 0;
      const kaStr = ka
        ? (ka.active ? `BẬT (${ka.method}${ka.sessionInhibitActive ? ' + Cinnamon' : ''})` : 'TẮT')
        : '—';
      await sendText(
        `🖥️ <b>Hệ thống Linux</b>\n\n` +
          `• Pin: <b>${escapeHtml(batStr)}</b>\n` +
          `• RAM: <code>${usedMemGb} / ${totalMemGb} GB</code>\n` +
          `• CPU Load (1/5/15m): <code>${load}</code>\n` +
          `• Uptime: <code>${upStr}</code>\n` +
          `• Keep-Awake: <b>${escapeHtml(kaStr)}</b>\n` +
          `• Extension WS: <code>${wsCount}</code> · Active turns: <code>${activeTelegramTurns.size}</code>`,
        { chatId, rawHtml: true }
      );
      return true;
    }

    if (cmd === '/lock') {
      await runLocalShell(
        'gdbus call --session --dest org.cinnamon.SettingsDaemon.Power --object-path /org/cinnamon/SettingsDaemon/Power --method org.cinnamon.SettingsDaemon.Power.Screen.SetPercentage 0 >/dev/null 2>&1 || true; ' +
        'cinnamon-screensaver-command -l >/dev/null 2>&1 || loginctl lock-session >/dev/null 2>&1 || true; ' +
        'sleep 0.4; xset dpms force off >/dev/null 2>&1 || true'
      );
      await sendText('🔒 Đã hạ đèn nền xuống 0%, khóa màn hình (Super+L) và tắt hiển thị. Bridge vẫn thức.', { chatId, rawHtml: true });
      return true;
    }

    if (cmd === '/awake') {
      if (!ops.setKeepAwake || !ops.getKeepAwakeStatus) {
        await sendText('⚠️ Bridge chưa hỗ trợ điều khiển keep-awake động.', { chatId, rawHtml: true });
        return true;
      }
      if (arg1 === 'on' || arg1 === '1' || arg1 === 'enable') {
        const st = ops.setKeepAwake(true);
        await sendText(`☀️ Đã <b>BẬT</b> Keep-Awake (active=${st.active}, sessionInhibit=${st.sessionInhibitActive}).`, { chatId, rawHtml: true });
        return true;
      }
      if (arg1 === 'off' || arg1 === '0' || arg1 === 'disable') {
        ops.setKeepAwake(false);
        await sendText('🌙 Đã <b>TẮT</b> Keep-Awake (nhả hết khóa chống ngủ để máy có thể suspend bình thường).', { chatId, rawHtml: true });
        return true;
      }
      const st = ops.getKeepAwakeStatus();
      await sendText(
        `⚡ Keep-Awake hiện tại: <b>${st.active ? 'BẬT' : 'TẮT'}</b> (sessionInhibit=${Boolean(st.sessionInhibitActive)}).\nDùng <code>/awake on</code> hoặc <code>/awake off</code> để chuyển đổi.`,
        { chatId, rawHtml: true }
      );
      return true;
    }

    if (cmd === '/extreload') {
      if (!ops.reloadExtension) {
        await sendText('⚠️ Bridge chưa hỗ trợ lệnh reload extension.', { chatId, rawHtml: true });
        return true;
      }
      const res = ops.reloadExtension();
      await sendText(
        `♻️ Đã gửi lệnh reload extension tới <code>${res.subscribers}</code> kết nối WebSocket. Extension sẽ tự nối lại sau ~1 giây.`,
        { chatId, rawHtml: true }
      );
      return true;
    }

    if (cmd === '/restart') {
      if (!ops.restartBridge) {
        await sendText('⚠️ Bridge chưa hỗ trợ tự restart từ Telegram.', { chatId, rawHtml: true });
        return true;
      }
      saveActiveTurns();
      await sendText('🔄 Đang khởi động lại ChatCMD Bridge (mất ~2 giây)...', { chatId, rawHtml: true });
      ops.restartBridge();
      return true;
    }

    return false;
  }

  async function processUpdate(update) {
    if (update?.callback_query) {
      const cq = update.callback_query;
      const cqChatId = String(cq.message?.chat?.id || cq.from?.id || '');
      const cqData = String(cq.data || '').trim();
      try {
        await tgApi('answerCallbackQuery', { callback_query_id: cq.id }, { timeoutMs: 8000 });
      } catch {}
      if (!cqChatId || !config.allowedChatIds.has(cqChatId) || !cqData) return;
      if (cqData.startsWith('use:')) {
        const idx = cqData.slice(4).trim();
        await handleCommand(cqChatId, `/use ${idx}`);
      } else if (cqData === 'cmd:tabs') {
        await handleCommand(cqChatId, '/tabs');
      } else if (cqData === 'cmd:status') {
        await handleCommand(cqChatId, '/status');
      } else if (cqData === 'cmd:drl') {
        await handleCommand(cqChatId, '/drl');
      } else if (cqData === 'cmd:extreload') {
        await handleCommand(cqChatId, '/extreload');
      } else if (cqData === 'cmd:restart') {
        await handleCommand(cqChatId, '/restart');
      }
      return;
    }

    const msg = update?.message || update?.edited_message;
    if (!msg || !msg.chat) return;

    const chatId = String(msg.chat.id);
    const hasMedia = Boolean((Array.isArray(msg.photo) && msg.photo.length) || msg.document || msg.voice || msg.audio || msg.video);
    const text = String(msg.text || msg.caption || '').trim();
    if (!text && !hasMedia) return;

    if (text.trim().toLowerCase().startsWith('/id')) {
      await handleCommand(chatId, text);
      return;
    }

    if (config.allowedChatIds.size === 0) {
      await sendText(
        `⚠️ Bot đã nhận kết nối nhưng <code>TELEGRAM_CHAT_ID</code> chưa được cấu hình trong <code>.env</code>.\n` +
          `Chat ID của bạn là: <code>${escapeHtml(chatId)}</code>\n` +
          `Hãy dán vào dòng <code>TELEGRAM_CHAT_ID=${escapeHtml(chatId)}</code> trong file <code>.env</code> và lưu lại.`,
        { chatId, rawHtml: true }
      );
      return;
    }

    if (!config.allowedChatIds.has(chatId)) {
      logLine({ event: 'telegram.unauthorized_chat', chatId });
      return;
    }

    if (text && text.startsWith('/')) {
      const handled = await handleCommand(chatId, text);
      if (handled) return;
    }

    let finalPrompt = text;
    if (hasMedia) {
      try {
        const saved = await downloadTelegramMedia(msg);
        if (saved) {
          const kb = (saved.bytes / 1024).toFixed(1);
          await sendText(
            `📎 Đã lưu ${escapeHtml(saved.kind)}: <code>${escapeHtml(saved.localPath)}</code> (${kb} KB)`,
            { chatId, rawHtml: true }
          );
          const header = `[Telegram ${saved.kind} saved locally: ${saved.localPath} (${saved.mime}, ${kb} KB)]`;
          finalPrompt = text ? `${header}
${text}` : `${header}
Hãy kiểm tra file vừa gửi.`;
        }
      } catch (err) {
        await sendText(`⚠️ Không tải được file từ Telegram: <code>${escapeHtml(String(err.message || err))}</code>`, { chatId, rawHtml: true });
        if (!finalPrompt) return;
      }
    }

    await routeIncomingPrompt(chatId, finalPrompt);
  }

  async function registerBotCommands(signal) {
    try {
      await tgApi(
        'setMyCommands',
        {
          commands: [
            { command: 'status', description: 'Trạng thái bridge, tab, pin & continuous' },
            { command: 'tabs', description: 'Danh sách hội thoại đã lưu' },
            { command: 'connect', description: 'Kết nối, verify & ghim tab mới (/connect URL)' },
            { command: 'use', description: 'Chọn & ghim tab mục tiêu (/use 1)' },
            { command: 'rename', description: 'Đổi tên tab (/rename [số] Tên mới)' },
            { command: 'pin', description: 'Ghim / bỏ ghim định tuyến tab' },
            { command: 'continuous', description: 'Bật/tắt Continuous mode cho tab' },
            { command: 'stop', description: 'Dừng agent_continuous_wait đang treo' },
            { command: 'clear', description: 'Xoá hàng đợi tin nhắn panel' },
            { command: 'sys', description: 'Pin, RAM, CPU, Keep-Awake & Extension' },
            { command: 'drl', description: 'Trạng thái DRL Watchdog, RAM/Swap & driver' },
            { command: 'lock', description: 'Hạ sáng 0%, khóa & tắt màn hình' },
            { command: 'awake', description: 'Bật/tắt giữ thức (/awake on|off)' },
            { command: 'extreload', description: 'Reload browser extension từ xa' },
            { command: 'restart', description: 'Khởi động lại ChatCMD Bridge' },
            { command: 'reload', description: 'Nạp lại file .env' },
            { command: 'help', description: 'Hướng dẫn lệnh điều khiển' }
          ]
        },
        { signal, timeoutMs: 12000 }
      );
    } catch {}
  }

  async function runPollLoop(abortController) {
    const { signal } = abortController;
    try {
      botInfo = await tgApi('getMe', null, { signal, timeoutMs: 15000 });
      try {
        await tgApi('deleteWebhook', { drop_pending_updates: false }, { signal, timeoutMs: 15000 });
      } catch {}
      await registerBotCommands(signal);
      lastPollError = null;
      logLine({ event: 'telegram.started', username: botInfo?.username || null });
      console.log(`[telegram] connected as @${botInfo?.username || 'bot'} (allowed chat IDs: ${[...config.allowedChatIds].join(', ') || 'none'})`);
    } catch (error) {
      if (signal.aborted) return;
      lastPollError = String(error.message || error);
      console.error('[telegram] startup check failed:', lastPollError);
    }

    if (outboundQueue.length > 0) {
      scheduleOutboundFlush(1500);
    }

    let firstPoll = true;
    let consecutivePollErrors = 0;
    while (!signal.aborted) {
      try {
        const updates = await tgApi(
          'getUpdates',
          {
            offset: lastUpdateId ? lastUpdateId + 1 : undefined,
            timeout: config.pollTimeoutSec,
            allowed_updates: ['message', 'edited_message', 'callback_query']
          },
          {
            signal,
            timeoutMs: (config.pollTimeoutSec + 10) * 1000,
            forceClose: consecutivePollErrors > 0
          }
        );
        if (consecutivePollErrors > 0) {
          logLine({ event: 'telegram.poll_recovered', recoveredAfterErrors: consecutivePollErrors });
          consecutivePollErrors = 0;
        }
        lastPollError = null;
        if (Array.isArray(updates)) {
          for (const upd of updates) {
            if (typeof upd.update_id === 'number' && upd.update_id > lastUpdateId) {
              lastUpdateId = upd.update_id;
            }
            const msgDate = upd?.message?.date || upd?.edited_message?.date || 0;
            if (firstPoll && msgDate > 0 && msgDate < startedAtSec) {
              continue;
            }
            try {
              await processUpdate(upd);
            } catch (err) {
              logLine({ event: 'telegram.update_error', error: String(err.message || err) });
            }
          }
        }
        firstPoll = false;
      } catch (error) {
        if (signal.aborted) break;
        consecutivePollErrors += 1;
        lastPollError = String(error.message || error);
        if (consecutivePollErrors === 1 || consecutivePollErrors % 10 === 0) {
          logLine({ event: 'telegram.poll_error', error: lastPollError, streak: consecutivePollErrors });
        }
        const delayMs = Math.min(20000, 3000 * Math.pow(2, Math.min(consecutivePollErrors - 1, 3)));
        await new Promise(r => setTimeout(r, delayMs));
      }
    }
  }

  function start() {
    if (!config.token) {
      console.log('[telegram] disabled (set TELEGRAM_BOT_TOKEN in .env to enable)');
      return;
    }
    if (running) return;
    running = true;
    pollAbort = new AbortController();
    pollLoopPromise = runPollLoop(pollAbort).finally(() => {
      running = false;
    });
  }

  function stop() {
    if (pollAbort) {
      try {
        pollAbort.abort();
      } catch {}
      pollAbort = null;
    }
    running = false;
  }

  function reloadConfig() {
    const prev = config;
    const next = readEnvConfig();
    const tokenChanged = prev.token !== next.token || prev.apiBase !== next.apiBase;
    config = next;
    if (tokenChanged) {
      stop();
      lastUpdateId = 0;
      botInfo = null;
      if (config.token) start();
    } else if (config.token && !running) {
      start();
    } else if (!config.token && running) {
      stop();
    }
    return status();
  }

  if (envFile) {
    try {
      fs.watchFile(envFile, { interval: 2500 }, () => {
        reloadConfig();
        logLine({ event: 'telegram.env_reloaded', configured: Boolean(config.token) });
      }).unref?.();
    } catch {}
  }

  function onAgentProgress(conv, { message, title }) {
    if (!config.token || !config.forwardProgress || !conv) return;
    const body = String(message || '').trim();
    if (!body) return;
    const formatted = title ? `**${String(title).trim()}**\n${body}` : body;
    recordProgressSent(conv.id, body);
    recordProgressSent(conv.id, formatted);
    sendTextReliable(formatted).catch(err => {
      logLine({ event: 'telegram.forward_error', error: String(err.message || err) });
    });
  }

  function onWaitQuestion(conv, { question }) {
    if (!config.token || !config.forwardProgress || !conv) return;
    const q = String(question || '').trim();
    if (!q || wasRecentlyForwarded(conv.id, q)) return;
    recordProgressSent(conv.id, q);
    sendTextReliable(`❓ ${q}`).catch(err => {
      logLine({ event: 'telegram.forward_error', error: String(err.message || err) });
    });
  }

  function status() {
    const target = resolveTargetConversation();
    return {
      configured: Boolean(config.token),
      hasChatId: config.allowedChatIds.size > 0,
      allowedChatIds: [...config.allowedChatIds],
      running,
      botUsername: botInfo?.username || null,
      lastPollError,
      targetConversationId: target?.id || null,
      targetConversationUrl: target?.url || null,
      targetPinned: isPinned(target),
      targetContinuous: target ? Boolean(target.continuous) : null,
      pendingInjectJobs: getPendingInjectJobs().length,
      outboundQueueSize: outboundQueue.length,
      envFile
    };
  }

  function markTurnAnswered(conversationId, text = '') {
    if (!conversationId) return;
    activeTelegramTurns.delete(conversationId);
    saveActiveTurns();
    if (text) recordProgressSent(conversationId, text);
    for (const j of injectJobs) {
      if (j.conversationId === conversationId && !j.repliedAt) {
        j.repliedAt = Date.now();
      }
    }
  }

  return {
    start,
    stop,
    reloadConfig,
    status,
    sendText,
    sendFile,
    markTurnAnswered,
    onAgentProgress,
    onWaitQuestion,
    getPendingInjectJobs,
    ackInjectJob,
    handleWebReply
  };
}
