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

  function texToReadable(tex) {
    let s = String(tex || '').trim();
    if (!s) return '';
    for (let i = 0; i < 3; i++) {
      s = s.replace(/\\(?:text|textrm|textbf|textit|mathrm|mathbf|mathit|operatorname|displaystyle)\s*\{([^{}]*)\}/g, '$1');
      s = s.replace(/\\frac\s*\{([^{}]+)\}\s*\{([^{}]+)\}/g, '($1)/($2)');
      s = s.replace(/\\sqrt\s*\{([^{}]+)\}/g, '√($1)');
    }
    const map = [
      [/\\(?:ge|geq)\b/g, '≥'], [/\\(?:le|leq)\b/g, '≤'], [/\\(?:ne|neq)\b/g, '≠'],
      [/\\approx\b/g, '≈'], [/\\equiv\b/g, '≡'], [/\\pm\b/g, '±'], [/\\mp\b/g, '∓'],
      [/\\times\b/g, '×'], [/\\cdot\b/g, '·'], [/\\div\b/g, '÷'], [/\\infty\b/g, '∞'],
      [/\\(?:to|rightarrow)\b/g, '→'], [/\\leftarrow\b/g, '←'],
      [/\\Rightarrow\b/g, '⇒'], [/\\Leftrightarrow\b/g, '⇔'],
      [/\\sum\b/g, '∑'], [/\\prod\b/g, '∏'], [/\\int\b/g, '∫'], [/\\partial\b/g, '∂'],
      [/\\Delta\b/g, 'Δ'], [/\\delta\b/g, 'δ'], [/\\alpha\b/g, 'α'], [/\\beta\b/g, 'β'],
      [/\\gamma\b/g, 'γ'], [/\\theta\b/g, 'θ'], [/\\lambda\b/g, 'λ'], [/\\mu\b/g, 'μ'],
      [/\\pi\b/g, 'π'], [/\\sigma\b/g, 'σ'], [/\\omega\b/g, 'ω'], [/\\Omega\b/g, 'Ω'],
      [/\\in\b/g, '∈'], [/\\notin\b/g, '∉'], [/\\subset\b/g, '⊂'], [/\\forall\b/g, '∀'], [/\\exists\b/g, '∃'],
      [/\\(?:left|right|big|Big|bigg|Bigg)\b/g, ''],
      [/\\(min|max|lim|log|ln|sin|cos|tan|cot|exp|inf|sup|det|dim|arg|deg|gcd|Pr)\b/g, '$1'],
      [/\\[,;:!\s]/g, ' '],
      [/\{([^{}]+)\}/g, '$1'],
      [/\s+/g, ' ']
    ];
    for (const [re, rep] of map) s = s.replace(re, rep);
    return s.trim();
  }

  function domToCleanText(root) {
    const BLOCK_TAGS = new Set([
      'P', 'DIV', 'SECTION', 'ARTICLE', 'HEADER', 'FOOTER', 'BLOCKQUOTE',
      'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'UL', 'OL', 'LI', 'TR', 'HR', 'PRE', 'TABLE'
    ]);
    const out = [];
    function walk(el) {
      if (!el) return;
      if (el.nodeType === 3) {
        out.push(el.nodeValue || '');
        return;
      }
      if (el.nodeType !== 1) return;
      const tag = el.tagName;
      if (tag === 'STYLE' || tag === 'SCRIPT' || tag === 'NOSCRIPT' || tag === 'SVG') return;
      if (el.getAttribute('aria-hidden') === 'true' && !el.classList.contains('katex-html')) return;
      if (el.classList.contains('katex-mathml') || el.classList.contains('cdk-visually-hidden')) return;
      if (tag === 'BUTTON' && el.closest('code-block, .code-block, pre')) return;

      // Clean inline/display KaTeX without touching live DOM or triggering reflow/MutationObserver
      if (el.classList.contains('katex-display') || el.classList.contains('katex')) {
        const isDisp = el.classList.contains('katex-display');
        const ann = el.querySelector('annotation[encoding="application/x-tex"], annotation');
        const rawTex = ann?.textContent || el.querySelector('.katex-html')?.textContent || el.textContent || '';
        const clean = texToReadable(rawTex);
        if (isDisp) out.push('\n' + clean + '\n');
        else out.push(clean);
        return;
      }
      if (tag === 'BR') {
        out.push('\n');
        return;
      }
      if (tag === 'PRE') {
        out.push('\n```\n' + (el.textContent || '').replace(/^\n+|\n+$/g, '') + '\n```\n');
        return;
      }
      const isBlock = BLOCK_TAGS.has(tag);
      if (isBlock && out.length && !out[out.length - 1].endsWith('\n')) {
        out.push('\n');
      }
      if (tag === 'LI') out.push('• ');
      for (const child of el.childNodes) walk(child);
      if (isBlock && out.length && !out[out.length - 1].endsWith('\n')) {
        out.push('\n');
      }
    }
    walk(root);
    return out
      .join('')
      .replace(/[ \t]+\n/g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  }

  function extractReplyFromNode(node) {
    if (!node) return '';
    const inner =
      PROVIDER === 'gemini'
        ? node.querySelector('message-content .markdown, message-content, .model-response-text, .markdown')
        : node.querySelector('.markdown, [data-message-content]');
    const target = inner || node;
    if (!target.querySelector('.katex, .katex-display, math')) {
      return (target.innerText || '').trim();
    }
    try {
      return domToCleanText(target) || (target.innerText || '').trim();
    } catch {
      return (target.innerText || '').trim();
    }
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
    const isPulseActive = Boolean(activeTelegramTurn && String(activeTelegramTurn.jobId || '').startsWith('pulse-'));
    const url = conversationUrl() || (isPulseActive ? normalizeUrl(location.href) : null);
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

  let isPulseWorkerTab = (() => {
    try { return window.sessionStorage.getItem('__pulse_worker_tab') === '1'; } catch { return false; }
  })();
  let pulseLastState = { mode: null, model: null, effort: null };

  async function announceActive() {
    if (isPulseWorkerTab) return;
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

    const norm = s => String(s || '').replace(/\s+/g, ' ').trim();
    const currentText = (el.innerText || el.textContent || '');
    if (norm(currentText) !== norm(text)) {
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
    if (!(el.innerText || el.textContent || '').trim()) return false;
    const eventInit = {
      key: 'Enter',
      code: 'Enter',
      keyCode: 13,
      which: 13,
      bubbles: true,
      cancelable: true
    };
    // Dispatch only keydown (sending keypress+keyup alongside keydown causes double-submit in Gemini Quill).
    el.dispatchEvent(new KeyboardEvent('keydown', eventInit));
    return true;
  }

  async function injectPromptIntoPage(job) {
    if (stopped || !job?.id || typeof job.content !== 'string') return false;
    const jid = String(job.id || '');
    const isPulseJob = jid.startsWith('pulse-');
    const isSwarmJob = jid.startsWith('swarm-');
    const isManagedJob = isPulseJob || isSwarmJob;
    const currentUrl = conversationUrl() || (isManagedJob ? normalizeUrl(location.href) : null);
    if (!isManagedJob && (!currentUrl || normalizeUrl(currentUrl) !== normalizeUrl(job.conversationUrl))) {
      return false;
    }
    if (handledJobIds.has(job.id)) return true;
    const nowTs = Date.now();
    if (
      globalThis.__cmdLastInject &&
      globalThis.__cmdLastInject.text === job.content &&
      nowTs - globalThis.__cmdLastInject.at < 3000
    ) {
      handledJobIds.add(job.id);
      return true;
    }

    const editor = findPromptInput();
    if (!editor) return false;

    handledJobIds.add(job.id);
    globalThis.__cmdLastInject = { text: job.content, at: Date.now() };
    if (handledJobIds.size > 100) {
      const oldest = handledJobIds.values().next().value;
      handledJobIds.delete(oldest);
    }

    const baselineNodes = getAssistantNodes();
    const baselineReply = baselineNodes.length ? extractReplyFromNode(baselineNodes[baselineNodes.length - 1]) : '';
    const canonicalConvUrl = conversationUrl();
    lastKnownUrl = canonicalConvUrl;
    lastForwardedReply = baselineReply;
    activeTelegramTurn = {
      jobId: job.id,
      conversationId: job.conversationId || null,
      startedAt: Date.now(),
      originWasRoot: !canonicalConvUrl,
      baselineCount: baselineNodes.length,
      baselineText: baselineReply
    };

    let textToInject = job.content;
    if (
      isSwarmJob &&
      PROVIDER === 'gemini' &&
      textToInject.trim() &&
      !/@chatcmd\b/i.test(textToInject)
    ) {
      textToInject = `@Chatcmd\n${textToInject}`;
    } else if (
      !isManagedJob &&
      PROVIDER === 'gemini' &&
      textToInject.trim() &&
      !textToInject.trim().startsWith('/') &&
      !/@chatcmd\s+bridge/i.test(textToInject)
    ) {
      textToInject = `@Chatcmd Bridge\n${textToInject}`;
    }
    setEditorText(editor, textToInject);

    // Yield via unthrottled MessageChannel + short waits so Angular/React enables the Send button cleanly.
    let clicked = false;
    for (let i = 0; i < 24; i++) {
      await fastYield();
      if (i >= 8) {
        await new Promise(r => setTimeout(r, 30));
      }
      if (!(editor.innerText || editor.textContent || '').trim()) {
        clicked = true;
        break;
      }
      const btn = findSendButton();
      if (btn) {
        btn.click();
        clicked = true;
        break;
      }
    }
    if (!clicked && (editor.innerText || editor.textContent || '').trim()) {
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
      const turnJid = String(activeTelegramTurn?.jobId || '');
      const isManagedNewChatTransition = Boolean(
        activeTelegramTurn &&
        (turnJid.startsWith('pulse-') || turnJid.startsWith('swarm-')) &&
        activeTelegramTurn.originWasRoot
      );
      lastKnownUrl = currentUrl;
      if (isManagedNewChatTransition) {
        if (currentUrl) activeTelegramTurn.originWasRoot = false;
        return;
      }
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
      const activeJid = String(activeTelegramTurn?.jobId || '');
      if (activeTelegramTurn && (activeJid.startsWith('pulse-') || activeJid.startsWith('swarm-'))) {
        const gNodes = getAssistantNodes();
        if (gNodes.length) {
          const curTxt = extractReplyFromNode(gNodes[gNodes.length - 1]);
          const nowT = Date.now();
          if (curTxt && curTxt !== activeTelegramTurn.baselineText) {
            if (curTxt !== activeTelegramTurn.lastPartial) {
              activeTelegramTurn.lastPartial = curTxt;
              activeTelegramTurn.lastPartialAt = nowT;
              if (activeJid.startsWith('pulse-')) {
                rpc('cmd.pulsePartial', { jobId: activeTelegramTurn.jobId, conversationUrl: url, content: curTxt }).catch(() => {});
              }
            } else if (nowT - (activeTelegramTurn.lastPartialAt || 0) >= 18000) {
              // Text stabilized for 18s even if a stop/busy attribute lingered on the UI
              forwardSettledReply(url, curTxt);
              return;
            }
          }
        }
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
    const settleMs = (activeTelegramTurn && String(activeTelegramTurn.jobId || '').startsWith('pulse-')) ? 900 : 1200;
    if (now - pendingReplySince >= settleMs) {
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

  async function pulseClickNewChat() {
    const btn = document.querySelector(
      '[data-test-id="new-chat-button"], a[href="/app"], button[aria-label*="New chat" i], button[aria-label*="Cuộc trò chuyện mới" i]'
    );
    if (btn) {
      btn.click();
      for (let i = 0; i < 12; i++) {
        await new Promise(r => setTimeout(r, 120));
        if (getAssistantNodes().length === 0) break;
      }
      return true;
    }
    return false;
  }

  async function pulseStopGeneration() {
    let stoppedGen = false;
    const stopBtn = document.querySelector(
      'button[aria-label*="Stop" i], button[aria-label*="Dừng" i], .send-button.stop, [data-test-id="stop-button"]'
    );
    if (stopBtn && visible(stopBtn)) {
      stopBtn.click();
      stoppedGen = true;
    }
    activeTelegramTurn = null;
    return stoppedGen;
  }

  async function pulseSelectModel(targetMode, targetModel, targetEffort, isNewChat) {
    if (isNewChat) {
      pulseLastState = { mode: null, model: null, effort: null };
    }
    const wantMode = String(targetMode || 'chat').toLowerCase() === 'task' ? 'task' : 'chat';
    const wantModel = String(targetModel || '').toLowerCase();
    const wantEffort = String(targetEffort || '').toLowerCase();

    // 0. Select Chat vs Task mode pill if visible and changed
    if (pulseLastState.mode !== wantMode) {
      const modeRe = wantMode === 'task' ? /^task$/i : /^chat$/i;
      const modeBtn = Array.from(document.querySelectorAll('button, [role="tab"], [role="radio"]'))
        .find(el => visible(el) && modeRe.test((el.innerText || '').trim()));
      if (modeBtn) {
        const alreadyActive =
          modeBtn.getAttribute('aria-pressed') === 'true' ||
          modeBtn.getAttribute('aria-selected') === 'true' ||
          modeBtn.getAttribute('aria-checked') === 'true' ||
          /\b(selected|active|checked)\b/i.test(modeBtn.className || '');
        if (!alreadyActive) {
          modeBtn.click();
          await new Promise(r => setTimeout(r, 180));
        }
        pulseLastState.mode = wantMode;
      }
    }

    const modelMatcher = {
      auto: /\bauto\b/i,
      helium: /\bhelium\b/i,
      neon: /\bneon\b/i,
      carbon: /\bcarbon\b/i
    }[wantModel];

    const effortMatcher = {
      low: /\blow\b/i,
      medium: /\bmedium\b/i,
      high: /\bhigh\b/i
    }[wantEffort];

    const findTrigger = () => {
      const explicit = document.querySelector(
        '[data-test-id="bard-mode-menu-button"], bard-mode-switcher button, button.input-area-switch'
      );
      if (explicit && visible(explicit)) return explicit;
      return Array.from(document.querySelectorAll('button')).find(b => {
        if (!visible(b)) return false;
        const t = (b.innerText || '').trim();
        return /^(Auto|Helium|Neon|Carbon|Fast|Thinking|Pro)$/i.test(t);
      }) || null;
    };

    const trigger = findTrigger();
    if (!trigger) return false;

    const getMenuItems = () => Array.from(document.querySelectorAll(
      '[role="menuitem"], [role="menuitemradio"], [role="option"], .mat-mdc-menu-item, button'
    )).filter(el => visible(el) && el !== trigger);

    // 1. Select Model only if trigger label doesn't already match
    let modelChanged = false;
    if (modelMatcher) {
      const curLabel = (trigger.innerText || '').trim();
      if (!modelMatcher.test(curLabel)) {
        trigger.click();
        await new Promise(r => setTimeout(r, 220));
        const hit = getMenuItems().find(el =>
          modelMatcher.test((el.innerText || '').trim()) &&
          !el.disabled && el.getAttribute('aria-disabled') !== 'true'
        );
        if (hit) {
          hit.click();
          modelChanged = true;
          pulseLastState.model = wantModel;
          await new Promise(r => setTimeout(r, 200));
        } else {
          document.body.click();
          await new Promise(r => setTimeout(r, 100));
        }
      } else {
        pulseLastState.model = wantModel;
      }
    }

    // 2. Select Thinking level ONLY when non-Auto and (effort changed OR model changed)
    if (effortMatcher && wantModel !== 'auto' && (modelChanged || pulseLastState.effort !== wantEffort)) {
      const trig2 = findTrigger();
      if (trig2) {
        trig2.click();
        await new Promise(r => setTimeout(r, 220));
        const thinkItem = getMenuItems().find(el => /thinking\s*level/i.test((el.innerText || '').trim()));
        if (thinkItem) {
          thinkItem.dispatchEvent(new MouseEvent('mouseenter', { bubbles: true }));
          thinkItem.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
          thinkItem.click();
          await new Promise(r => setTimeout(r, 220));
          const effHit = getMenuItems().find(el => effortMatcher.test((el.innerText || '').trim().split('\n')[0]));
          if (effHit) {
            effHit.click();
            pulseLastState.effort = wantEffort;
            await new Promise(r => setTimeout(r, 140));
          } else {
            document.body.click();
          }
        } else {
          document.body.click();
        }
      }
    }
    return true;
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
    if (message?.type === 'cmd.markPulseWorker') {
      isPulseWorkerTab = Boolean(message.isWorker);
      try {
        if (isPulseWorkerTab) window.sessionStorage.setItem('__pulse_worker_tab', '1');
        else window.sessionStorage.removeItem('__pulse_worker_tab');
      } catch {}
      sendResponse({ ok: true, isWorker: isPulseWorkerTab });
      return true;
    }
    if (message?.type === 'cmd.pulseReady') {
      sendResponse({
        ok: true,
        hasEditor: Boolean(findPromptInput()),
        isWorker: isPulseWorkerTab,
        busy: Boolean(activeTelegramTurn || isGenerating()),
        url: location.href
      });
      return true;
    }
    if (message?.type === 'cmd.pulseStop') {
      pulseStopGeneration().then(stoppedGen => sendResponse({ ok: true, stopped: stoppedGen })).catch(() => sendResponse({ ok: false }));
      return true;
    }
    if (message?.type === 'cmd.pulseNewChat') {
      pulseLastState = { mode: null, model: null, effort: null };
      pulseClickNewChat().then(ok => sendResponse({ ok })).catch(() => sendResponse({ ok: false }));
      return true;
    }
    if (message?.type === 'cmd.pulseSetModel') {
      pulseSelectModel(message.mode, message.model, message.effort, Boolean(message.isNewChat))
        .then(ok => sendResponse({ ok }))
        .catch(() => sendResponse({ ok: false }));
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
