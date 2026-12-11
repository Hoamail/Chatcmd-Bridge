// ChatCMD Bridge headless content script.
// Jobs:
//   1. bind this tab when the web model prints "Mã ghép nối: XXXX"
//   2. tell the server which tab is visible, so a fresh MCP session adopts
//      this conversation instead of borrowing another one
//   3. receive Telegram prompt injection commands (cmd.injectPrompt), submit
//      them into ChatGPT/Gemini, acknowledge injection, and forward completed
//      assistant replies back to Telegram (cmd.telegramReply)
// No UI is injected into ChatGPT/Gemini.

(function () {
  'use strict';
  // A reload of the unpacked extension orphans the running script: its
  // chrome.runtime calls throw forever. The background worker re-injects this
  // file into open tabs, so mount again and stop the previous instance instead
  // of bailing out on a global flag.
  const prior = globalThis.__cmdBridgeMount;
  if (prior && typeof prior.stop === 'function') {
    try { prior.stop(); } catch {}
  }
  let stopped = false;
  const cleanup = [];
  globalThis.__cmdBridgeMount = {
    stop() {
      stopped = true;
      for (const fn of cleanup) {
        try { fn(); } catch {}
      }
      cleanup.length = 0;
    }
  };

  const PROVIDER = location.hostname === 'gemini.google.com' ? 'gemini' : 'chatgpt';
  const ASSISTANT_SELECTOR =
    PROVIDER === 'gemini'
      ? 'model-response, [data-message-author="model"], [data-response-author="model"]'
      : '[data-message-author-role="assistant"], [data-turn="assistant"], [data-chatgpt-search-unit-key$=":assistant"]';
  const PAIR_RE = /(?:mã\s*ghép\s*nối|pair(?:ing)?\s*code)\s*[:：]?\s*([0-9A-F]{8})\b/iu;
  const LOOSE_CODE_RE = /\b([0-9A-F]{8})\b/g;

  const tried = new Set();
  const handledJobIds = new Set();
  let busy = false;
  let lastKnownUrl = null;
  let lastForwardedReply = '';
  let activeTelegramTurn = null;
  let replySettleTimer = null;
  let pendingReplyText = '';
  let pendingReplySince = 0;
  let replyForwardInFlight = false;

  function conversationUrl() {
    if (PROVIDER === 'chatgpt') {
      const match = location.pathname.match(/^\/c\/([0-9a-f-]{36})/i);
      return match ? `https://chatgpt.com/c/${match[1]}` : null;
    }
    const match = location.pathname.match(/^\/(?:app|gem|g)\/([A-Za-z0-9_-]{6,})/);
    return match ? `https://gemini.google.com${match[0].replace(/\/$/, '')}` : null;
  }

  function normalizeUrl(url) {
    return typeof url === 'string' ? url.trim().replace(/\/$/, '') : '';
  }

  function visible(node) {
    if (!node?.isConnected) return false;
    const rect = node.getBoundingClientRect();
    return Boolean(rect.width && rect.height);
  }

  function getAssistantNodes() {
    const all = [...document.querySelectorAll(ASSISTANT_SELECTOR)].filter(
      node => node?.isConnected && !node.closest('[hidden], [aria-hidden="true"]')
    );
    const vis = all.filter(node => visible(node));
    return vis.length ? vis : all;
  }

  function assistantText() {
    return getAssistantNodes()
      .slice(-12)
      .map(node => node.innerText || '')
      .join('\n');
  }

  function extractReplyFromNode(node) {
    if (!node) return '';
    const inner =
      PROVIDER === 'gemini'
        ? node.querySelector('message-content .markdown, message-content, .model-response-text, .markdown')
        : node.querySelector('.markdown, [data-message-content]');
    return ((inner || node).innerText || '').trim();
  }

  function extractLatestAssistantReply() {
    const nodes = getAssistantNodes();
    if (!nodes.length) return '';
    return extractReplyFromNode(nodes[nodes.length - 1]);
  }

  function isGenerating() {
    if (PROVIDER === 'gemini') {
      return Boolean(
        document.querySelector(
          'button[aria-label*="Stop" i], button[aria-label*="Dừng" i], .send-button.stop, [data-test-id="stop-button"], model-response [aria-busy="true"]'
        )
      );
    }
    return Boolean(
      document.querySelector(
        'button[data-testid="stop-button"], button[aria-label*="Stop" i], button[aria-label*="Dừng" i], .result-streaming'
      )
    );
  }

  async function rpc(type, payload = {}) {
    const response = await chrome.runtime.sendMessage({ type, ...payload });
    if (!response?.ok) {
      const error = new Error(response?.error || 'extension bridge is not responding');
      error.status = response?.status;
      throw error;
    }
    return response.value;
  }

  async function tryBind(code) {
    const url = conversationUrl();
    if (!url) return;
    const key = `${url}:${code}`;
    if (tried.has(key)) return;
    tried.add(key);
    try {
      await rpc('cmd.bind', { conversationUrl: url, code });
    } catch {
      tried.delete(key);
      // A stale/already-used code is normal; retry on the next mutation.
    }
  }

  function extractTabTitle() {
    let t = String(document.title || '').trim();
    t = t.replace(/\s*[-|–—]\s*(Google\s+)?Gemini$/i, '').replace(/\s*[-|–—]\s*ChatGPT$/i, '').trim();
    if (!t || /^(Google\s+Gemini|Gemini|ChatGPT|New\s+chat)$/i.test(t)) {
      const sel = PROVIDER === 'gemini'
        ? '.conversation-title, [data-test-id="conversation-title"], h1'
        : 'nav a[aria-current="page"], h1';
      const el = document.querySelector(sel);
      const txt = el ? String(el.textContent || '').trim() : '';
      if (txt && txt.length >= 2 && !/^(Google\s+Gemini|Gemini|ChatGPT|New\s+chat)$/i.test(txt)) {
        t = txt;
      } else {
        t = '';
      }
    }
    return t.slice(0, 120);
  }

  async function announceActive() {
    try {
      await rpc('cmd.active', { conversationUrl: conversationUrl(), provider: PROVIDER, title: extractTabTitle() });
    } catch {
      // Bridge offline; it will pick up the next announcement.
    }
  }

  function scanForCode() {
    const text = assistantText();
    const match = text.match(PAIR_RE);
    if (match) {
      tryBind(match[1].toUpperCase());
      return;
    }
    const candidates = new Set();
    for (const hit of text.matchAll(LOOSE_CODE_RE)) candidates.add(hit[1].toUpperCase());
    if (!candidates.size) return;
    rpc('cmd.pending')
      .then(({ codes }) => {
        for (const entry of codes || []) {
          if (candidates.has(entry.code)) tryBind(entry.code);
        }
      })
      .catch(() => {});
  }

  // ---------------------------------------------------------------- Telegram prompt injection

  // Unthrottled macrotask yield that is NOT clamped to 1s/60s when Windows is locked (Win+L).
  function fastYield() {
    return new Promise(resolve => {
      if (typeof MessageChannel !== 'undefined') {
        const ch = new MessageChannel();
        ch.port1.onmessage = () => resolve();
        ch.port2.postMessage(null);
      } else {
        Promise.resolve().then(resolve);
      }
    });
  }

  function isUsableControl(el) {
    if (!el?.isConnected) return false;
    if (el.disabled || el.getAttribute('aria-disabled') === 'true') return false;
    if (el.closest('[hidden], [aria-hidden="true"]')) return false;
    return true;
  }

  function findPromptInput() {
    const selectors =
      PROVIDER === 'gemini'
        ? [
            'rich-textarea .ql-editor[contenteditable="true"]',
            'div.ql-editor[contenteditable="true"]',
            'div[contenteditable="true"][role="textbox"]',
            'textarea[aria-label*="prompt" i]',
            'textarea'
          ]
        : [
            '#prompt-textarea',
            'div[contenteditable="true"][id="prompt-textarea"]',
            'textarea[name="prompt-textarea"]',
            'div[contenteditable="true"][role="textbox"]',
            'textarea'
          ];

    // Pass 1: prefer visibly laid-out elements
    for (const sel of selectors) {
      for (const el of document.querySelectorAll(sel)) {
        if (visible(el) && isUsableControl(el)) return el;
      }
    }
    // Pass 2: fallback when browser window is minimized or occluded under Win+L
    for (const sel of selectors) {
      for (const el of document.querySelectorAll(sel)) {
        if (isUsableControl(el)) return el;
      }
    }
    return null;
  }

  function findSendButton() {
    const selectors =
      PROVIDER === 'gemini'
        ? [
            'button.send-button:not(.stop):not([disabled]):not([aria-disabled="true"])',
            '.send-button-container button:not(.stop):not([disabled]):not([aria-disabled="true"])',
            'button[aria-label*="Send" i]:not([disabled]):not([aria-disabled="true"])',
            'button[aria-label*="Gửi" i]:not([disabled]):not([aria-disabled="true"])'
          ]
        : [
            'button[data-testid="send-button"]:not([disabled]):not([aria-disabled="true"])',
            'button[aria-label*="Send" i]:not([disabled]):not([aria-disabled="true"])',
            'button[aria-label*="Gửi" i]:not([disabled]):not([aria-disabled="true"])'
          ];

    for (const sel of selectors) {
      for (const btn of document.querySelectorAll(sel)) {
        if (visible(btn) && isUsableControl(btn)) return btn;
      }
    }
    for (const sel of selectors) {
      for (const btn of document.querySelectorAll(sel)) {
        if (isUsableControl(btn)) return btn;
      }
    }
    return null;
  }

  function setEditorText(el, rawText) {
    const text = String(rawText ?? '');
    try { el.focus(); } catch {}

    if (el.tagName === 'TEXTAREA' || el.tagName === 'INPUT') {
      const proto = Object.getPrototypeOf(el);
      const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
      if (setter) setter.call(el, text);
      else el.value = text;
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return;
    }

    // ContentEditable (ProseMirror on ChatGPT / Quill on Gemini).
    // When Windows is locked (Win+L), document.hasFocus() is false and execCommand silently no-ops,
    // so only attempt execCommand when focused, and always guarantee DOM + InputEvent sync.
    if (document.hasFocus()) {
      try {
        const selection = window.getSelection();
        const range = document.createRange();
        range.selectNodeContents(el);
        selection?.removeAllRanges();
        selection?.addRange(range);
        document.execCommand('insertText', false, text);
      } catch {}
    }

    if ((el.textContent || '').trim() !== text.trim()) {
      el.classList.remove('ql-blank');
      el.textContent = '';
      const lines = text.split(/\r?\n/);
      for (const line of lines) {
        const p = document.createElement('p');
        if (line) p.textContent = line;
        else p.appendChild(document.createElement('br'));
        el.appendChild(p);
      }
      try {
        el.dispatchEvent(
          new InputEvent('beforeinput', {
            bubbles: true,
            cancelable: true,
            inputType: 'insertText',
            data: text
          })
        );
      } catch {}
      el.dispatchEvent(
        new InputEvent('input', {
          bubbles: true,
          cancelable: true,
          inputType: 'insertText',
          data: text
        })
      );
      el.dispatchEvent(new Event('change', { bubbles: true }));
    }
  }

  function submitEditor(el) {
    const btn = findSendButton();
    if (btn) {
      btn.click();
      return true;
    }
    const eventInit = {
      key: 'Enter',
      code: 'Enter',
      keyCode: 13,
      which: 13,
      bubbles: true,
      cancelable: true
    };
    el.dispatchEvent(new KeyboardEvent('keydown', eventInit));
    el.dispatchEvent(new KeyboardEvent('keypress', eventInit));
    el.dispatchEvent(new KeyboardEvent('keyup', eventInit));
    return false;
  }

  async function injectPromptIntoPage(job) {
    if (stopped || !job?.id || typeof job.content !== 'string') return false;
    const currentUrl = conversationUrl();
    if (!currentUrl || normalizeUrl(currentUrl) !== normalizeUrl(job.conversationUrl)) {
      return false;
    }
    if (handledJobIds.has(job.id)) return true;

    const editor = findPromptInput();
    if (!editor) return false;

    handledJobIds.add(job.id);
    if (handledJobIds.size > 100) {
      const oldest = handledJobIds.values().next().value;
      handledJobIds.delete(oldest);
    }

    const baselineNodes = getAssistantNodes();
    const baselineReply = baselineNodes.length ? extractReplyFromNode(baselineNodes[baselineNodes.length - 1]) : '';
    lastKnownUrl = currentUrl;
    lastForwardedReply = baselineReply;
    activeTelegramTurn = {
      jobId: job.id,
      conversationId: job.conversationId || null,
      startedAt: Date.now(),
      baselineCount: baselineNodes.length,
      baselineText: baselineReply
    };

    let textToInject = job.content;
    if (
      PROVIDER === 'gemini' &&
      textToInject.trim() &&
      !textToInject.trim().startsWith('/') &&
      !/@chatcmd\s+bridge/i.test(textToInject)
    ) {
      textToInject = `@Chatcmd Bridge\n${textToInject}`;
    }
    setEditorText(editor, textToInject);

    // Yield via unthrottled MessageChannel so Angular/React enables the Send button even under Win+L.
    let clicked = false;
    for (let i = 0; i < 16; i++) {
      await fastYield();
      const btn = findSendButton();
      if (btn) {
        btn.click();
        clicked = true;
        break;
      }
    }
    if (!clicked) {
      submitEditor(editor);
    }

    try {
      await rpc('cmd.injectAck', { jobId: job.id });
    } catch {
      // Background/server may already have acked or restarted; non-fatal.
    }
    return true;
  }

  // ---------------------------------------------------------------- Assistant reply forwarding

  function syncUrlBaseline() {
    const currentUrl = conversationUrl();
    if (currentUrl !== lastKnownUrl) {
      lastKnownUrl = currentUrl;
      activeTelegramTurn = null;
      if (replySettleTimer) {
        clearTimeout(replySettleTimer);
        replySettleTimer = null;
      }
      lastForwardedReply = extractLatestAssistantReply();
    }
  }

  function forwardSettledReply(url, settledText) {
    if (stopped || replyForwardInFlight) return;
    replyForwardInFlight = true;
    const turn = activeTelegramTurn;
    rpc('cmd.telegramReply', {
      conversationUrl: url,
      conversationId: turn?.conversationId || null,
      jobId: turn?.jobId || null,
      content: settledText
    })
      .then(res => {
        if (res && res.ok !== false) {
          lastForwardedReply = settledText;
          pendingReplyText = '';
          pendingReplySince = 0;
          if (activeTelegramTurn === turn) activeTelegramTurn = null;
        }
      })
      .catch(() => {
        // Server offline or transient Telegram timeout; keep pending so next nudge retries.
      })
      .finally(() => {
        replyForwardInFlight = false;
      });
  }

  function checkForCompletedReply() {
    if (stopped || replyForwardInFlight) return;
    syncUrlBaseline();
    const url = conversationUrl();
    if (!url) return;

    if (isGenerating()) {
      pendingReplyText = '';
      pendingReplySince = 0;
      if (replySettleTimer) {
        clearTimeout(replySettleTimer);
        replySettleTimer = null;
      }
      return;
    }

    const nodes = getAssistantNodes();
    if (!nodes.length) return;
    const latestText = extractReplyFromNode(nodes[nodes.length - 1]);
    if (!latestText || latestText === lastForwardedReply) {
      pendingReplyText = '';
      pendingReplySince = 0;
      return;
    }

    if (activeTelegramTurn) {
      const countIncreased = nodes.length > activeTelegramTurn.baselineCount;
      const textChanged = latestText !== activeTelegramTurn.baselineText;
      if (!countIncreased && !textChanged) return;
    }

    const now = Date.now();
    if (latestText !== pendingReplyText) {
      pendingReplyText = latestText;
      pendingReplySince = now;
      if (replySettleTimer) {
        clearTimeout(replySettleTimer);
        replySettleTimer = null;
      }
      replySettleTimer = setTimeout(() => {
        replySettleTimer = null;
        checkForCompletedReply();
      }, 1400);
      return;
    }

    // Timestamp-based settle: works immediately on background.js cmd.checkReply nudges
    // even when Chromium throttles setTimeout to 60s on hidden tabs / blanked monitor!
    if (now - pendingReplySince >= 1200) {
      if (replySettleTimer) {
        clearTimeout(replySettleTimer);
        replySettleTimer = null;
      }
      forwardSettledReply(url, latestText);
    } else if (!replySettleTimer) {
      const rem = Math.max(150, 1200 - (now - pendingReplySince));
      replySettleTimer = setTimeout(() => {
        replySettleTimer = null;
        checkForCompletedReply();
      }, rem);
    }
  }

  // ---------------------------------------------------------------- Local file attachment + Audit submit
  const pendingFileUploads = new Map();

  function base64ToUint8(b64) {
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }

  function attachFileToGemini(file) {
    const dt = new DataTransfer();
    dt.items.add(file);

    // Try hidden/visible file input first if present
    const fileInput = document.querySelector('input[type="file"]');
    if (fileInput) {
      try {
        fileInput.files = dt.files;
        fileInput.dispatchEvent(new Event('input', { bubbles: true }));
        fileInput.dispatchEvent(new Event('change', { bubbles: true }));
        return true;
      } catch {}
    }

    // Fallback: dispatch synthetic drop event on Gemini dropzone / editor
    const dropTargets = [
      document.querySelector('[xap-file-dropzone], .file-dropzone, rich-textarea'),
      findPromptInput(),
      document.querySelector('main'),
      document.body
    ].filter(Boolean);

    for (const target of dropTargets) {
      try {
        const dragOver = new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: dt });
        target.dispatchEvent(dragOver);
        const dropEv = new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt });
        target.dispatchEvent(dropEv);
        return true;
      } catch {}
    }
    return false;
  }

  async function submitAuditPrompt(content) {
    const editor = findPromptInput();
    if (!editor) return false;
    setEditorText(editor, content);

    // Wait up to 90s for large MP4 upload to finish and Send button to become clickable
    const deadline = Date.now() + 90000;
    while (Date.now() < deadline) {
      const uploading = document.querySelector(
        '[aria-label*="Uploading" i], [aria-label*="Đang tải" i], mat-progress-spinner, .upload-progress'
      );
      const btn = findSendButton();
      if (!uploading && btn) {
        await new Promise(r => setTimeout(r, 800));
        const btn2 = findSendButton();
        if (btn2) {
          btn2.click();
          return true;
        }
      }
      await new Promise(r => setTimeout(r, 600));
    }
    return submitEditor(editor);
  }

  function handleRuntimeMessage(message, _sender, sendResponse) {
    if (stopped) return false;
    if (message?.type === 'cmd.injectPrompt') {
      injectPromptIntoPage(message.job)
        .then(ok => sendResponse({ ok }))
        .catch(err => sendResponse({ ok: false, error: String(err?.message || err) }));
      return true;
    }
    if (message?.type === 'cmd.attachFileChunk') {
      const { uploadId, chunkIndex, b64 } = message;
      if (!pendingFileUploads.has(uploadId)) pendingFileUploads.set(uploadId, []);
      pendingFileUploads.get(uploadId)[chunkIndex] = base64ToUint8(b64);
      sendResponse({ ok: true });
      return true;
    }
    if (message?.type === 'cmd.attachFileCommit') {
      const { uploadId, fileName, mime } = message;
      const parts = pendingFileUploads.get(uploadId) || [];
      pendingFileUploads.delete(uploadId);
      const file = new File(parts, fileName, { type: mime || 'application/octet-stream' });
      const ok = attachFileToGemini(file);
      sendResponse({ ok, size: file.size });
      return true;
    }
    if (message?.type === 'cmd.submitAuditPrompt') {
      submitAuditPrompt(message.content)
        .then(ok => sendResponse({ ok }))
        .catch(err => sendResponse({ ok: false, error: String(err?.message || err) }));
      return true;
    }
    if (message?.type === 'cmd.checkReply') {
      checkForCompletedReply();
      sendResponse({ ok: true, idle: !activeTelegramTurn && !isGenerating() });
      return true;
    }
    return false;
  }

  function boot() {
    if (stopped) return;
    lastKnownUrl = conversationUrl();
    lastForwardedReply = extractLatestAssistantReply();

    chrome.runtime.onMessage.addListener(handleRuntimeMessage);
    cleanup.push(() => {
      try { chrome.runtime.onMessage.removeListener(handleRuntimeMessage); } catch {}
    });

    let lastAnnouncedUrl = null;
    const maybeAnnounce = (force = false) => {
      const current = conversationUrl();
      if (force || document.visibilityState === 'visible' || (current && current !== lastAnnouncedUrl)) {
        if (current) lastAnnouncedUrl = current;
        announceActive();
      }
    };

    maybeAnnounce(true);
    const onVisibility = () => {
      if (document.visibilityState === 'visible') maybeAnnounce(true);
    };
    const onFocus = () => maybeAnnounce(true);
    const onPopState = () => maybeAnnounce(true);
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('focus', onFocus);
    window.addEventListener('pageshow', onFocus);
    window.addEventListener('popstate', onPopState);
    cleanup.push(() => document.removeEventListener('visibilitychange', onVisibility));
    cleanup.push(() => window.removeEventListener('focus', onFocus));
    cleanup.push(() => window.removeEventListener('pageshow', onFocus));
    cleanup.push(() => window.removeEventListener('popstate', onPopState));

    const announceTimer = setInterval(() => {
      const current = conversationUrl();
      if (document.visibilityState === 'visible' || (current && current !== lastAnnouncedUrl)) {
        maybeAnnounce(false);
      }
    }, 2500);
    cleanup.push(() => clearInterval(announceTimer));

    const observer = new MutationObserver(() => {
      if (busy) return;
      busy = true;
      queueMicrotask(() => {
        busy = false;
        scanForCode();
        checkForCompletedReply();
      });
    });
    observer.observe(document.documentElement, { childList: true, subtree: true, characterData: true });

    const scanTimer = setInterval(() => {
      scanForCode();
      checkForCompletedReply();
    }, 2000);
    cleanup.push(() => clearInterval(scanTimer));
    cleanup.push(() => {
      if (replySettleTimer) {
        clearTimeout(replySettleTimer);
        replySettleTimer = null;
      }
    });
    cleanup.push(() => observer.disconnect());
    scanForCode();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot, { once: true });
  } else {
    boot();
  }
})();
