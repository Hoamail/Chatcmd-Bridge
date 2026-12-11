// CUA Driver bridge.
//
// The original app does exactly this: it keeps `cua-driver` as a persistent MCP
// stdio child and re-exposes it through four tools — cua_tools_list,
// cua_tool_schema, cua_inspect (read-only) and cua_act (mutating). The driver
// owns input injection, UIA/AX trees, CDP and permissions; the host owns
// ownership, policy and serialization. We keep the same split.
//
// Verified against the bundled driver: `cua-driver.exe mcp` answers
// initialize + tools/list with 63 tools, every one carrying an inputSchema.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_BIN = process.platform === 'linux'
  ? path.resolve(HERE, 'cua-driver-linux.py')
  : path.resolve(process.cwd(), 'runtime', 'cua', 'cua-driver.exe');

export function cuaBinPath() {
  const linuxCandidates = process.platform === 'linux'
    ? [
        path.resolve(HERE, 'cua-driver-linux.py'),
        path.resolve(process.cwd(), 'cua-driver-linux.py')
      ]
    : [];
  const candidates = [
    process.env.CUA_DRIVER_BIN,
    ...linuxCandidates,
    path.resolve(process.cwd(), 'runtime', 'cua', 'cua-driver.exe'),
    path.resolve(process.cwd(), '..', '..', 'runtime', 'cua', 'cua-driver.exe'),
    path.resolve(process.cwd(), '..', 'runtime', 'cua', 'cua-driver.exe'),
    DEFAULT_BIN
  ].filter(Boolean);
  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate)) return candidate;
    } catch {}
  }
  return null;
}

export class CuaError extends Error {
  constructor(code, message, details) {
    super(message);
    this.code = code;
    this.details = details;
  }
}

export function createCuaClient({ binPath, log = () => {}, callTimeoutMs = 180000 } = {}) {
  const bin = binPath || cuaBinPath();
  let child = null;
  let buffer = '';
  let seq = 0;
  let ready = null;
  let catalog = null;
  const pending = new Map();

  const alive = () => Boolean(child && child.exitCode === null && !child.killed);

  function settleAll(code, message) {
    for (const [, entry] of pending) {
      clearTimeout(entry.timer);
      entry.reject(new CuaError(code, message));
    }
    pending.clear();
  }

  function onLine(line) {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg;
    try {
      msg = JSON.parse(trimmed);
    } catch {
      log({ event: 'cua.badline', preview: trimmed.slice(0, 200) });
      return;
    }
    if (msg.id == null) {
      // Driver notifications (progress, logging) carry no id.
      log({ event: 'cua.notification', method: msg.method });
      return;
    }
    const entry = pending.get(msg.id);
    if (!entry) return;
    pending.delete(msg.id);
    clearTimeout(entry.timer);
    if (msg.error) {
      entry.reject(new CuaError('cua_rpc_error', msg.error.message || 'driver rpc error', msg.error));
    } else {
      entry.resolve(msg.result);
    }
  }

  function request(method, params, timeoutMs = callTimeoutMs) {
    if (!alive()) throw new CuaError('cua_disconnected', 'CUA driver is not running');
    const id = ++seq;
    const payload = JSON.stringify({ jsonrpc: '2.0', id, method, params });
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new CuaError('cua_timeout', `driver did not answer ${method} within ${timeoutMs}ms`));
      }, timeoutMs);
      timer.unref?.();
      pending.set(id, { resolve, reject, timer });
      try {
        child.stdin.write(payload + '\n');
      } catch (error) {
        pending.delete(id);
        clearTimeout(timer);
        reject(new CuaError('cua_disconnected', String(error.message || error)));
      }
    });
  }

  function notify(method, params) {
    if (!alive()) return;
    try {
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n');
    } catch {}
  }

  async function start() {
    if (!bin) throw new CuaError('cua_native_missing', 'cua-driver executable not found; set CUA_DRIVER_BIN');
    if (alive()) return;
    child = spawn(bin, ['mcp'], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });

    child.stdout.on('data', chunk => {
      buffer += chunk.toString('utf8');
      for (;;) {
        const nl = buffer.indexOf('\n');
        if (nl < 0) break;
        const line = buffer.slice(0, nl);
        buffer = buffer.slice(nl + 1);
        onLine(line);
      }
    });
    child.stderr.on('data', chunk => {
      log({ event: 'cua.stderr', text: chunk.toString('utf8').slice(0, 400) });
    });
    child.on('exit', code => {
      log({ event: 'cua.exit', code });
      child = null;
      ready = null;
      catalog = null;
      settleAll('cua_disconnected', 'CUA driver exited');
    });

    const init = await request(
      'initialize',
      { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'chatcmd-bridge', version: '0.3.0' } },
      30000
    );
    notify('notifications/initialized', {});
    log({ event: 'cua.ready', server: init?.serverInfo?.name, version: init?.serverInfo?.version });
  }

  async function ensure() {
    if (!ready) {
      ready = start().catch(error => {
        ready = null;
        throw error;
      });
    }
    return ready;
  }

  async function tools() {
    await ensure();
    if (catalog) return catalog;
    const result = await request('tools/list', {});
    catalog = (result?.tools || []).map(tool => ({
      name: tool.name,
      description: tool.description,
      kind: tool.annotations?.readOnlyHint ? 'inspect' : 'act',
      risk: tool.risk?.class || null,
      inputSchema: tool.inputSchema,
      outputSchema: tool.outputSchema,
      annotations: tool.annotations,
      capabilities: tool.capabilities
    }));
    log({ event: 'cua.catalog', count: catalog.length });
    return catalog;
  }

  async function find(name) {
    const list = await tools();
    return list.find(tool => tool.name === name) || null;
  }

  /**
   * Forward one driver call. Returns the raw MCP result so image blocks survive.
   */
  async function call(name, args, { timeoutMs } = {}) {
    await ensure();
    const tool = await find(name);
    if (!tool) throw new CuaError('cua_protocol_error', `driver does not advertise tool "${name}"`);
    return request('tools/call', { name, arguments: args || {} }, timeoutMs || callTimeoutMs);
  }

  async function close() {
    if (!child) return;
    try {
      child.stdin.end();
      child.kill();
    } catch {}
    child = null;
    ready = null;
    catalog = null;
  }

  return {
    bin,
    available: Boolean(bin),
    ensure,
    tools,
    find,
    call,
    close,
    get running() {
      return alive();
    }
  };
}
