const DEFAULT_PROBE_TIMEOUT_MS = 5000;
// Cloudflare returns 525/526/522/524/530 when an upstream Tailscale Funnel node is offline.
const RETRYABLE_STATUSES = new Set([502, 503, 504, 520, 521, 522, 523, 524, 525, 526, 530]);

// Per-isolate cache: remembers which OS was last online so warm requests hit it first.
let cachedActive = null; // "linux" | "windows" | null
let cachedAt = 0;
const CACHE_TTL_MS = 10 * 60_000;

function getUpstreams(env) {
  return [
    { name: "linux", origin: (env.LINUX_ORIGIN || "").replace(/\/+$/, "") },
    { name: "windows", origin: (env.WINDOWS_ORIGIN || "").replace(/\/+$/, "") },
  ].filter((u) => u.origin.startsWith("https://") || u.origin.startsWith("http://"));
}

async function probeUpstream(upstream, timeoutMs) {
  const started = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error("probe_timeout")), timeoutMs);
  try {
    const res = await fetch(`${upstream.origin}/api/activity/v1/status`, {
      method: "GET",
      headers: { accept: "application/json" },
      signal: controller.signal,
    });
    clearTimeout(timer);
    const ms = Date.now() - started;
    if (res.ok) {
      let body = null;
      try { body = await res.json(); } catch {}
      return {
        name: upstream.name,
        origin: upstream.origin,
        online: true,
        status: res.status,
        latencyMs: ms,
        platform: body?.keepAwake?.platform || upstream.name,
      };
    }
    try { await res.body?.cancel(); } catch {}
    return { name: upstream.name, origin: upstream.origin, online: false, status: res.status, latencyMs: ms };
  } catch (err) {
    clearTimeout(timer);
    return {
      name: upstream.name,
      origin: upstream.origin,
      online: false,
      latencyMs: Date.now() - started,
      error: err?.name === "AbortError" ? "timeout" : String(err?.message || err),
    };
  }
}

function buildUpstreamHeaders(reqHeaders) {
  const h = new Headers();
  for (const [k, v] of reqHeaders.entries()) {
    const lk = k.toLowerCase();
    if (
      lk === "host" ||
      lk === "content-length" ||
      lk === "connection" ||
      lk === "cf-connecting-ip" ||
      lk === "cf-ray" ||
      lk === "cf-visitor"
    ) {
      continue;
    }
    h.set(k, v);
  }
  return h;
}

function jsonResponse(obj, status = 200) {
  return new Response(JSON.stringify(obj, null, 2), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "access-control-allow-origin": "*",
    },
  });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const upstreams = getUpstreams(env);

    if (upstreams.length === 0) {
      return jsonResponse({ ok: false, error: "No upstreams configured" }, 500);
    }

    if (request.method === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers: {
          "access-control-allow-origin": "*",
          "access-control-allow-methods": "GET,POST,PUT,DELETE,OPTIONS",
          "access-control-allow-headers":
            "content-type, mcp-session-id, accept, last-event-id, authorization",
          "access-control-expose-headers": "mcp-session-id, x-chatcmd-upstream",
        },
      });
    }

    if (url.pathname === "/" || url.pathname === "/_router/health" || url.pathname === "/health") {
      const results = await Promise.all(upstreams.map((u) => probeUpstream(u, DEFAULT_PROBE_TIMEOUT_MS)));
      const online = results.find((r) => r.online);
      if (online) {
        cachedActive = online.name;
        cachedAt = Date.now();
      }
      return jsonResponse(
        { ok: Boolean(online), active: online ? online.name : "none", cachedActive, upstreams: results },
        online ? 200 : 503
      );
    }

    // No OAuth: return 404 immediately at edge so Gemini skips OAuth discovery in 0ms.
    if (url.pathname.startsWith("/.well-known/")) {
      return new Response("Not Found", {
        status: 404,
        headers: { "access-control-allow-origin": "*" },
      });
    }

    if (!url.pathname.startsWith("/mcp/")) {
      return jsonResponse({ ok: false, error: "Not found" }, 404);
    }

    const hasBody = !["GET", "HEAD"].includes(request.method.toUpperCase());
    const bodyBuf = hasBody ? await request.arrayBuffer() : undefined;
    const reqHeaders = buildUpstreamHeaders(request.headers);

    // Try cached active OS first (0 probe overhead); on 525/5xx/network error, immediately failover.
    let ordered = upstreams;
    if (cachedActive && Date.now() - cachedAt < CACHE_TTL_MS) {
      const primary = upstreams.find((u) => u.name === cachedActive);
      if (primary) ordered = [primary, ...upstreams.filter((u) => u.name !== cachedActive)];
    }

    const errors = [];
    for (const upstream of ordered) {
      const targetUrl = `${upstream.origin}${url.pathname}${url.search}`;
      try {
        const res = await fetch(targetUrl, {
          method: request.method,
          headers: reqHeaders,
          body: bodyBuf,
          redirect: "manual",
        });
        if (RETRYABLE_STATUSES.has(res.status)) {
          try { await res.body?.cancel(); } catch {}
          errors.push({ upstream: upstream.name, status: res.status });
          continue;
        }
        cachedActive = upstream.name;
        cachedAt = Date.now();
        const outHeaders = new Headers(res.headers);
        outHeaders.set("X-ChatCMD-Upstream", upstream.name);
        return new Response(res.body, {
          status: res.status,
          statusText: res.statusText,
          headers: outHeaders,
        });
      } catch (err) {
        errors.push({ upstream: upstream.name, error: String(err?.message || err) });
      }
    }

    cachedActive = null;
    cachedAt = 0;
    return jsonResponse(
      { ok: false, error: "Both Linux and Windows ChatCMD bridges are offline", details: errors },
      503
    );
  },
};
