// Covers session-to-conversation adoption & multi-announce fail-closed rules:
//   - single announced tab wins, even before URL is indexed (new chat / branch)
//   - null announce from a non-chat tab does not clear live binding
//   - 2 live announces for same provider -> fail-closed ambiguous (never guesses)
//   - pinned works even when AUTO_ADOPT=0 (fixes R5)
//   - pinned wins over multiple live announces
//   - no announce + one clearly recent verified chat -> adopt it
//   - no announce + two equally recent chats -> refuse and return candidates[]
import { startBridge, client } from './test-env.mjs';

let failures = 0;
function check(label, ok, detail = '') {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${label}${detail ? ' — ' + detail : ''}`);
  if (!ok) failures += 1;
}

const announce = (base, url, provider) => fetch(`${base}/api/activity/v1/active`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ conversationUrl: url, provider })
});

const status = base => fetch(`${base}/api/activity/v1/status`).then(r => r.json());

async function pair(base, token, url) {
  const s = client(base, token);
  await s.init('pair');
  const connect = (await s.call('activity_connect', { conversationUrl: url })).structuredContent;
  if (!connect?.verification) throw new Error(`connect failed for ${url}: ${JSON.stringify(connect)}`);
  await s.call('verify_connect', { verificationId: connect.verification.verificationId, continuous: true });
  return connect;
}

// --- instance 1: single announced tab + null announce + 2 live announces -> ambiguous ---
const env = await startBridge({ env: { ADOPT_QUIET_MS: '0', ADOPT_RECENT_MS: '600000' } });
const A = 'https://chatgpt.com/c/aaaaaaaa-1111-2222-3333-444444444444';
const B = 'https://chatgpt.com/c/bbbbbbbb-1111-2222-3333-444444444444';
const C = 'https://chatgpt.com/c/cccccccc-1111-2222-3333-444444444444';

const convA = await pair(env.base, env.token, A);
const convB = await pair(env.base, env.token, B);
check('two conversations are bound', convA.status === 'connected' && convB.status === 'connected');

// 1. Single live announce A wins
await announce(env.base, A, 'chatgpt');
const s1 = client(env.base, env.token);
await s1.init('adopt-active');
const seenA = (await s1.call('activity_connect', {})).structuredContent;
check('announced tab wins', seenA.status === 'connected' && seenA.conversationUrl === A, seenA.conversationUrl);

// 2. Null announce keeps the active tab
await announce(env.base, null, 'chatgpt');
const st = await status(env.base);
check('null announce keeps the active tab', Boolean(st.active?.chatgpt?.conversationUrl), JSON.stringify(st.active));
const s2 = client(env.base, env.token);
await s2.init('adopt-after-null');
const seenA2 = (await s2.call('activity_connect', {})).structuredContent;
check('adoption still works after null announce', seenA2.conversationUrl === A, seenA2.conversationUrl);

// 3. Second live announce B -> 2 live tabs -> fail-closed ambiguous!
await announce(env.base, B, 'chatgpt');
const sAmb = client(env.base, env.token);
await sAmb.init('adopt-ambiguous-live');
const ambConnect = (await sAmb.call('activity_connect', {})).structuredContent;
check('2 live announces refuse to guess (ambiguous-live)',
  ambConnect.status === 'waiting_for_browser' && ambConnect.reason === 'ambiguous-live' && Array.isArray(ambConnect.candidates) && ambConnect.candidates.length >= 2,
  `${ambConnect.status}/${ambConnect.reason}/cands=${ambConnect.candidates?.length}`);

// And calling a tool without identity returns conversation_routing_ambiguous + candidates
const ambTool = await sAmb.call('fs_stat', { path: 'server.mjs' });
check('ambiguous tool call fails closed with conversation_routing_ambiguous',
  ambTool.isError === true && ambTool.structuredContent?.code === 'conversation_routing_ambiguous' && Array.isArray(ambTool.structuredContent?.details?.candidates),
  ambTool.structuredContent?.code);

// 4. Pinning A overrides the 2 live announces
await fetch(`${env.base}/api/activity/v1/pin`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ conversationUrl: A, provider: 'chatgpt', pinned: true })
});
const sPinWin = client(env.base, env.token);
await sPinWin.init('pin-over-live');
const seenPin = (await sPinWin.call('activity_connect', {})).structuredContent;
check('pinned wins over 2 live announces', seenPin.status === 'connected' && seenPin.conversationUrl === A && seenPin.source === 'pinned', `${seenPin.conversationUrl}/${seenPin.source}`);
env.stop();

// --- instance 1b: single unknown announced URL binds without pair code ---
const envNew = await startBridge({ env: { ADOPT_QUIET_MS: '0', ADOPT_RECENT_MS: '600000' } });
await announce(envNew.base, C, 'chatgpt');
const s3 = client(envNew.base, envNew.token);
await s3.init('adopt-new');
const seenC = (await s3.call('activity_connect', {})).structuredContent;
check('unknown single announced URL binds without a pair code', seenC.status === 'connected' && seenC.conversationUrl === C);
check('newly announced URL starts unverified', seenC.verified === false);
const verifiedC = (await s3.call('verify_connect', {
  verificationId: seenC.verification.verificationId,
  continuous: true
})).structuredContent;
check('then verify_connect completes the binding', verifiedC.status === 'connected' && verifiedC.verified === true);
envNew.stop();

// --- instance 1c: AUTO_ADOPT=0 still honors pinned (fixes R5) ---
const envPin0 = await startBridge({ env: { AUTO_ADOPT: '0' } });
await fetch(`${envPin0.base}/api/activity/v1/quick-connect`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ conversationUrl: A, code: '5471A96D', continuous: true, pin: true })
});
const sPin0 = client(envPin0.base, envPin0.token);
await sPin0.init('pin-with-autoadopt-0');
const seenPin0 = (await sPin0.call('activity_connect', {})).structuredContent;
check('pinned works even when AUTO_ADOPT=0 (R5 fix)',
  seenPin0.status === 'connected' && seenPin0.conversationUrl === A && seenPin0.source === 'pinned',
  `${seenPin0.status}/${seenPin0.source}`);
// Unpin -> AUTO_ADOPT=0 now refuses
await fetch(`${envPin0.base}/api/activity/v1/pin`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ conversationUrl: A, provider: 'chatgpt', pinned: false })
});
const sNoPin0 = client(envPin0.base, envPin0.token);
await sNoPin0.init('unpinned-with-autoadopt-0');
const noPin0 = (await sNoPin0.call('activity_connect', {})).structuredContent;
check('unpinned fails closed when AUTO_ADOPT=0',
  noPin0.status === 'waiting_for_browser' && noPin0.reason === 'auto-adopt-disabled',
  `${noPin0.status}/${noPin0.reason}`);
envPin0.stop();

// --- instance 2: no announce, recency decides ----------------------------
const env2 = await startBridge({ env: { ADOPT_QUIET_MS: '0', ADOPT_RECENT_MS: '600000' } });
const D = 'https://chatgpt.com/c/dddddddd-1111-2222-3333-444444444444';
const E = 'https://chatgpt.com/c/eeeeeeee-1111-2222-3333-444444444444';
await pair(env2.base, env2.token, D);
await new Promise(r => setTimeout(r, 50));
await pair(env2.base, env2.token, E);
const s4 = client(env2.base, env2.token);
await s4.init('recent');
const seenE = (await s4.call('activity_connect', {})).structuredContent;
check('most recent verified chat is adopted', seenE.status === 'connected' && seenE.conversationUrl === E, seenE.conversationUrl);
env2.stop();

// --- instance 3: no announce, two chats touched together -> refuse -------
const env3 = await startBridge(); // default ADOPT_QUIET_MS = 20s
const F = 'https://chatgpt.com/c/ffffffff-1111-2222-3333-444444444444';
const G = 'https://chatgpt.com/c/99999999-1111-2222-3333-444444444444';
await pair(env3.base, env3.token, F);
await pair(env3.base, env3.token, G);
const s5 = client(env3.base, env3.token);
await s5.init('ambiguous');
const ambiguous = (await s5.call('activity_connect', {})).structuredContent;
check('ambiguous recency asks for a pair code instead of guessing',
  ambiguous.status === 'waiting_for_browser' && Boolean(ambiguous.pairCode), ambiguous.status);
env3.stop();

console.log(failures ? `FAIL (${failures})` : 'OK');
process.exit(failures ? 1 : 0);
