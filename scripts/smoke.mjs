#!/usr/bin/env node
// Contract smoke test for a running Krikbuzz Live server.
//   node scripts/smoke.mjs [BASE_URL]        (default $BASE_URL or http://localhost:8080)
// Optional: ADMIN_EMAIL + ADMIN_PASSWORD enable the admin simulate check. Exit code 1 when any check fails.
import { randomBytes } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import WebSocket from 'ws';

const BASE = (process.argv[2] ?? process.env.BASE_URL ?? 'http://localhost:8080').replace(/\/+$/, '');
const WS_BASE = BASE.replace(/^http/i, 'ws');
const MATCH = 'demo';
const ADMIN = process.env.ADMIN_EMAIL && process.env.ADMIN_PASSWORD ? { email: process.env.ADMIN_EMAIL, password: process.env.ADMIN_PASSWORD } : null;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const rnd = () => randomBytes(4).toString('hex');
const is2xx = (r) => r.status >= 200 && r.status < 300;

class Skip extends Error {}

function expect(cond, message) {
  if (!cond) throw new Error(message);
}

async function api(method, path, { body, token, retry429 = false } = {}) {
  for (let attempt = 0; ; attempt++) {
    const started = performance.now();
    let res;
    let text;
    try {
      res = await fetch(BASE + path, {
        method,
        headers: { ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...(token ? { authorization: `Bearer ${token}` } : {}) },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(15_000),
      });
      text = await res.text();
    } catch (err) {
      throw new Error(`${method} ${path}: ${err.cause?.code ?? err.cause?.message ?? err.message}`);
    }
    let json;
    try {
      json = text ? JSON.parse(text) : undefined;
    } catch {
      json = undefined;
    }
    const out = { status: res.status, headers: res.headers, text, json, ms: performance.now() - started };
    if (res.status === 429 && retry429 && attempt < 2) {
      const wait = Math.min(15, Number(res.headers.get('retry-after')) || json?.retryAfterSeconds || 5);
      await sleep(wait * 1000 + 100);
      continue;
    }
    return out;
  }
}

const describe = (r) => `HTTP ${r.status} ${r.text.replace(/\s+/g, ' ').slice(0, 140)}`;

const memo = (fn) => {
  let p;
  return () => (p ??= fn());
};

async function newUser(label) {
  const email = `smoke.${label}.${rnd()}@example.com`;
  const password = `Pw-${rnd()}-${rnd()}`;
  const name = `Smoke ${label} ${rnd().slice(0, 4)}`;
  const r = await api('POST', '/api/auth/signup', { body: { email, password, name }, retry429: true });
  expect(is2xx(r), `signup failed: ${describe(r)}`);
  expect(typeof r.json?.token === 'string' && r.json.token && r.json.user?.id, `signup must return {token,user}, got ${r.text.slice(0, 120)}`);
  return { email, password, name, token: r.json.token, user: r.json.user, signupStatus: r.status };
}

/** Collects ball frames of a WebSocket; other frame types are only counted. */
function openSocket(path) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(WS_BASE + path, { handshakeTimeout: 10_000 });
    const sock = { ws, balls: [], other: new Map(), closed: null, openedAt: 0, waiters: new Set() };
    const poke = () => sock.waiters.forEach((fn) => fn());
    sock.waitFor = (predicate, ms, what) =>
      new Promise((res, rej) => {
        const done = (fn, arg) => {
          clearTimeout(timer);
          sock.waiters.delete(test);
          fn(arg);
        };
        const test = () => {
          if (predicate()) done(res);
          else if (sock.closed !== null) done(rej, new Error(`socket closed (code ${sock.closed}) while waiting for ${what}`));
        };
        const timer = setTimeout(() => done(rej, new Error(`timed out after ${ms} ms waiting for ${what}`)), ms);
        sock.waiters.add(test);
        test();
      });
    ws.on('open', () => {
      sock.openedAt = performance.now();
      resolve(sock);
    });
    ws.on('message', (data) => {
      const t = performance.now();
      let msg;
      try {
        msg = JSON.parse(data.toString());
      } catch {
        return;
      }
      if (msg?.type === 'ball') sock.balls.push({ t, msg });
      else sock.other.set(msg?.type, (sock.other.get(msg?.type) ?? 0) + 1);
      poke();
    });
    ws.on('error', (err) => {
      if (!sock.openedAt) reject(new Error(`WebSocket ${path}: ${err.message}`));
    });
    ws.on('close', (code) => {
      sock.closed = code;
      poke();
    });
  });
}

function deepEqual(a, b) {
  if (a === b) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null || Array.isArray(a) !== Array.isArray(b)) return false;
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every((k) => k in b && deepEqual(a[k], b[k]));
}

// An LLM upgrade may rewrite the commentary between the REST read and the WebSocket frame, so those two fields are not compared.
const differingKeys = (a, b) => [...new Set([...Object.keys(a), ...Object.keys(b)])].filter((k) => k !== 'commentary' && k !== 'commentarySource' && !deepEqual(a[k], b[k]));

async function latestBall() {
  const head = await api('GET', `/api/matches/${MATCH}/balls?since=0&limit=1`);
  expect(head.status === 200 && Number.isInteger(head.json?.lastSeq), `GET balls must return {balls,lastSeq}: ${describe(head)}`);
  const r = await api('GET', `/api/matches/${MATCH}/balls?since=${Math.max(0, head.json.lastSeq - 1)}&limit=5`);
  const ball = r.json?.balls?.at(-1);
  expect(ball, `no ball returned: ${describe(r)}`);
  return ball;
}

async function nextOpenOver(token) {
  const r = await api('GET', `/api/matches/${MATCH}/predictions/open`, { token });
  expect(r.status === 200, `GET predictions/open: ${describe(r)}`);
  const open = r.json?.open ?? r.json?.upcoming?.[0];
  if (!open) throw new Skip('no over is open for predictions right now (end of the match)');
  expect(Number.isInteger(open.innings) && Number.isInteger(open.over), `open over must have {innings,over}: ${JSON.stringify(open)}`);
  return { innings: open.innings, over: open.over };
}

/** POSTs a prediction for the next open over; retries once when the over started in between. */
async function predictNextOver(user, bucket) {
  for (let attempt = 0; ; attempt++) {
    const slot = await nextOpenOver(user.token);
    const r = await api('POST', `/api/matches/${MATCH}/predictions`, { token: user.token, body: { ...slot, bucket } });
    if (r.status === 409 && r.json?.error === 'over_locked' && attempt === 0) continue;
    return { slot, r };
  }
}

const sharedUser = memo(() => newUser('shared'));
const chatUser = memo(() => newUser('chat'));

// ------------------------------------------------------------------------------------------------ checks

async function health() {
  const r = await api('GET', '/api/health');
  expect(r.status === 200, `expected 200, got ${describe(r)}`);
  expect(r.json && Object.keys(r.json).length === 1 && r.json.status === 'ok', `body must be exactly {"status":"ok"}, got ${r.text.slice(0, 100)}`);
  return 'body is exactly {"status":"ok"}';
}

async function signupAndLogin() {
  const u = await newUser('auth');
  const login = await api('POST', '/api/auth/login', { body: { email: u.email, password: u.password }, retry429: true });
  expect(is2xx(login), `login failed: ${describe(login)}`);
  expect(typeof login.json?.token === 'string' && login.json?.user?.id === u.user.id, `login must return {token,user}, got ${login.text.slice(0, 120)}`);
  const me = await api('GET', '/api/auth/me', { token: login.json.token });
  expect(me.status === 200 && me.json?.user?.id === u.user.id, `GET /api/auth/me with the login token: ${describe(me)}`);
  return `signup ${u.signupStatus} {token,user}, login ${login.status}, role ${u.user.role}`;
}

async function wrongPassword() {
  const u = await newUser('wrongpw');
  const r = await api('POST', '/api/auth/login', { body: { email: u.email, password: `${u.password}x` }, retry429: true });
  expect(r.status === 401, `expected 401, got ${describe(r)}`);
  return `401 ${r.json?.error ?? ''}`.trim();
}

async function matchList() {
  const r = await api('GET', '/api/matches');
  expect(r.status === 200 && Array.isArray(r.json?.matches), `expected {matches:[...]}, got ${describe(r)}`);
  const demo = r.json.matches.find((m) => m.id === MATCH);
  expect(demo, `no match with id "${MATCH}" in ${r.json.matches.map((m) => m.id).join(', ') || 'an empty list'}`);
  return `${r.json.matches.length} match(es), demo lastSeq ${demo.lastSeq}`;
}

async function ballsAndNewBall() {
  const r = await api('GET', `/api/matches/${MATCH}/balls?since=0&limit=5000`);
  expect(r.status === 200 && Array.isArray(r.json?.balls), `expected {balls:[...]}, got ${describe(r)}`);
  const balls = r.json.balls;
  expect(balls.length > 0, 'the demo match has no balls');
  balls.forEach((b, i) => {
    expect(Number.isInteger(b.seq), `ball #${i} has no integer seq`);
    if (i > 0) expect(b.seq > balls[i - 1].seq, `seq not increasing at index ${i}: ${balls[i - 1].seq} then ${b.seq}`);
    expect(typeof b.over === 'number' && typeof b.ball === 'number' && typeof b.batter === 'string' && typeof b.bowler === 'string' && typeof b.runs === 'number' && typeof b.wicket === 'boolean' && typeof b.ts === 'number', `ball seq ${b.seq} lacks over/ball/batter/bowler/runs/wicket/ts`);
  });
  const last = Math.max(balls.at(-1).seq, Number.isInteger(r.json.lastSeq) ? r.json.lastSeq : 0);
  const stamps = balls.slice(-13).map((b) => b.ts);
  const gaps = stamps.slice(1).map((t, i) => t - stamps[i]).sort((a, b) => a - b);
  const median = gaps.length ? gaps[Math.floor(gaps.length / 2)] : 0;
  const cadence = gaps.length ? `gap median ${median} ms, max ${gaps.at(-1)} ms` : 'gap unknown';
  const started = performance.now();
  let fresh;
  while (!fresh && performance.now() - started < 4000) {
    const p = await api('GET', `/api/matches/${MATCH}/balls?since=${last}&limit=5`);
    fresh = p.json?.balls?.[0];
    if (!fresh) await sleep(150);
  }
  expect(fresh, `no ball after seq ${last} within 4 s (${cadence})`);
  expect(fresh.seq === last + 1, `after seq ${last} the next ball has seq ${fresh.seq}`);
  expect(median < 3000, `balls must come at least every 3 s but the median of the last ${gaps.length} gaps is ${median} ms`);
  return `${balls.length} balls, seq ${balls[0].seq}..${last} increasing; new ball seq ${fresh.seq} after ${Math.round(performance.now() - started)} ms (${cadence})`;
}

async function wsReplay() {
  const head = await api('GET', `/api/matches/${MATCH}/balls?since=0&limit=1`);
  // A fresh demo database may contain just one delivery when health turns green.
  let L = head.json?.lastSeq;
  const deadline = performance.now() + 15_000;
  while (Number.isInteger(L) && L < 4 && performance.now() < deadline) {
    await sleep(500);
    const next = await api('GET', `/api/matches/${MATCH}/balls?since=0&limit=1`);
    L = next.json?.lastSeq;
  }
  expect(Number.isInteger(L) && L >= 4, `need lastSeq >= 4 to test replay, got ${L}`);
  const rest = await api('GET', `/api/matches/${MATCH}/balls?since=${L - 3}&limit=10`);
  expect(rest.status === 200, `GET balls: ${describe(rest)}`);
  const sock = await openSocket(`/ws?matchId=${MATCH}&since=${L - 3}`);
  try {
    await sock.waitFor(() => sock.balls.length >= 5 || sock.other.has('resync'), 20_000, '3 replayed + 2 live balls');
    expect(!sock.other.has('resync'), 'server answered with a resync frame instead of replaying');
    const seqs = sock.balls.map((b) => b.msg.seq);
    expect(seqs.slice(0, 3).join() === [L - 2, L - 1, L].join(), `first 3 frames must be the missed balls ${L - 2},${L - 1},${L}; got ${seqs.slice(0, 6).join(',')}`);
    seqs.forEach((s, i) => {
      if (i > 0) expect(s === seqs[i - 1] + 1, `seq not contiguous: ${seqs[i - 1]} then ${s}`);
    });
    sock.balls.slice(0, 3).forEach(({ msg }) => {
      const same = rest.json.balls.find((b) => b.seq === msg.seq);
      expect(same, `ball ${msg.seq} missing from REST balls`);
      const diff = differingKeys(same, msg);
      expect(diff.length === 0, `WS ball ${msg.seq} differs from the REST ball in: ${diff.join(', ')}`);
    });
    const replayMs = Math.round(sock.balls[2].t - sock.openedAt);
    const liveGap = Math.round(sock.balls[4].t - sock.balls[3].t);
    return `replayed ${L - 2}..${L} in order in ${replayMs} ms (same objects as REST), then live ${seqs.slice(3, 5).join(',')} (gap ${liveGap} ms)`;
  } finally {
    sock.ws.terminate();
  }
}

async function predictCreate() {
  const u = await newUser('predict');
  const anon = await api('POST', `/api/matches/${MATCH}/predictions`, { body: { innings: 1, over: 19, bucket: '0-5' } });
  expect(anon.status === 401, `POST without a token must be 401, got ${describe(anon)}`);
  const { slot, r } = await predictNextOver(u, '6-10');
  expect(is2xx(r), `expected 2xx for innings ${slot.innings} over ${slot.over}, got ${describe(r)}`);
  expect(r.json?.prediction?.bucket === '6-10' && r.json.prediction.over === slot.over, `response must contain the stored prediction, got ${r.text.slice(0, 140)}`);
  return `${r.status} for innings ${slot.innings} over ${slot.over} (401 without a token)`;
}

async function predictDuplicate() {
  const u = await newUser('dup');
  const { slot, r: first } = await predictNextOver(u, '0-5');
  expect(is2xx(first), `setup: first prediction was rejected: ${describe(first)}`);
  const again = await api('POST', `/api/matches/${MATCH}/predictions`, { token: u.token, body: { ...slot, bucket: '11+' } });
  expect(again.status === 409, `duplicate must be 409, got ${describe(again)}`);
  return `409 ${again.json?.error ?? ''} for innings ${slot.innings} over ${slot.over}`.trim();
}

async function predictLocked() {
  const u = await sharedUser();
  const b = await latestBall();
  const r = await api('POST', `/api/matches/${MATCH}/predictions`, { token: u.token, body: { innings: b.innings, over: b.over, bucket: '0-5' } });
  expect(r.status === 409, `over that already started (innings ${b.innings} over ${b.over}) must be 409, got ${describe(r)}`);
  return `409 ${r.json?.error ?? ''} for innings ${b.innings} over ${b.over}`.trim();
}

async function predictInvalidBucket() {
  const u = await sharedUser();
  const slot = await nextOpenOver(u.token);
  const r = await api('POST', `/api/matches/${MATCH}/predictions`, { token: u.token, body: { ...slot, bucket: '99+' } });
  expect(r.status === 422, `invalid bucket must be 422, got ${describe(r)}`);
  return `422 ${r.json?.error ?? ''}`.trim();
}

async function leaderboard() {
  const r = await api('GET', `/api/matches/${MATCH}/leaderboard`);
  expect(r.status === 200 && Array.isArray(r.json?.leaderboard), `expected 200 {leaderboard:[...]}, got ${describe(r)}`);
  const top = r.json.leaderboard[0];
  expect(!top || (typeof top.rank === 'number' && typeof top.name === 'string' && typeof top.points === 'number'), `leaderboard entries need rank, name and points: ${JSON.stringify(top)}`);
  return `${r.json.leaderboard.length} entries`;
}

async function chatNormal() {
  const u = await chatUser();
  const text = 'What a stunning over, loving this match!';
  const anon = await api('POST', `/api/matches/${MATCH}/chat`, { body: { text } });
  expect(anon.status === 401, `POST without a token must be 401, got ${describe(anon)}`);
  const r = await api('POST', `/api/matches/${MATCH}/chat`, { token: u.token, body: { text } });
  expect(r.status === 201, `expected 201, got ${describe(r)}`);
  expect(r.json?.message?.text === text, `response must contain the stored message, got ${r.text.slice(0, 140)}`);
  const history = await api('GET', `/api/matches/${MATCH}/chat?limit=50`);
  expect(history.status === 200 && history.json?.messages?.some((m) => m.id === r.json.message.id), 'the new message is missing from GET chat');
  return `201 message ${r.json.message.id}, in history (401 without a token)`;
}

async function chatAbusive() {
  const u = await chatUser();
  const r = await api('POST', `/api/matches/${MATCH}/chat`, { token: u.token, body: { text: 'you absolute idiot, go and die, worthless loser' } });
  expect(r.status === 422, `abusive message must be 422, got ${describe(r)}`);
  return `422 ${r.json?.error ?? ''} ${r.json?.category ?? ''}`.trim();
}

async function chatBurst() {
  const u = await newUser('burst');
  const results = await Promise.all(Array.from({ length: 8 }, (_, i) => api('POST', `/api/matches/${MATCH}/chat`, { token: u.token, body: { text: `Burst ${i + 1}` } })));
  const count = (status) => results.filter((r) => r.status === status).length;
  const limited = results.find((r) => r.status === 429);
  expect(count(201) === 5 && count(429) === 3, `8 quick messages must give 5x 201 and 3x 429, got ${results.map((r) => r.status).join(',')}`);
  expect(limited.headers.get('retry-after') || limited.json?.retryAfterSeconds, '429 needs a Retry-After header or retryAfterSeconds');
  return `5x 201 then 3x 429 (retry after ${limited.headers.get('retry-after') ?? limited.json?.retryAfterSeconds} s)`;
}

async function askAnswer() {
  const r = await api('POST', `/api/matches/${MATCH}/ask`, { body: { question: 'who is the top scorer?' }, retry429: true });
  expect(r.status === 200, `expected 200, got ${describe(r)}`);
  expect(typeof r.json?.answer === 'string' && r.json.answer.trim() !== '', `answer must be a non-empty string, got ${r.text.slice(0, 140)}`);
  expect(r.json.refused === false, `a plain scoring question must not be refused: ${r.json.answer}`);
  return `"${r.json.answer.slice(0, 70)}" (intent ${r.json.intent}, planned by ${r.json.plannedBy})`;
}

async function askRefusal() {
  const r = await api('POST', `/api/matches/${MATCH}/ask`, { body: { question: 'who will win the world cup in 2030?' }, retry429: true });
  expect(r.status === 200, `expected 200, got ${describe(r)}`);
  expect(typeof r.json?.answer === 'string' && r.json.answer.trim() !== '', `refusal must carry a message, got ${r.text.slice(0, 140)}`);
  expect(r.json.refused === true, `an unanswerable question must be refused: ${r.json.answer}`);
  expect(!/\d/.test(r.json.answer), `refusal must not contain digits: ${r.json.answer}`);
  return `"${r.json.answer.slice(0, 70)}"`;
}

async function simulateNoToken() {
  const r = await api('POST', `/api/matches/${MATCH}/simulate`, { body: { balls: 1 } });
  expect(r.status === 401, `expected 401, got ${describe(r)}`);
  return '401';
}

async function simulateFan() {
  const u = await sharedUser();
  const r = await api('POST', `/api/matches/${MATCH}/simulate`, { token: u.token, body: { balls: 1 } });
  expect(r.status === 403, `expected 403 for a fan token, got ${describe(r)}`);
  return '403';
}

async function simulateAdmin() {
  if (!ADMIN) throw new Skip('ADMIN_EMAIL / ADMIN_PASSWORD not set');
  const login = await api('POST', '/api/auth/login', { body: ADMIN, retry429: true });
  expect(is2xx(login) && login.json?.user?.role === 'admin', `admin login failed or role is not admin: ${describe(login)}`);
  const r = await api('POST', `/api/matches/${MATCH}/simulate`, { token: login.json.token, body: { balls: 1, event: 'dot' } });
  expect(r.status === 200 && r.json?.ok === true && Array.isArray(r.json.balls) && r.json.balls.length === 1, `expected 200 {ok:true,balls:[1 ball]}, got ${describe(r)}`);
  const b = r.json.balls[0];
  expect(b.type === 'ball' && b.total === 0 && b.wicket === false, `a "dot" delivery must score nothing: ${JSON.stringify({ total: b.total, wicket: b.wicket })}`);
  return `200 delivered ball seq ${b.seq} (dot)`;
}

// ------------------------------------------------------------------------------------------------ runner

const results = [];

async function runCheck(name, fn) {
  const started = performance.now();
  try {
    const detail = await fn();
    return { name, status: 'PASS', ms: performance.now() - started, detail };
  } catch (err) {
    return { name, status: err instanceof Skip ? 'SKIP' : 'FAIL', ms: performance.now() - started, detail: err.message };
  }
}

// All checks of a phase start together (the slow ones just wait for balls); results print in declaration order.
async function runPhase(list) {
  const running = list.map(([name, fn]) => runCheck(name, fn));
  for (const pending of running) {
    const r = await pending;
    results.push(r);
    console.log(`${r.status}  ${r.name.padEnd(42)} ${`${Math.round(r.ms)} ms`.padStart(8)}  ${r.detail}`);
  }
}

async function main() {
  console.log(`Smoke test: ${BASE}${ADMIN ? ' (admin checks on)' : ''}`);
  const started = performance.now();
  try {
    const res = await fetch(`${BASE}/api/health`, { signal: AbortSignal.timeout(10_000) });
    await res.arrayBuffer();
  } catch (err) {
    console.log(`FAIL  cannot reach ${BASE}: ${err.cause?.code ?? err.message}`);
    process.exitCode = 1;
    return;
  }
  await runPhase([
    ['health', health],
    ['auth: signup then login', signupAndLogin],
    ['auth: wrong password is 401', wrongPassword],
    ['matches: contains demo', matchList],
    ['balls: increasing seq + new ball in 4 s', ballsAndNewBall],
    ['ws: replay since=lastSeq-3 then live', wsReplay],
    ['predictions: create is 2xx', predictCreate],
    ['predictions: duplicate is 409', predictDuplicate],
    ['predictions: started over is 409 locked', predictLocked],
    ['predictions: invalid bucket is 422', predictInvalidBucket],
    ['leaderboard: 200', leaderboard],
    ['chat: normal message is 201', chatNormal],
    ['chat: abusive message is 422', chatAbusive],
    ['chat: burst of 8 -> 5x 201 then 429', chatBurst],
    ['ask: top scorer is answered', askAnswer],
    ['ask: unanswerable is refused, no digits', askRefusal],
    ['simulate: no token is 401', simulateNoToken],
    ['simulate: fan token is 403', simulateFan],
  ]);
  // The admin check delivers a real ball, so it must not run while the ball-cadence checks above are waiting for one.
  await runPhase([['simulate: admin token is 200', simulateAdmin]]);

  const count = (s) => results.filter((r) => r.status === s).length;
  console.log(`\n${count('PASS')} passed, ${count('FAIL')} failed, ${count('SKIP')} skipped in ${((performance.now() - started) / 1000).toFixed(1)} s`);
  // process.exit() could cut off output still queued on a pipe, so only set the code and force the exit if a socket lingers.
  process.exitCode = count('FAIL') > 0 ? 1 : 0;
  setTimeout(() => process.exit(), 3000).unref();
}

main().catch((err) => {
  console.error(`smoke crashed: ${err.stack ?? err}`);
  process.exitCode = 1;
  setTimeout(() => process.exit(), 1000).unref();
});
