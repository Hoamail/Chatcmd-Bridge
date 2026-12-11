// Multi-chat stress & determinism test:
//   - 5 Gemini chats (2 Chat mode + 3 Task mode) + 3 ChatGPT chats = 8 concurrent chats
//   - Connector slot routing (/mcp/<token>/s/<slot>): 50 interleaved calls -> 0 misroutes
//   - routeKey routing across session churn (new MCP session EVERY call) -> 0 misroutes
//   - Missing slot/routeKey with >=2 live tabs -> fail-closed conversation_routing_ambiguous
//   - Task mode (continuous=false) runs 12 consecutive tool calls with ZERO checkpointWarning
//   - Concurrent per-conversation queues & agent_continuous_wait waiters isolated without deadlock
import { startBridge, client } from './test-env.mjs';

let failures = 0;
function check(label, ok, detail = '') {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${label}${detail ? ' — ' + detail : ''}`);
  if (!ok) failures += 1;
}

function slotClient(base, token, slot, userAgent = 'ChatGPT-Test') {
  const endpoint = `${base}/mcp/${token}/s/${slot}`;
  let sid = null;
  let id = 1;
  async function rpc(method, params) {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'accept': 'application/json',
        'user-agent': userAgent,
        ...(sid ? { 'mcp-session-id': sid } : {})
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: id++, method, params })
    });
    const nextSid = res.headers.get('mcp-session-id');
    if (nextSid) sid = nextSid;
    return await res.json();
  }
  return {
    init: name => rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name, version: '1' } }),
    call: async (name, args = {}) => (await rpc('tools/call', { name, arguments: args })).result
  };
}

const env = await startBridge({ env: { MAX_SESSIONS: '20', MAX_EVENTS_PER_CONV: '50' } });

// Setup 5 Gemini (2 Chat + 3 Task) + 3 ChatGPT = 8 conversations
const geminiChats = [
  { slot: 'g1', url: 'https://gemini.google.com/app/gemchat0001', continuous: true },
  { slot: 'g2', url: 'https://gemini.google.com/app/gemchat0002', continuous: true },
  { slot: 'g3', url: 'https://gemini.google.com/app/gemtask0003', continuous: false },
  { slot: 'g4', url: 'https://gemini.google.com/app/gemtask0004', continuous: false },
  { slot: 'g5', url: 'https://gemini.google.com/app/gemtask0005', continuous: false }
];
const chatgptChats = [
  { slot: 'c1', url: 'https://chatgpt.com/c/11111111-1111-1111-1111-111111111111', continuous: true },
  { slot: 'c2', url: 'https://chatgpt.com/c/22222222-2222-2222-2222-222222222222', continuous: true },
  { slot: 'c3', url: 'https://chatgpt.com/c/33333333-3333-3333-3333-333333333333', continuous: false }
];
const allChats = [...geminiChats, ...chatgptChats];

// Assign slots & quick-connect all 8 chats, and announce all 8 as live
for (const c of allChats) {
  const res = await fetch(`${env.base}/api/activity/v1/slot`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ slot: c.slot, conversationUrl: c.url, continuous: c.continuous })
  }).then(r => r.json());
  c.id = res.conversationId;
  c.routeKey = res.routeKey;
  await fetch(`${env.base}/api/activity/v1/active`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ conversationUrl: c.url })
  });
}
check('all 8 chats assigned slots & routeKeys', allChats.every(c => c.id && c.routeKey && c.routeKey.length === 12));

// 1. 50 interleaved calls via slot paths on 2 ChatGPT sessions -> 0 misroutes
const sc1 = slotClient(env.base, env.token, 'c1');
const sc2 = slotClient(env.base, env.token, 'c2');
await sc1.init('slot-c1');
await sc2.init('slot-c2');
let slotMisroutes = 0;
for (let i = 0; i < 25; i++) {
  const r1 = (await sc1.call('fs_stat', { path: 'server.mjs' })).structuredContent;
  const r2 = (await sc2.call('fs_stat', { path: 'server.mjs' })).structuredContent;
  if (r1.routeKey !== chatgptChats[0].routeKey) slotMisroutes++;
  if (r2.routeKey !== chatgptChats[1].routeKey) slotMisroutes++;
}
check('50 interleaved slot-path calls -> 0 misroutes', slotMisroutes === 0, `misroutes=${slotMisroutes}`);

// 2. routeKey routing across session churn (fresh MCP session on EVERY call across all 8 chats)
let churnMisroutes = 0;
for (let round = 0; round < 3; round++) {
  for (const c of allChats) {
    const fresh = client(env.base, env.token);
    await fresh.init(`churn-${c.slot}-${round}`);
    const res = await fresh.call('fs_stat', { path: 'server.mjs', routeKey: c.routeKey }); const out = res.structuredContent || JSON.parse(res.content[0].text);
    if (out.routeKey !== c.routeKey || out.continuousInteraction?.enabled !== c.continuous) {
      churnMisroutes++;
    }
  }
}
check('24 session-churn calls via routeKey across 8 chats (Chat+Task mix) -> 0 misroutes', churnMisroutes === 0, `misroutes=${churnMisroutes}`);

// 3. Call without slot or routeKey when 5 Gemini + 3 ChatGPT live -> fail-closed ambiguous
const unrouted = client(env.base, env.token);
await unrouted.init('unrouted');
const ambRes = await unrouted.call('fs_stat', { path: 'server.mjs' });
check('unrouted call with >=2 live tabs fails closed (conversation_routing_ambiguous)',
  ambRes.isError === true && ambRes.structuredContent?.code === 'conversation_routing_ambiguous',
  ambRes.structuredContent?.code);

// 4. Task mode (Gemini Task g3, continuous=false) runs 12 consecutive tool calls with ZERO checkpointWarning
const sgTask = slotClient(env.base, env.token, 'g3', 'Google');
await sgTask.init('gemini-task');
let taskWarnings = 0;
for (let i = 1; i <= 12; i++) {
  const r = await sgTask.call('fs_stat', { path: 'server.mjs' });
  const parsed = JSON.parse(r.content[0].text);
  if (parsed.checkpointWarning) taskWarnings++;
}
check('Task mode (continuous=false) has ZERO checkpointWarning across 12 consecutive calls', taskWarnings === 0, `warnings=${taskWarnings}`);

// 5. Chat mode (Gemini Chat g1, continuous=true) still emits checkpointWarning at call #8
const sgChat = slotClient(env.base, env.token, 'g1', 'Google');
await sgChat.init('gemini-chat');
let chatWarningAt8 = false;
for (let i = 1; i <= 8; i++) {
  const r = await sgChat.call('fs_stat', { path: 'server.mjs' });
  const parsed = JSON.parse(r.content[0].text);
  if (i === 8 && parsed.checkpointWarning) chatWarningAt8 = true;
}
check('Chat mode (continuous=true) still emits checkpointWarning at call #8', chatWarningAt8);

// 6. Parallel isolated continuous waiters on g1, g2, c1, c2 -> no cross-talk, no deadlock
const waitTargets = [geminiChats[0], geminiChats[1], chatgptChats[0], chatgptChats[1]];
const waitPromises = waitTargets.map(async c => {
  const sc = slotClient(env.base, env.token, c.slot);
  await sc.init(`wait-${c.slot}`);
  return sc.call('agent_continuous_wait', { timeoutMs: 30000 });
});
await new Promise(r => setTimeout(r, 150));
for (const c of waitTargets) {
  await fetch(`${env.base}/api/activity/v1/conversations/${c.id}/immediate`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ content: `hello-${c.slot}` })
  });
}
const waitResults = await Promise.all(waitPromises);
let waitCrossTalk = 0;
waitResults.forEach((res, idx) => {
  const body = res.structuredContent || JSON.parse(res.content[0].text); const msgs = body?.immediateMessages || [];
  if (msgs.length !== 1 || msgs[0].content !== `hello-${waitTargets[idx].slot}`) waitCrossTalk++;
});
check('4 parallel continuous waiters receive exact per-conversation messages (0 cross-talk)', waitCrossTalk === 0, `crossTalk=${waitCrossTalk}`);

// 6b. Stale mcp-session-id (after server restart / power outage) auto-resurrects instead of "Session ID is required"
const staleRes = await fetch(`${env.base}/mcp/${env.token}/s/g3`, {
  method: 'POST',
  headers: {
    'content-type': 'application/json',
    'accept': 'application/json',
    'user-agent': 'Google',
    'mcp-session-id': 'deadbeef-0000-4000-8000-000000000001'
  },
  body: JSON.stringify({ jsonrpc: '2.0', id: 99, method: 'tools/call', params: { name: 'fs_stat', arguments: { path: 'server.mjs' } } })
}).then(r => r.json());
const staleParsed = staleRes.result?.content?.[0]?.text ? JSON.parse(staleRes.result.content[0].text) : null;
check('stale sessionId auto-resurrects after restart/power outage (no Session ID is required)',
  !staleRes.error && staleParsed?.routeKey === geminiChats[2].routeKey,
  staleRes.error ? staleRes.error.message : staleParsed?.routeKey);

// 7. LRU session cap (MAX_SESSIONS=20)
const st = await fetch(`${env.base}/api/activity/v1/status`).then(r => r.json());
check('LRU session cap respected (<= 20)', st.sessions <= 20, `sessions=${st.sessions}`);

env.stop();
console.log(failures ? `FAIL (${failures})` : 'OK');
process.exit(failures ? 1 : 0);
