// Zero-dependency MCP research tools for Gemini Web / ChatGPT Web.
// Node >= 20 built-ins only (+ parseDotEnv from ./telegram.mjs).

import { execFile, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { parseDotEnv } from './telegram.mjs';

const execFileAsync = promisify(execFile);

const DEFAULT_STUDIO_REPO_DIR = rRaw(
  'C:\\Users\\adminn\\IELTS\\Affiliate\\affiliate-botfarm'
);
const DEFAULT_STUDIO_PILOT_DIR = rRaw(
  'C:\\Users\\adminn\\IELTS\\Affiliate\\affiliate-botfarm\\work\\studio_pilot'
);
const DEFAULT_USER_AGENT = 'StudioResearchBridge/1.0 (research@studio-local.org)';
const MAX_FETCH_BYTES = 30 * 1024 * 1024;
const TOPIC_SLUG_RE = /^[a-z0-9][a-z0-9_-]{1,79}$/;
const PROJECT_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{2,79}$/;
const TEMPLATE_SLUG_RE = /^[a-z0-9][a-z0-9_-]{1,63}$/;
const VALID_SOURCE_CLASSES = new Set(['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H']);
const PAYWALL_MARKERS = [
  'access denied',
  'enable javascript',
  'checking your browser',
  'cf-browser-verification',
  'captcha',
  'subscribe to continue',
  'subscribe to read',
  'sign in to continue',
  'create a free account to continue',
  'request blocked'
];

function rRaw(value) {
  return value;
}

export const RESEARCH_TOOL_DEFS = [
  {
    name: 'web_fetch',
    description:
      'Fetch a public HTTP/HTTPS web page, JSON API, text file, or PDF from this Windows machine ' +
      '(with a SEC-EDGAR-friendly User-Agent), detect paywalls/anti-bot walls, strip HTML noise or extract ' +
      'PDF text pages, and return clean text + metadata.',
    inputSchema: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'Public http:// or https:// URL to fetch.' },
        maxChars: { type: 'integer', minimum: 500, maximum: 80000 },
        timeoutMs: { type: 'integer', minimum: 3000, maximum: 60000 },
        extractPdfText: { type: 'boolean', description: 'Extract PDF page text when local pypdf is available (default true).' }
      },
      required: ['url'],
      additionalProperties: false
    }
  },
  {
    name: 'research_fetch_sources',
    description:
      'Batch-download verified open-access sources (PDF, HTML, text, JSON) for a topic_slug into ' +
      '<researchDir>/<topic_slug>/raw_sources/, validate magic bytes and paywall/error gates (rejecting junk HTML/403), ' +
      'save .extracted.txt derivatives, and record download_report.json.',
    inputSchema: {
      type: 'object',
      properties: {
        topic_slug: {
          type: 'string',
          description: 'Lowercase slug [a-z0-9_-]{2,80}, e.g. "cerebras_ipo_2026".'
        },
        sources: {
          type: 'array',
          minItems: 1,
          maxItems: 15,
          items: {
            type: 'object',
            properties: {
              source_id: { type: 'string' },
              url: { type: 'string' },
              filename: { type: 'string' },
              title: { type: 'string' },
              source_class: { type: 'string' }
            },
            required: ['url'],
            additionalProperties: false
          }
        },
        concurrency: { type: 'integer', minimum: 1, maximum: 6 },
        timeoutMs: { type: 'integer', minimum: 3000, maximum: 60000 },
        saveExtractedText: { type: 'boolean' }
      },
      required: ['topic_slug', 'sources'],
      additionalProperties: false
    }
  },
  {
    name: 'research_save_pack',
    description:
      'Persist research pack files into <researchDir>/<topic_slug>/ (00_dossier.md, 01_sources_manifest.json, ' +
      '02_visual_data_pack.json, 03_notes.md), validating source classes A-H and linking downloaded files from download_report.json.',
    inputSchema: {
      type: 'object',
      properties: {
        topic_slug: { type: 'string' },
        dossier_md: { type: 'string' },
        manifest: { type: 'object' },
        visual_data_pack: { type: 'object' },
        notes_md: { type: 'string' }
      },
      required: ['topic_slug'],
      additionalProperties: false
    }
  },
  {
    name: 'research_list_packs',
    description:
      'List existing research topic packs in <researchDir>, or inspect the full files, manifest, and download report ' +
      'of one specific topic_slug.',
    inputSchema: {
      type: 'object',
      properties: {
        topic_slug: { type: 'string' }
      },
      additionalProperties: false
    }
  },
  {
    name: 'studio_save_project_brief',
    description:
      'Create or update a local Studio documentary project under work/studio_pilot/projects/<project_id>/, ' +
      'optionally importing a saved research pack (topic_slug), ingesting idea_brief/urls, and saving grounded ' +
      'sources/claims/financial_values into research/gemini_project_brief.json.',
    inputSchema: {
      type: 'object',
      properties: {
        project_id: { type: 'string', description: 'Optional existing project ID (e.g. "prj_..."). Omit to create a new project.' },
        topic_slug: { type: 'string', description: 'Optional Gemini source pack slug under gemini_sources/ to import.' },
        title: { type: 'string', description: 'Documentary project title (required when creating without topic_slug).' },
        idea_brief: { type: 'string', description: 'Core angle, thesis, or editorial brief saved as a Company/Note source.' },
        urls: {
          type: 'array',
          maxItems: 15,
          items: { type: 'string' },
          description: 'Optional source URLs to ingest into the project Research store.'
        },
        sources: { type: 'array', items: { type: 'object' } },
        claims: { type: 'array', items: {} },
        financial_values: { type: 'array', items: {} }
      },
      additionalProperties: false
    }
  },
  {
    name: 'studio_save_script_review',
    description:
      'Validate and save a complete pilot_script_review.md from Gemini Web into <project_id>/pilot/, ' +
      'run local sanitizer + deterministic visual storyboard planner + editorial reviewer, and return ' +
      'preflight/editorial diagnostics so issues can be fixed before MP4 rendering.',
    inputSchema: {
      type: 'object',
      properties: {
        project_id: { type: 'string', description: 'Target Studio project ID (e.g. "prj_...").' },
        markdown_text: { type: 'string', description: 'Full pilot_script_review.md content following the 5/6-section Studio schema.' },
        run_plan: { type: 'boolean', description: 'Run sanitizer + deterministic director planner & reviewer (default true).' },
        use_llm: { type: 'boolean', description: 'Run Stage-2 LLM director polish if local API key is configured (default false).' }
      },
      required: ['project_id', 'markdown_text'],
      additionalProperties: false
    }
  },
  {
    name: 'studio_save_html_template',
    description:
      'Save a seekable Dark-Mode HTML animation template into services/studio/render/templates/<template_slug>.html ' +
      'and verify compliance with the No-Freeze Studio Contract (__studioConfigure, __studioSeek, offline assets).',
    inputSchema: {
      type: 'object',
      properties: {
        template_slug: { type: 'string', description: 'Lowercase template slug [a-z0-9_-]{2,64}, e.g. "cash_leakage_pipe".' },
        html_content: { type: 'string', description: 'Standalone HTML template source.' },
        overwrite: { type: 'boolean', description: 'Overwrite existing template if present (default true).' }
      },
      required: ['template_slug', 'html_content'],
      additionalProperties: false
    }
  }
];

export const RESEARCH_TOOL_ANNOTATIONS = {
  web_fetch: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
  research_fetch_sources: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
  research_save_pack: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  research_list_packs: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  studio_save_project_brief: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  studio_save_script_review: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  studio_save_html_template: { readOnlyHint: false, destructiveHint: false, openWorldHint: false }
};

function readEnvFile(here) {
  try {
    const raw = fs.readFileSync(path.join(here, '.env'), 'utf8');
    return parseDotEnv(raw);
  } catch {
    return {};
  }
}

export function resolveResearchDir({ here, workspace }) {
  const fromEnv = String(process.env.RESEARCH_DIR || '').trim();
  if (fromEnv) return path.resolve(fromEnv);

  const dotEnv = readEnvFile(here);
  const fromDotEnv = String(dotEnv.RESEARCH_DIR || '').trim();
  if (fromDotEnv) return path.resolve(fromDotEnv);

  if (fs.existsSync(DEFAULT_STUDIO_PILOT_DIR)) {
    return path.join(DEFAULT_STUDIO_PILOT_DIR, 'gemini_sources');
  }
  return path.join(path.resolve(workspace || here), 'Gemini Sources');
}

export function resolveStudioRepoDir({ here }) {
  const fromEnv = String(process.env.STUDIO_REPO_DIR || '').trim();
  if (fromEnv) return path.resolve(fromEnv);
  const dotEnv = readEnvFile(here);
  const fromDotEnv = String(dotEnv.STUDIO_REPO_DIR || '').trim();
  if (fromDotEnv) return path.resolve(fromDotEnv);
  return DEFAULT_STUDIO_REPO_DIR;
}

export function resolveStudioPilotDir({ here, researchDir }) {
  const fromEnv = String(process.env.STUDIO_PILOT_DIR || '').trim();
  if (fromEnv) return path.resolve(fromEnv);
  const dotEnv = readEnvFile(here);
  const fromDotEnv = String(dotEnv.STUDIO_PILOT_DIR || '').trim();
  if (fromDotEnv) return path.resolve(fromDotEnv);
  if (path.basename(path.resolve(researchDir)).toLowerCase() === 'gemini_sources') {
    return path.dirname(path.resolve(researchDir));
  }
  return DEFAULT_STUDIO_PILOT_DIR;
}

export function resolveStudioTemplatesDir({ here, repoDir }) {
  const fromEnv = String(process.env.STUDIO_TEMPLATES_DIR || '').trim();
  if (fromEnv) return path.resolve(fromEnv);
  const dotEnv = readEnvFile(here);
  const fromDotEnv = String(dotEnv.STUDIO_TEMPLATES_DIR || '').trim();
  if (fromDotEnv) return path.resolve(fromDotEnv);
  return path.join(path.resolve(repoDir), 'services', 'studio', 'render', 'templates');
}

export function resolveUserAgent({ here }) {
  const fromEnv = String(process.env.RESEARCH_USER_AGENT || '').trim();
  if (fromEnv) return fromEnv;
  const dotEnv = readEnvFile(here);
  const fromDotEnv = String(dotEnv.RESEARCH_USER_AGENT || '').trim();
  if (fromDotEnv) return fromDotEnv;
  return DEFAULT_USER_AGENT;
}

function sanitizeTopicSlug(raw) {
  const slug = String(raw || '').trim().toLowerCase();
  if (!TOPIC_SLUG_RE.test(slug) || slug.includes('..')) {
    throw new Error(
      `Invalid topic_slug "${raw}". Must match /^[a-z0-9][a-z0-9_-]{1,79}$/ without "..".`
    );
  }
  return slug;
}

function resolvePackPath(researchDir, topicSlug, ...segments) {
  const base = path.resolve(researchDir);
  const target = path.resolve(base, topicSlug, ...segments);
  if (target !== base && !target.startsWith(base + path.sep)) {
    throw new Error('Resolved path escapes researchDir.');
  }
  return target;
}

function sanitizeProjectId(raw) {
  const pid = String(raw || '').trim();
  if (!PROJECT_ID_RE.test(pid) || pid.includes('..')) {
    throw new Error(
      `Invalid project_id "${raw}". Must match /^[a-zA-Z0-9][a-zA-Z0-9_-]{2,79}$/ without "..".`
    );
  }
  return pid;
}

function sanitizeTemplateSlug(raw) {
  const slug = String(raw || '').trim().toLowerCase();
  if (!TEMPLATE_SLUG_RE.test(slug) || slug.includes('..')) {
    throw new Error(
      `Invalid template_slug "${raw}". Must match /^[a-z0-9][a-z0-9_-]{1,63}$/ without "..".`
    );
  }
  return slug;
}

function resolveTemplatePath(templatesDir, templateSlug) {
  const base = path.resolve(templatesDir);
  const target = path.resolve(base, `${templateSlug}.html`);
  if (path.dirname(target) !== base) {
    throw new Error('Resolved template path escapes templatesDir.');
  }
  return target;
}

async function runPythonJson(pyCode, payload, { repoDir, timeoutMs = 45000 }) {
  const pyBin = resolvePythonExecutable();
  const absRepo = path.resolve(repoDir);
  return await new Promise((resolve, reject) => {
    const child = spawn(pyBin, ['-c', pyCode], {
      cwd: fs.existsSync(absRepo) ? absRepo : undefined,
      windowsHide: true,
      env: {
        ...process.env,
        PYTHONPATH: process.env.PYTHONPATH ? `${absRepo}${path.delimiter}${process.env.PYTHONPATH}` : absRepo,
        PYTHONIOENCODING: 'utf-8'
      },
      stdio: ['pipe', 'pipe', 'pipe']
    });

    let stdout = '';
    let stderr = '';
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { child.kill(); } catch {}
      reject(new Error(`Python worker timed out after ${timeoutMs}ms.`));
    }, timeoutMs);

    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('error', err => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', code => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const lines = String(stdout || '').trim().split(/\r?\n/).map(l => l.trim()).filter(Boolean);
      const lastLine = lines.length ? lines[lines.length - 1] : '';
      if (code !== 0) {
        const errHint = String(stderr || stdout || `exit ${code}`).trim().slice(-600);
        reject(new Error(`Python studio bridge failed (exit ${code}): ${errHint}`));
        return;
      }
      try {
        resolve(JSON.parse(lastLine));
      } catch (err) {
        reject(new Error(`Invalid JSON from Python studio bridge: ${err.message}; raw=${lastLine.slice(0, 300)}`));
      }
    });

    child.stdin.write(JSON.stringify(payload || {}));
    child.stdin.end();
  });
}

function isPrivateIpOrHost(hostname) {
  const host = String(hostname || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!host) return true;
  if (
    host === 'localhost' ||
    host.endsWith('.local') ||
    host.endsWith('.localhost') ||
    host === '0.0.0.0' ||
    host === '::' ||
    host === '::1'
  ) {
    return true;
  }
  const ipVer = net.isIP(host);
  if (ipVer === 4) {
    const parts = host.split('.').map(Number);
    if (parts[0] === 10 || parts[0] === 127 || parts[0] === 0) return true;
    if (parts[0] === 169 && parts[1] === 254) return true;
    if (parts[0] === 192 && parts[1] === 168) return true;
    if (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) return true;
  }
  if (ipVer === 6) {
    if (host.startsWith('fc') || host.startsWith('fd') || host.startsWith('fe80:')) return true;
    if (host.startsWith('::ffff:')) {
      return isPrivateIpOrHost(host.slice('::ffff:'.length));
    }
  }
  return false;
}

function validateFetchUrl(rawUrl) {
  let parsed;
  try {
    parsed = new URL(String(rawUrl || '').trim());
  } catch {
    throw new Error(`Invalid URL: "${rawUrl}"`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Unsupported URL protocol "${parsed.protocol}"; only http/https allowed.`);
  }
  if (process.env.ALLOW_PRIVATE_FETCH !== '1' && isPrivateIpOrHost(parsed.hostname)) {
    throw new Error(`Blocked private/loopback host "${parsed.hostname}".`);
  }
  return parsed.toString();
}

function decodeHtmlEntities(input) {
  const named = {
    '&amp;': '&',
    '&lt;': '<',
    '&gt;': '>',
    '&quot;': '"',
    '&#39;': "'",
    '&apos;': "'",
    '&nbsp;': ' ',
    '&ndash;': '–',
    '&mdash;': '—',
    '&rsquo;': '’',
    '&lsquo;': '‘',
    '&rdquo;': '”',
    '&ldquo;': '“'
  };
  return String(input || '')
    .replace(/&(?:amp|lt|gt|quot|apos|nbsp|ndash|mdash|rsquo|lsquo|rdquo|ldquo|#39);/gi, m => named[m.toLowerCase()] || m)
    .replace(/&#(\d+);/g, (_m, dec) => {
      const code = Number(dec);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
    })
    .replace(/&#x([0-9a-f]+);/gi, (_m, hex) => {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
    });
}

function extractHtmlContent(rawHtml) {
  const html = String(rawHtml || '');
  const titleMatch = html.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i);
  const title = titleMatch ? decodeHtmlEntities(titleMatch[1]).replace(/\s+/g, ' ').trim() : '';

  let work = html
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(script|style|noscript|svg|iframe|nav|footer)\b[^>]*>[\s\S]*?<\/\1>/gi, '\n');

  work = work
    .replace(/<\/?(?:p|div|br|li|h[1-6]|tr|section|article|blockquote|pre|dt|dd|hr|table)\b[^>]*>/gi, '\n')
    .replace(/<[^>]+>/g, ' ');

  const decoded = decodeHtmlEntities(work);
  const lines = decoded
    .split(/\r?\n/)
    .map(line => line.replace(/[ \t\f\v]+/g, ' ').trim())
    .filter(Boolean);

  return {
    title,
    text: lines.join('\n\n')
  };
}

function detectPaywall(status, rawText, cleanedText) {
  if (status === 401 || status === 403 || status === 429 || status === 451) {
    return { suspected: true, reason: `HTTP ${status}` };
  }
  const haystack = `${cleanedText}\n${rawText.slice(0, 12000)}`.toLowerCase();
  const strongChallengeMarkers = [
    'access denied',
    'enable javascript',
    'checking your browser',
    'cf-browser-verification',
    'request blocked',
    'subscribe to continue',
    'subscribe to read',
    'sign in to continue',
    'create a free account to continue'
  ];
  for (const marker of strongChallengeMarkers) {
    if (haystack.includes(marker) && cleanedText.length < 2500) {
      return { suspected: true, reason: `Detected marker "${marker}"` };
    }
  }
  if (cleanedText.length < 1500) {
    for (const marker of PAYWALL_MARKERS) {
      if (haystack.includes(marker)) {
        return { suspected: true, reason: `Detected marker "${marker}"` };
      }
    }
  }
  return { suspected: false, reason: null };
}

function detectContentKind(contentType, buffer) {
  const mime = String(contentType || '').split(';')[0].trim().toLowerCase();
  const isPdfBytes = buffer.length >= 5 && buffer.subarray(0, 5).toString('ascii') === '%PDF-';
  const contentTypePdf = mime === 'application/pdf' || mime.endsWith('+pdf');
  if (isPdfBytes) return { kind: 'pdf', isPdfBytes, contentTypePdf, mime };

  const head = buffer.subarray(0, 2048).toString('utf8');
  if (mime === 'application/json' || mime.endsWith('+json')) {
    return { kind: 'json', isPdfBytes, contentTypePdf, mime };
  }
  if (
    mime === 'text/html' ||
    mime === 'application/xhtml+xml' ||
    /^\s*<(?:!doctype\s+html|html|head|body)\b/i.test(head)
  ) {
    return { kind: 'html', isPdfBytes, contentTypePdf, mime };
  }
  if (mime.startsWith('text/') || mime.includes('xml')) {
    return { kind: 'text', isPdfBytes, contentTypePdf, mime };
  }
  return { kind: 'binary', isPdfBytes, contentTypePdf, mime };
}

function resolvePythonExecutable() {
  const venvPy = rRaw('C:\\Users\\adminn\\IELTS\\Affiliate\\affiliate-botfarm\\.venv\\Scripts\\python.exe');
  if (fs.existsSync(venvPy)) return venvPy;
  return process.platform === 'win32' ? 'python' : 'python3';
}

async function extractPdfTextWithPypdf(buffer) {
  const tmpPath = path.join(os.tmpdir(), `chatcmd-pdf-${crypto.randomUUID()}.pdf`);
  const pyCode = [
    'import json, sys',
    'from pypdf import PdfReader',
    'r = PdfReader(sys.argv[1])',
    'pages = []',
    'for idx, page in enumerate(r.pages, 1):',
    '    txt = (page.extract_text() or "").strip()',
    '    if txt:',
    '        pages.append(f"[Page {idx}]\\n{txt}")',
    'print(json.dumps({"ok": True, "pageCount": len(r.pages), "text": "\\n\\n".join(pages)}, ensure_ascii=False))'
  ].join('\n');

  try {
    await fsp.writeFile(tmpPath, buffer);
    const { stdout } = await execFileAsync(resolvePythonExecutable(), ['-c', pyCode, tmpPath], {
      timeout: 15000,
      maxBuffer: 8 * 1024 * 1024,
      windowsHide: true,
      env: { ...process.env, PYTHONIOENCODING: 'utf-8' }
    });
    const parsed = JSON.parse(String(stdout || '{}').trim() || '{}');
    if (parsed && parsed.ok) {
      return {
        status: parsed.text ? 'ok' : 'empty',
        pageCount: Number.isFinite(parsed.pageCount) ? parsed.pageCount : null,
        text: String(parsed.text || '')
      };
    }
    return { status: 'unavailable', pageCount: null, text: '' };
  } catch {
    return { status: 'unavailable', pageCount: null, text: '' };
  } finally {
    try {
      await fsp.unlink(tmpPath);
    } catch {}
  }
}

async function fetchWithLimit(url, { timeoutMs, userAgent, maxBytes = MAX_FETCH_BYTES }) {
  const res = await fetch(url, {
    method: 'GET',
    redirect: 'follow',
    signal: AbortSignal.timeout(timeoutMs),
    headers: {
      'user-agent': userAgent,
      accept: 'text/html,application/pdf,application/json,text/plain;q=0.9,*/*;q=0.8'
    }
  });

  const contentLengthHeader = Number(res.headers.get('content-length') || 0);
  if (Number.isFinite(contentLengthHeader) && contentLengthHeader > maxBytes) {
    try {
      await res.body?.cancel();
    } catch {}
    throw new Error(`Response size ${contentLengthHeader} exceeds max limit ${maxBytes} bytes.`);
  }

  const chunks = [];
  let totalBytes = 0;
  if (res.body) {
    const reader = res.body.getReader();
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        totalBytes += value.byteLength;
        if (totalBytes > maxBytes) {
          try {
            await reader.cancel();
          } catch {}
          throw new Error(`Response exceeded max byte limit (${maxBytes} bytes).`);
        }
        chunks.push(Buffer.from(value));
      }
    }
  } else {
    const arr = Buffer.from(await res.arrayBuffer());
    totalBytes = arr.length;
    if (totalBytes > maxBytes) throw new Error(`Response exceeded max byte limit (${maxBytes} bytes).`);
    chunks.push(arr);
  }

  const buffer = Buffer.concat(chunks, totalBytes);
  const sha256 = crypto.createHash('sha256').update(buffer).digest('hex');
  return {
    status: res.status,
    okStatus: res.ok,
    finalUrl: res.url || url,
    contentType: res.headers.get('content-type') || '',
    buffer,
    bytes: buffer.length,
    sha256
  };
}

async function inspectFetchedResponse(fetched, { extractPdfText = true } = {}) {
  const { kind, isPdfBytes, contentTypePdf, mime } = detectContentKind(fetched.contentType, fetched.buffer);
  let title = '';
  let text = '';
  let pageCount = null;
  let pdfTextStatus = null;
  let paywall = { suspected: false, reason: null };

  if (kind === 'html') {
    const rawHtml = fetched.buffer.toString('utf8');
    const extracted = extractHtmlContent(rawHtml);
    title = extracted.title;
    text = extracted.text;
    paywall = detectPaywall(fetched.status, rawHtml, text);
  } else if (kind === 'json') {
    const raw = fetched.buffer.toString('utf8');
    try {
      text = JSON.stringify(JSON.parse(raw), null, 2);
    } catch {
      text = raw;
    }
    paywall = detectPaywall(fetched.status, raw, text);
  } else if (kind === 'text') {
    text = fetched.buffer.toString('utf8');
    paywall = detectPaywall(fetched.status, text, text);
  } else if (kind === 'pdf') {
    if (extractPdfText) {
      const pdfRes = await extractPdfTextWithPypdf(fetched.buffer);
      pdfTextStatus = pdfRes.status;
      pageCount = pdfRes.pageCount;
      text = pdfRes.text;
    } else {
      pdfTextStatus = 'skipped';
    }
    if (!fetched.okStatus) {
      paywall = { suspected: true, reason: `HTTP ${fetched.status}` };
    }
  } else {
    if (!fetched.okStatus) {
      paywall = { suspected: true, reason: `HTTP ${fetched.status}` };
    }
  }

  return {
    kind,
    mime,
    isPdfBytes,
    contentTypePdf,
    title,
    text,
    pageCount,
    pdfTextStatus,
    paywallSuspected: paywall.suspected,
    paywallReason: paywall.reason
  };
}

async function writeFileAtomic(targetPath, data) {
  await fsp.mkdir(path.dirname(targetPath), { recursive: true });
  const tmp = `${targetPath}.tmp.${process.pid}.${crypto.randomBytes(4).toString('hex')}`;
  await fsp.writeFile(tmp, data);
  await fsp.rename(tmp, targetPath);
}

function defaultExtensionForKind(kind) {
  switch (kind) {
    case 'pdf':
      return '.pdf';
    case 'html':
      return '.html';
    case 'json':
      return '.json';
    case 'text':
      return '.txt';
    default:
      return '.bin';
  }
}

function sanitizeFilename(requested, { sourceId, url, kind }) {
  let raw = String(requested || '').trim();
  if (!raw) {
    try {
      const parsed = new URL(url);
      const base = path.posix.basename(parsed.pathname || '');
      raw = base && base !== '/' ? base : '';
    } catch {}
  }
  if (!raw) {
    const prefix = sourceId ? `${String(sourceId).replace(/[^a-zA-Z0-9_-]/g, '_')}_` : 'source_';
    raw = `${prefix}${crypto.createHash('sha1').update(url).digest('hex').slice(0, 8)}${defaultExtensionForKind(kind)}`;
  }

  // Strip directory parts and unsafe filename chars.
  const baseOnly = raw.split(/[\\/]/).pop() || 'source';
  let safe = baseOnly.replace(/[^a-zA-Z0-9._-]+/g, '_').replace(/^[._]+/, '');
  if (!safe || safe === '.' || safe === '..') safe = `source_${Date.now()}`;

  const ext = path.extname(safe).toLowerCase();
  if (!ext) {
    safe += defaultExtensionForKind(kind);
  }
  return safe.slice(0, 140);
}

function urlSuggestsPdf(url, requestedFilename) {
  try {
    const parsed = new URL(url);
    if (parsed.pathname.toLowerCase().endsWith('.pdf')) return true;
  } catch {}
  return String(requestedFilename || '').trim().toLowerCase().endsWith('.pdf');
}

async function readJsonIfExists(filePath) {
  try {
    const raw = await fsp.readFile(filePath, 'utf8');
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

async function mapWithConcurrency(items, concurrency, worker) {
  const results = new Array(items.length);
  let cursor = 0;
  async function runWorker() {
    while (true) {
      const idx = cursor++;
      if (idx >= items.length) return;
      results[idx] = await worker(items[idx], idx);
    }
  }
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, () => runWorker());
  await Promise.all(workers);
  return results;
}

export function createResearchTools({ here, workspace, log = () => {} } = {}) {
  const researchDir = resolveResearchDir({ here, workspace });
  const studioRepoDir = resolveStudioRepoDir({ here });
  const studioPilotDir = resolveStudioPilotDir({ here, researchDir });
  const studioTemplatesDir = resolveStudioTemplatesDir({ here, repoDir: studioRepoDir });
  const userAgent = resolveUserAgent({ here });

  async function handleWebFetch(args) {
    const validatedUrl = validateFetchUrl(args.url);
    const maxChars = Math.min(Math.max(Number(args.maxChars) || 24000, 500), 80000);
    const timeoutMs = Math.min(Math.max(Number(args.timeoutMs) || 25000, 3000), 60000);
    const extractPdfText = args.extractPdfText !== false;

    const started = Date.now();
    const fetched = await fetchWithLimit(validatedUrl, { timeoutMs, userAgent });
    const inspected = await inspectFetchedResponse(fetched, { extractPdfText });

    const truncated = inspected.text.length > maxChars;
    const text = truncated ? inspected.text.slice(0, maxChars) : inspected.text;

    log({
      event: 'research.web_fetch',
      url: validatedUrl,
      status: fetched.status,
      kind: inspected.kind,
      bytes: fetched.bytes,
      paywallSuspected: inspected.paywallSuspected,
      ms: Date.now() - started
    });

    return {
      ok: fetched.okStatus && !inspected.paywallSuspected,
      url: validatedUrl,
      finalUrl: fetched.finalUrl,
      status: fetched.status,
      contentType: fetched.contentType,
      kind: inspected.kind,
      bytes: fetched.bytes,
      sha256: fetched.sha256,
      title: inspected.title,
      paywallSuspected: inspected.paywallSuspected,
      paywallReason: inspected.paywallReason,
      pageCount: inspected.pageCount,
      pdfTextStatus: inspected.pdfTextStatus,
      text,
      truncated
    };
  }

  async function handleFetchSources(args) {
    const topicSlug = sanitizeTopicSlug(args.topic_slug);
    const sources = Array.isArray(args.sources) ? args.sources : [];
    if (!sources.length || sources.length > 15) {
      throw new Error('sources must be an array with 1..15 items.');
    }
    const concurrency = Math.min(Math.max(Number(args.concurrency) || 4, 1), 6);
    const timeoutMs = Math.min(Math.max(Number(args.timeoutMs) || 30000, 3000), 60000);
    const saveExtractedText = args.saveExtractedText !== false;

    const packDir = resolvePackPath(researchDir, topicSlug);
    const rawDir = resolvePackPath(researchDir, topicSlug, 'raw_sources');
    await fsp.mkdir(rawDir, { recursive: true });

    const usedFilenames = new Set();
    try {
      for (const existing of await fsp.readdir(rawDir)) {
        usedFilenames.add(existing.toLowerCase());
      }
    } catch {}

    const reserveFilename = candidate => {
      let name = candidate;
      let counter = 1;
      const ext = path.extname(candidate);
      const stem = ext ? candidate.slice(0, -ext.length) : candidate;
      while (usedFilenames.has(name.toLowerCase())) {
        name = `${stem}_${counter++}${ext}`;
      }
      usedFilenames.add(name.toLowerCase());
      return name;
    };

    const results = await mapWithConcurrency(sources, concurrency, async (item, index) => {
      const sourceId = item.source_id ? String(item.source_id).trim() : `S${String(index + 1).padStart(2, '0')}`;
      let validatedUrl;
      try {
        validatedUrl = validateFetchUrl(item.url);
      } catch (err) {
        return {
          source_id: sourceId,
          url: String(item.url || ''),
          status: 'invalid_url',
          ok: false,
          reason: err.message
        };
      }

      try {
        const fetched = await fetchWithLimit(validatedUrl, { timeoutMs, userAgent });
        const inspected = await inspectFetchedResponse(fetched, { extractPdfText: saveExtractedText });

        if (!fetched.okStatus) {
          const blocked = fetched.status === 401 || fetched.status === 403 || fetched.status === 429 || fetched.status === 451;
          return {
            source_id: sourceId,
            url: validatedUrl,
            finalUrl: fetched.finalUrl,
            httpStatus: fetched.status,
            status: blocked ? 'blocked' : 'http_error',
            ok: false,
            reason: `HTTP ${fetched.status}`
          };
        }

        const expectsPdf = urlSuggestsPdf(validatedUrl, item.filename) || inspected.contentTypePdf;
        if (expectsPdf && (!inspected.isPdfBytes || fetched.bytes < 1024)) {
          return {
            source_id: sourceId,
            url: validatedUrl,
            finalUrl: fetched.finalUrl,
            httpStatus: fetched.status,
            bytes: fetched.bytes,
            status: 'invalid_pdf',
            ok: false,
            reason: !inspected.isPdfBytes
              ? 'Expected PDF bytes (%PDF- header missing)'
              : `PDF file too small (${fetched.bytes} bytes < 1024)`
          };
        }

        if (inspected.kind === 'html') {
          if (inspected.paywallSuspected) {
            return {
              source_id: sourceId,
              url: validatedUrl,
              finalUrl: fetched.finalUrl,
              httpStatus: fetched.status,
              status: 'paywalled',
              ok: false,
              reason: inspected.paywallReason || 'Paywall or anti-bot wall detected'
            };
          }
          if (inspected.text.length < 300) {
            return {
              source_id: sourceId,
              url: validatedUrl,
              finalUrl: fetched.finalUrl,
              httpStatus: fetched.status,
              status: 'blocked',
              ok: false,
              reason: `Extracted HTML text too short (${inspected.text.length} chars < 300)`
            };
          }
        }

        if ((inspected.kind === 'text' || inspected.kind === 'json') && fetched.bytes < 64) {
          return {
            source_id: sourceId,
            url: validatedUrl,
            finalUrl: fetched.finalUrl,
            httpStatus: fetched.status,
            bytes: fetched.bytes,
            status: 'too_small',
            ok: false,
            reason: `Text/JSON payload too small (${fetched.bytes} bytes < 64)`
          };
        }

        const baseName = sanitizeFilename(item.filename, {
          sourceId,
          url: validatedUrl,
          kind: inspected.kind
        });
        const filename = reserveFilename(baseName);
        const absRawPath = resolvePackPath(researchDir, topicSlug, 'raw_sources', filename);
        await writeFileAtomic(absRawPath, fetched.buffer);
        const relRawPath = `raw_sources/${filename}`;

        let relExtractedPath = null;
        if (saveExtractedText && inspected.text && inspected.text.trim()) {
          const stem = path.extname(filename) ? filename.slice(0, -path.extname(filename).length) : filename;
          const extractedName = `${stem}.extracted.txt`;
          const absExtractedPath = resolvePackPath(researchDir, topicSlug, 'raw_sources', extractedName);
          await writeFileAtomic(absExtractedPath, inspected.text, 'utf8');
          relExtractedPath = `raw_sources/${extractedName}`;
        }

        return {
          source_id: sourceId,
          url: validatedUrl,
          finalUrl: fetched.finalUrl,
          httpStatus: fetched.status,
          status: 'saved',
          ok: true,
          kind: inspected.kind,
          title: item.title || inspected.title || filename,
          source_class: item.source_class || null,
          local_file: relRawPath,
          extracted_text_file: relExtractedPath,
          extracted_chars: inspected.text ? inspected.text.length : 0,
          pageCount: inspected.pageCount,
          sha256: fetched.sha256,
          bytes: fetched.bytes
        };
      } catch (err) {
        return {
          source_id: sourceId,
          url: validatedUrl,
          status: 'fetch_error',
          ok: false,
          reason: String(err?.message || err)
        };
      }
    });

    const reportPath = resolvePackPath(researchDir, topicSlug, 'download_report.json');
    const prevReport = await readJsonIfExists(reportPath);
    const mergedMap = new Map();
    for (const prev of prevReport?.results || []) {
      const key = prev?.source_id || prev?.url;
      if (key) mergedMap.set(key, prev);
    }
    for (const cur of results) {
      const key = cur.source_id || cur.url;
      const existing = mergedMap.get(key);
      if (!cur.ok && existing?.ok) {
        // Keep previous successful download for same source_id/url unless replaced by a new success.
        continue;
      }
      mergedMap.set(key, cur);
    }

    const mergedResults = [...mergedMap.values()];
    const reportPayload = {
      topic_slug: topicSlug,
      updated_at: new Date().toISOString(),
      results: mergedResults
    };
    await writeFileAtomic(reportPath, JSON.stringify(reportPayload, null, 2) + '\n');

    const succeeded = results.filter(r => r.ok).length;
    const failed = results.length - succeeded;

    log({
      event: 'research.fetch_sources',
      topic_slug: topicSlug,
      total: results.length,
      succeeded,
      failed
    });

    return {
      ok: true,
      topic_slug: topicSlug,
      researchDir,
      packDir,
      total: results.length,
      succeeded,
      failed,
      results
    };
  }

  async function handleSavePack(args) {
    const topicSlug = sanitizeTopicSlug(args.topic_slug);
    const hasDossier = typeof args.dossier_md === 'string';
    const hasManifest = args.manifest && typeof args.manifest === 'object' && !Array.isArray(args.manifest);
    const hasVisual = args.visual_data_pack && typeof args.visual_data_pack === 'object' && !Array.isArray(args.visual_data_pack);
    const hasNotes = typeof args.notes_md === 'string';

    if (!hasDossier && !hasManifest && !hasVisual && !hasNotes) {
      throw new Error(
        'Provide at least one of dossier_md, manifest, visual_data_pack, or notes_md.'
      );
    }

    const packDir = resolvePackPath(researchDir, topicSlug);
    await fsp.mkdir(packDir, { recursive: true });

    const savedFiles = [];
    const warnings = [];
    let sourceCount = null;

    const recordWrite = async (filename, content) => {
      const target = resolvePackPath(researchDir, topicSlug, filename);
      await writeFileAtomic(target, content);
      const st = await fsp.stat(target);
      savedFiles.push({ name: filename, path: target, bytes: st.size });
    };

    if (hasDossier) {
      await recordWrite('00_dossier.md', args.dossier_md);
    }

    if (hasManifest) {
      const manifest = JSON.parse(JSON.stringify(args.manifest));
      manifest.topic_slug ||= topicSlug;

      const report = await readJsonIfExists(resolvePackPath(researchDir, topicSlug, 'download_report.json'));
      const bySourceId = new Map();
      const byUrl = new Map();
      for (const entry of report?.results || []) {
        if (entry?.source_id) bySourceId.set(String(entry.source_id), entry);
        if (entry?.url) byUrl.set(String(entry.url).trim(), entry);
        if (entry?.finalUrl) byUrl.set(String(entry.finalUrl).trim(), entry);
      }

      if (Array.isArray(manifest.sources)) {
        sourceCount = manifest.sources.length;
        for (const src of manifest.sources) {
          if (!src || typeof src !== 'object') continue;
          if (src.source_class) {
            const upper = String(src.source_class).trim().toUpperCase();
            src.source_class = upper;
            if (!VALID_SOURCE_CLASSES.has(upper)) {
              warnings.push(`Source ${src.source_id || src.title || '?'} has non-standard source_class "${upper}" (expected A-H).`);
            }
          } else {
            warnings.push(`Source ${src.source_id || src.title || '?'} is missing source_class (expected A-H).`);
          }

          const match =
            (src.source_id && bySourceId.get(String(src.source_id))) ||
            (src.locator && byUrl.get(String(src.locator).trim())) ||
            null;
          if (match) {
            src.download_status = match.status;
            if (match.ok) {
              src.local_file = match.local_file;
              if (match.extracted_text_file) src.extracted_text_file = match.extracted_text_file;
              src.sha256 = match.sha256;
              src.bytes = match.bytes;
            }
          }
        }
      }

      await recordWrite('01_sources_manifest.json', JSON.stringify(manifest, null, 2) + '\n');
    }

    if (hasVisual) {
      await recordWrite('02_visual_data_pack.json', JSON.stringify(args.visual_data_pack, null, 2) + '\n');
    }

    if (hasNotes) {
      await recordWrite('03_notes.md', args.notes_md);
    }

    log({
      event: 'research.save_pack',
      topic_slug: topicSlug,
      files: savedFiles.map(f => f.name),
      sourceCount
    });

    return {
      ok: true,
      topic_slug: topicSlug,
      researchDir,
      packDir,
      savedFiles,
      sourceCount,
      warnings
    };
  }

  async function summarizePack(topicSlug) {
    const packDir = resolvePackPath(researchDir, topicSlug);
    const st = await fsp.stat(packDir);
    const manifest = await readJsonIfExists(path.join(packDir, '01_sources_manifest.json'));
    const report = await readJsonIfExists(path.join(packDir, 'download_report.json'));
    const reportResults = Array.isArray(report?.results) ? report.results : [];
    const downloadedCount = reportResults.filter(r => r?.ok).length;
    const failedCount = reportResults.filter(r => r && !r.ok).length;

    return {
      topic_slug: topicSlug,
      packDir,
      working_title: manifest?.working_title || null,
      updatedAt: st.mtime.toISOString(),
      hasDossier: fs.existsSync(path.join(packDir, '00_dossier.md')),
      hasManifest: Boolean(manifest),
      hasVisualPack: fs.existsSync(path.join(packDir, '02_visual_data_pack.json')),
      sourceCount: Array.isArray(manifest?.sources) ? manifest.sources.length : null,
      downloadedCount,
      failedCount
    };
  }

  async function handleListPacks(args) {
    if (!fs.existsSync(researchDir)) {
      return { ok: true, researchDir, packs: [] };
    }

    if (args.topic_slug) {
      const topicSlug = sanitizeTopicSlug(args.topic_slug);
      const packDir = resolvePackPath(researchDir, topicSlug);
      if (!fs.existsSync(packDir)) {
        return { ok: false, researchDir, topic_slug: topicSlug, exists: false, files: [], rawSources: [] };
      }
      const entries = await fsp.readdir(packDir, { withFileTypes: true });
      const files = [];
      for (const e of entries) {
        if (!e.isFile()) continue;
        const est = await fsp.stat(path.join(packDir, e.name));
        files.push({ name: e.name, bytes: est.size, modifiedAt: est.mtime.toISOString() });
      }
      const rawDir = path.join(packDir, 'raw_sources');
      const rawSources = [];
      if (fs.existsSync(rawDir)) {
        for (const e of await fsp.readdir(rawDir, { withFileTypes: true })) {
          if (!e.isFile()) continue;
          const est = await fsp.stat(path.join(rawDir, e.name));
          rawSources.push({ name: e.name, bytes: est.size, modifiedAt: est.mtime.toISOString() });
        }
      }
      const manifest = await readJsonIfExists(path.join(packDir, '01_sources_manifest.json'));
      const downloadReport = await readJsonIfExists(path.join(packDir, 'download_report.json'));
      const summary = await summarizePack(topicSlug);
      return {
        ok: true,
        exists: true,
        ...summary,
        files,
        rawSources,
        manifest,
        downloadReport
      };
    }

    const entries = await fsp.readdir(researchDir, { withFileTypes: true });
    const packs = [];
    for (const e of entries) {
      if (!e.isDirectory() || !TOPIC_SLUG_RE.test(e.name)) continue;
      packs.push(await summarizePack(e.name));
    }
    packs.sort((a, b) => (b.updatedAt || '').localeCompare(a.updatedAt || ''));
    return { ok: true, researchDir, packs };
  }

  async function handleStudioSaveProjectBrief(args) {
    const projectId = args.project_id ? sanitizeProjectId(args.project_id) : '';
    const topicSlug = args.topic_slug ? sanitizeTopicSlug(args.topic_slug) : '';
    const title = String(args.title || '').trim();
    const ideaBrief = typeof args.idea_brief === 'string' ? args.idea_brief : '';
    const urls = Array.isArray(args.urls)
      ? args.urls.map(u => String(u || '').trim()).filter(Boolean).slice(0, 15)
      : [];
    const sources = Array.isArray(args.sources) ? args.sources : [];
    const claims = Array.isArray(args.claims) ? args.claims : [];
    const financialValues = Array.isArray(args.financial_values) ? args.financial_values : [];

    if (!projectId && !title && !topicSlug) {
      throw new Error('Provide project_id, title, or topic_slug to create/update a Studio project.');
    }

    const pyCode = [
      'import json, sys',
      'from pathlib import Path',
      'from services.studio.core.atomic_io import atomic_write_json',
      'from services.studio.ui.workbench import (',
      '    add_project_source_note,',
      '    add_project_source_url,',
      '    create_studio_project,',
      '    import_gemini_source_pack,',
      '    resolve_project_dir,',
      ')',
      'req = json.load(sys.stdin)',
      'ws_root = Path(req["studioPilotDir"]).resolve()',
      'ws_root.mkdir(parents=True, exist_ok=True)',
      'pid = (req.get("project_id") or "").strip()',
      'topic_slug = (req.get("topic_slug") or "").strip()',
      'title = (req.get("title") or "").strip()',
      'idea_brief = req.get("idea_brief") or ""',
      'urls = list(req.get("urls") or [])',
      'ingested, skipped_dup, skipped_unavail, errs = [], [], [], []',
      'if not pid:',
      '    created = create_studio_project(',
      '        ws_root,',
      '        title=title,',
      '        idea_brief=idea_brief,',
      '        urls=urls,',
      '        gemini_pack_slug=topic_slug,',
      '    )',
      '    pid = created["project_id"]',
      '    title = created["title"]',
      '    ingested = created.get("ingested", [])',
      '    skipped_dup = created.get("skipped_duplicates", [])',
      '    skipped_unavail = created.get("skipped_unavailable", [])',
      '    errs = created.get("errors", [])',
      'else:',
      '    pdir = resolve_project_dir(ws_root, pid)',
      '    proj_meta = json.loads((pdir / "project.json").read_text(encoding="utf-8"))',
      '    title = title or str(proj_meta.get("title") or pid)',
      '    if topic_slug:',
      '        gp = import_gemini_source_pack(ws_root, pid, topic_slug)',
      '        ingested.extend(gp.get("imported", []))',
      '        skipped_dup.extend(gp.get("skipped_duplicates", []))',
      '        skipped_unavail.extend(gp.get("skipped_unavailable", []))',
      '        errs.extend(gp.get("errors", []))',
      '    if idea_brief.strip():',
      '        try:',
      '            ingested.append(add_project_source_note(ws_root, pid, title=f"Idea Brief — {title}"[:120], text=idea_brief.strip(), source_class="C"))',
      '        except Exception as exc:',
      '            errs.append({"target": "idea_brief", "error": str(exc)})',
      '    for u in urls:',
      '        try:',
      '            res_u = add_project_source_url(ws_root, pid, u)',
      '            (skipped_dup if res_u.get("duplicate") else ingested).append(res_u)',
      '        except Exception as exc:',
      '            errs.append({"target": u, "error": str(exc)})',
      'pdir = resolve_project_dir(ws_root, pid)',
      'brief_path_str = None',
      'sources_in = list(req.get("sources") or [])',
      'claims_in = list(req.get("claims") or [])',
      'fvs_in = list(req.get("financial_values") or [])',
      'if sources_in or claims_in or fvs_in:',
      '    brief_path = pdir / "research" / "gemini_project_brief.json"',
      '    brief_path.parent.mkdir(parents=True, exist_ok=True)',
      '    atomic_write_json(brief_path, {',
      '        "project_id": pid,',
      '        "title": title,',
      '        "topic_slug": topic_slug or None,',
      '        "idea_brief": idea_brief.strip() or None,',
      '        "sources": sources_in,',
      '        "claims": claims_in,',
      '        "financial_values": fvs_in,',
      '    })',
      '    brief_path_str = str(brief_path)',
      'print(json.dumps({',
      '    "ok": True,',
      '    "project_id": pid,',
      '    "project_dir": str(pdir),',
      '    "title": title,',
      '    "imported_count": len(ingested),',
      '    "skipped_duplicates_count": len(skipped_dup),',
      '    "skipped_unavailable_count": len(skipped_unavail),',
      '    "brief_json_path": brief_path_str,',
      '    "sources_count": len(sources_in),',
      '    "claims_count": len(claims_in),',
      '    "financial_values_count": len(fvs_in),',
      '    "errors": errs,',
      '}, ensure_ascii=False))'
    ].join('\n');

    const result = await runPythonJson(
      pyCode,
      {
        studioPilotDir,
        project_id: projectId,
        topic_slug: topicSlug,
        title,
        idea_brief: ideaBrief,
        urls,
        sources,
        claims,
        financial_values: financialValues
      },
      { repoDir: studioRepoDir }
    );

    log({
      event: 'studio.save_project_brief',
      project_id: result.project_id,
      imported_count: result.imported_count,
      has_brief_json: Boolean(result.brief_json_path)
    });

    return result;
  }

  async function handleStudioSaveScriptReview(args) {
    const projectId = sanitizeProjectId(args.project_id);
    const markdownText = typeof args.markdown_text === 'string' ? args.markdown_text : '';
    if (!markdownText.trim()) {
      throw new Error('markdown_text must be a non-empty string.');
    }
    const runPlan = args.run_plan !== false;
    const useLlm = args.use_llm === true;

    const pyCode = [
      'import json, sys',
      'from pathlib import Path',
      'from services.studio.assemble import parse_pilot_review_markdown',
      'from services.studio.director import load_storyboard_plan, review_storyboard_spec, sanitize_script_segments',
      'from services.studio.ui.workbench import resolve_project_dir, run_project_plan, save_project_script_markdown',
      'req = json.load(sys.stdin)',
      'ws_root = Path(req["studioPilotDir"]).resolve()',
      'pid = req["project_id"]',
      'md_txt = req["markdown_text"]',
      'save_res = save_project_script_markdown(ws_root, pid, md_txt)',
      'pdir = resolve_project_dir(ws_root, pid)',
      'script_path = pdir / "pilot" / "pilot_script_review.md"',
      'parsed = parse_pilot_review_markdown(script_path)',
      'out = {',
      '    "ok": True,',
      '    "project_id": pid,',
      '    "title": parsed.title,',
      '    "script_path": str(script_path),',
      '    "segments_count": save_res.get("segments_count", len(parsed.segments)),',
      '    "sections_count": save_res.get("sections_count", len(parsed.sections)),',
      '}',
      'if req.get("run_plan", True):',
      '    plan_res = run_project_plan(ws_root, pid, use_llm=bool(req.get("use_llm", False)))',
      '    sb_filename = plan_res.get("filename", "storyboard_plan.json")',
      '    sb_path = pdir / "assembly" / sb_filename',
      '    cleaned, _ = sanitize_script_segments(parsed.segments, pronunciation_hints=parsed.pronunciation_hints)',
      '    seg_texts = {s.segment_id: s.text for s in cleaned}',
      '    spec = load_storyboard_plan(sb_path)',
      '    rev = review_storyboard_spec(spec, segments_text=seg_texts)',
      '    pre = plan_res.get("preflight", {})',
      '    err_cnt = sum(1 for f in rev.findings if f.severity == "error")',
      '    warn_cnt = sum(1 for f in rev.findings if f.severity == "warn")',
      '    out.update({',
      '        "storyboard_path": str(sb_path),',
      '        "distinct_visual_kinds": rev.distinct_visual_kinds,',
      '        "preflight": {',
      '            "leaked_tags_removed": pre.get("leaked_tags_removed", 0),',
      '            "echoes_deduped": pre.get("echoes_deduped", 0),',
      '            "pronunciation_hints_loaded": pre.get("pronunciation_hints_loaded", 0),',
      '            "fixes_count": len(pre.get("fixes", [])),',
      '            "warnings_count": len(pre.get("warnings", [])),',
      '            "warnings": pre.get("warnings", [])[:10],',
      '        },',
      '        "editorial": {',
      '            "passed": rev.passed,',
      '            "error_count": err_cnt,',
      '            "warning_count": warn_cnt,',
      '            "findings": [f.model_dump(mode="json") for f in rev.findings[:20]],',
      '        },',
      '        "ready_for_render": bool(rev.passed),',
      '    })',
      'else:',
      '    out["ready_for_render"] = False',
      'print(json.dumps(out, ensure_ascii=False))'
    ].join('\n');

    const result = await runPythonJson(
      pyCode,
      {
        studioPilotDir,
        project_id: projectId,
        markdown_text: markdownText,
        run_plan: runPlan,
        use_llm: useLlm
      },
      { repoDir: studioRepoDir }
    );

    log({
      event: 'studio.save_script_review',
      project_id: projectId,
      segments_count: result.segments_count,
      ready_for_render: result.ready_for_render
    });

    return result;
  }

  async function handleStudioSaveHtmlTemplate(args) {
    const templateSlug = sanitizeTemplateSlug(args.template_slug);
    const htmlContent = typeof args.html_content === 'string' ? args.html_content : '';
    if (!htmlContent.trim()) {
      throw new Error('html_content must be a non-empty string.');
    }
    const overwrite = args.overwrite !== false;
    const targetPath = resolveTemplatePath(studioTemplatesDir, templateSlug);
    if (!overwrite && fs.existsSync(targetPath)) {
      throw new Error(`Template already exists at ${targetPath} and overwrite=false.`);
    }

    await writeFileAtomic(targetPath, htmlContent);
    const buf = Buffer.from(htmlContent, 'utf8');
    const sha256 = crypto.createHash('sha256').update(buf).digest('hex');

    const contractChecks = {
      hasStudioConfigure: /__studioConfigure\b/.test(htmlContent),
      hasStudioSeek: /__studioSeek\b/.test(htmlContent),
      hasDarkTheme: /#08111e|#0c1728|#060c14|#0b1220/i.test(htmlContent),
      hasSafeZoneHint: /reserveRightPx|reserve_right|1440|1460/i.test(htmlContent),
      hasExternalCdnScript: /<script\b[^>]*\bsrc\s*=\s*["']https?:\/\//i.test(htmlContent)
    };

    const warnings = [];
    if (!contractChecks.hasStudioConfigure) {
      warnings.push('Missing window.__studioConfigure(spec) contract hook.');
    }
    if (!contractChecks.hasStudioSeek) {
      warnings.push('Missing deterministic window.__studioSeek(tSec) contract hook.');
    }
    if (!contractChecks.hasDarkTheme) {
      warnings.push('No standard Studio Dark-Mode palette token detected (#08111E/#0C1728).');
    }
    if (!contractChecks.hasSafeZoneHint) {
      warnings.push('No Stickman right-safe-zone reference detected (reserveRightPx/1440/1460).');
    }
    if (contractChecks.hasExternalCdnScript) {
      warnings.push('External CDN <script src="http..."> detected; Studio renders must be 100% offline.');
    }

    const contractPassed =
      contractChecks.hasStudioConfigure &&
      contractChecks.hasStudioSeek &&
      !contractChecks.hasExternalCdnScript;

    log({
      event: 'studio.save_html_template',
      template_slug: templateSlug,
      bytes: buf.length,
      contract_passed: contractPassed
    });

    return {
      ok: true,
      template_slug: templateSlug,
      saved_path: targetPath,
      bytes: buf.length,
      sha256,
      contract_checks: contractChecks,
      contract_passed: contractPassed,
      warnings
    };
  }

  async function handle(name, args = {}) {
    switch (name) {
      case 'web_fetch':
        return await handleWebFetch(args);
      case 'research_fetch_sources':
        return await handleFetchSources(args);
      case 'research_save_pack':
        return await handleSavePack(args);
      case 'research_list_packs':
        return await handleListPacks(args);
      case 'studio_save_project_brief':
        return await handleStudioSaveProjectBrief(args);
      case 'studio_save_script_review':
        return await handleStudioSaveScriptReview(args);
      case 'studio_save_html_template':
        return await handleStudioSaveHtmlTemplate(args);
      default:
        throw new Error(`Unknown research tool: ${name}`);
    }
  }

  return { researchDir, studioRepoDir, studioPilotDir, studioTemplatesDir, userAgent, handle };
}
