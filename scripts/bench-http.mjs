#!/usr/bin/env node
// Tiny dependency-free HTTP load generator (closed loop, keep-alive) for the Krikbuzz REST API.
//   node scripts/bench-http.mjs http://localhost:8080/api/health -c 1,16,64,256 -d 10 -p 2
//   node scripts/bench-http.mjs http://localhost:8080/api/auth/login -X POST -H 'content-type: application/json' \
//        --body '{"email":"admin@krikbuzz.live","password":"admin12345"}' -c 1,4,16
import { fork } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';

const USAGE = `Usage: node scripts/bench-http.mjs <url> [options]
  -c, --concurrency <list>  comma separated concurrency levels (default 1,16,64,256)
  -d, --duration <s>        seconds measured per level (default 10)
  -w, --warmup <s>          seconds of unmeasured warm-up per level (default 1)
  -p, --procs <n>           generator processes (default 1; use 2-4 for sub-millisecond endpoints)
  -X, --method <verb>       HTTP method (default GET)
  -H, --header 'Name: v'    extra request header, repeatable (e.g. 'Accept-Encoding: gzip')
      --body <text>         request body, sent as is
      --vary <k>            replace {i} in the URL and body with a counter cycling 0..k-1 (e.g. one login per test user)
      --timeout <ms>        per-request timeout (default 10000)
      --json <file>         also write the results as JSON
Exit code 0, or 1 when every request of a level failed, or 2 on bad usage.`;

// Log-linear latency histogram in microseconds: 32 buckets per power of two, about 2% resolution, mergeable by addition.
const SUB = 32;
const BUCKETS = 44 * SUB + 2;
const bucketOf = (us) => (us < 1 ? 0 : 1 + Math.floor(Math.log2(us)) * SUB + Math.min(SUB - 1, Math.floor((us / 2 ** Math.floor(Math.log2(us)) - 1) * SUB)));
const valueOf = (i) => (i === 0 ? 0.5 : 2 ** Math.floor((i - 1) / SUB) * (1 + (((i - 1) % SUB) + 0.5) / SUB));

function quantile(hist, n, q) {
  const rank = Math.max(1, Math.ceil(q * n));
  let seen = 0;
  for (let i = 0; i < hist.length; i++) {
    seen += hist[i];
    if (seen >= rank) return valueOf(i) / 1000;
  }
  return NaN;
}

function once(lib, opts, body, agent) {
  return new Promise((resolve) => {
    const start = performance.now();
    const done = (r) => resolve({ start, end: performance.now(), ...r });
    const req = lib.request({ ...opts, agent }, (res) => {
      let bytes = 0;
      res.on('data', (c) => (bytes += c.length));
      res.on('end', () => done({ status: res.statusCode, bytes }));
      res.on('error', (e) => done({ err: e.code ?? e.message }));
    });
    req.setTimeout(opts.timeout, () => req.destroy(Object.assign(new Error('timeout'), { code: 'TIMEOUT' })));
    req.on('error', (e) => done({ err: e.code ?? e.message }));
    req.end(body);
  });
}

async function runLevel(cfg, conc, warmupS, durationS) {
  const url = new URL(cfg.url.replaceAll('{i}', '0'));
  const lib = url.protocol === 'https:' ? https : http;
  const rawPath = /^https?:\/\/[^/?#]+(.*)$/.exec(cfg.url)?.[1] || '/';
  const base = { method: cfg.method, hostname: url.hostname, port: url.port || (lib === https ? 443 : 80), path: rawPath, headers: { ...cfg.headers }, timeout: cfg.timeout };
  if (cfg.body !== undefined) base.headers['content-length'] = Buffer.byteLength(cfg.body);
  let counter = Math.floor(Math.random() * (cfg.vary || 1));
  // With --vary every request gets its own number in the URL and body; otherwise one shared request is reused.
  const next = () => {
    if (!cfg.vary) return [base, cfg.body];
    const i = String(counter++ % cfg.vary);
    const body = cfg.body?.replaceAll('{i}', i);
    const headers = body === undefined ? base.headers : { ...base.headers, 'content-length': Buffer.byteLength(body) };
    return [{ ...base, path: rawPath.replaceAll('{i}', i), headers }, body];
  };
  const agent = new lib.Agent({ keepAlive: true, maxSockets: conc, maxFreeSockets: conc });
  const hist = new Array(BUCKETS).fill(0);
  const out = { n: 0, bytes: 0, status: {}, errors: {}, min: Infinity, max: 0, elapsed: 0 };
  const t0 = performance.now();
  const warmEnd = t0 + warmupS * 1000;
  const end = warmEnd + durationS * 1000;
  const elu0 = performance.eventLoopUtilization();
  let lastEnd = warmEnd;
  await Promise.all(
    Array.from({ length: conc }, async () => {
      while (performance.now() < end) {
        const [opts, body] = next();
        const r = await once(lib, opts, body, agent);
        if (r.start < warmEnd) continue;
        lastEnd = Math.max(lastEnd, r.end);
        if (r.err) {
          out.errors[r.err] = (out.errors[r.err] ?? 0) + 1;
          continue;
        }
        const ms = r.end - r.start;
        hist[bucketOf(ms * 1000)]++;
        out.n++;
        out.bytes += r.bytes;
        out.status[r.status] = (out.status[r.status] ?? 0) + 1;
        if (ms < out.min) out.min = ms;
        if (ms > out.max) out.max = ms;
      }
    }),
  );
  agent.destroy();
  out.elapsed = (lastEnd - warmEnd) / 1000;
  out.busy = performance.eventLoopUtilization(elu0).utilization;
  out.hist = hist;
  return out;
}

function runLevelInWorkers(cfg, conc, warmupS, durationS, procs) {
  const parts = Math.min(procs, conc);
  if (parts <= 1) return runLevel(cfg, conc, warmupS, durationS);
  return Promise.all(
    Array.from({ length: parts }, (_, i) => {
      const share = Math.floor(conc / parts) + (i < conc % parts ? 1 : 0);
      return new Promise((resolve, reject) => {
        const child = fork(fileURLToPath(import.meta.url), ['--worker'], { stdio: ['ignore', 'inherit', 'inherit', 'ipc'] });
        child.once('message', (m) => {
          resolve(m);
          child.disconnect();
        });
        child.once('error', reject);
        child.once('exit', (code) => code && reject(new Error(`worker exited with ${code}`)));
        child.send({ cfg, conc: share, warmupS, durationS });
      });
    }),
  ).then(merge);
}

function merge(parts) {
  const out = { n: 0, bytes: 0, status: {}, errors: {}, min: Infinity, max: 0, elapsed: 0, busy: 0, hist: new Array(BUCKETS).fill(0) };
  for (const p of parts) {
    out.n += p.n;
    out.bytes += p.bytes;
    out.min = Math.min(out.min, p.min);
    out.max = Math.max(out.max, p.max);
    out.elapsed = Math.max(out.elapsed, p.elapsed);
    out.busy = Math.max(out.busy, p.busy);
    for (const [k, v] of Object.entries(p.status)) out.status[k] = (out.status[k] ?? 0) + v;
    for (const [k, v] of Object.entries(p.errors)) out.errors[k] = (out.errors[k] ?? 0) + v;
    for (let i = 0; i < BUCKETS; i++) out.hist[i] += p.hist[i];
  }
  return out;
}

if (process.argv.includes('--worker')) {
  process.once('message', async ({ cfg, conc, warmupS, durationS }) => {
    process.send(await runLevel(cfg, conc, warmupS, durationS));
  });
} else {
  await main();
}

function usage(message) {
  console.error(`${message}\n\n${USAGE}`);
  process.exit(2);
}

function parseArgs(argv) {
  const cfg = { url: '', method: 'GET', headers: {}, body: undefined, timeout: 10_000, vary: 0 };
  const o = { levels: [1, 16, 64, 256], duration: 10, warmup: 1, procs: 1, json: undefined };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const val = () => (i + 1 < argv.length ? argv[++i] : usage(`Missing value for ${a}`));
    if (a === '-h' || a === '--help') {
      console.log(USAGE);
      process.exit(0);
    } else if (a === '-c' || a === '--concurrency') o.levels = val().split(',').map(Number);
    else if (a === '-d' || a === '--duration') o.duration = Number(val());
    else if (a === '-w' || a === '--warmup') o.warmup = Number(val());
    else if (a === '-p' || a === '--procs') o.procs = Number(val());
    else if (a === '-X' || a === '--method') cfg.method = val().toUpperCase();
    else if (a === '-H' || a === '--header') {
      const h = val();
      const at = h.indexOf(':');
      if (at < 1) usage(`Bad header "${h}", expected 'Name: value'`);
      cfg.headers[h.slice(0, at).trim().toLowerCase()] = h.slice(at + 1).trim();
    } else if (a === '--body') cfg.body = val();
    else if (a === '--vary') cfg.vary = Number(val());
    else if (a === '--timeout') cfg.timeout = Number(val());
    else if (a === '--json') o.json = val();
    else if (a.startsWith('-')) usage(`Unknown option ${a}`);
    else if (!cfg.url) cfg.url = a;
    else usage(`Unexpected argument ${a}`);
  }
  if (!/^https?:\/\//.test(cfg.url)) usage('The first argument must be an http:// or https:// URL');
  const bad = [...o.levels, o.duration, o.procs, cfg.timeout].some((n) => !Number.isFinite(n) || n <= 0) || !Number.isFinite(o.warmup) || o.warmup < 0;
  if (bad || o.levels.some((n) => !Number.isInteger(n)) || !Number.isInteger(o.procs)) usage('Concurrency, duration, procs and timeout must be positive numbers');
  if (!Number.isInteger(cfg.vary) || cfg.vary < 0) usage('--vary must be a non-negative integer');
  return { cfg, o };
}

async function main() {
  const { cfg, o } = parseArgs(process.argv.slice(2));
  console.log(`${cfg.method} ${cfg.url} | ${o.duration} s per level (+${o.warmup} s warm-up) | ${o.procs} generator process${o.procs === 1 ? '' : 'es'} | keep-alive, closed loop`);
  const head = ['conc', 'req/s', 'p50 ms', 'p90 ms', 'p99 ms', 'max ms', 'KB/resp', 'MB/s', 'ok', 'failed', 'gen busy'];
  const line = (cells) => cells.map((c, i) => String(c).padStart(i === 0 ? 5 : i === 9 ? 8 : 9)).join(' ');
  console.log(line(head));
  const results = [];
  let allFailed = false;
  for (const conc of o.levels) {
    const r = await runLevelInWorkers(cfg, conc, o.warmup, o.duration, o.procs);
    const ok = Object.entries(r.status).filter(([s]) => Number(s) < 400).reduce((n, [, c]) => n + c, 0);
    const failed = r.n - ok + Object.values(r.errors).reduce((n, c) => n + c, 0);
    const row = {
      concurrency: conc,
      requestsPerSecond: r.n / Math.max(r.elapsed, 1e-9),
      p50Ms: quantile(r.hist, r.n, 0.5),
      p90Ms: quantile(r.hist, r.n, 0.9),
      p99Ms: quantile(r.hist, r.n, 0.99),
      maxMs: r.max,
      kbPerResponse: r.n ? r.bytes / r.n / 1024 : 0,
      mbPerSecond: r.bytes / Math.max(r.elapsed, 1e-9) / 1e6,
      ok,
      failed,
      status: r.status,
      errors: r.errors,
      generatorBusy: r.busy,
    };
    results.push(row);
    allFailed ||= ok === 0;
    const f = (v, d = 2) => (Number.isFinite(v) ? v.toFixed(d) : '-');
    console.log(line([conc, f(row.requestsPerSecond, 0), f(row.p50Ms), f(row.p90Ms), f(row.p99Ms), f(row.maxMs), f(row.kbPerResponse, 1), f(row.mbPerSecond, 1), ok, failed, `${(r.busy * 100).toFixed(0)}%${r.busy > 0.9 ? '*' : ''}`]));
    if (failed > 0) console.log(`      non-2xx/3xx or errors: ${JSON.stringify({ ...Object.fromEntries(Object.entries(r.status).filter(([s]) => Number(s) >= 400)), ...r.errors })}`);
  }
  if (results.some((r) => r.generatorBusy > 0.9)) console.log('* the generator process was more than 90% busy: req/s is a lower bound, raise -p');
  if (o.json) writeFileSync(o.json, `${JSON.stringify({ request: { method: cfg.method, url: cfg.url, body: cfg.body !== undefined }, options: o, results }, null, 2)}\n`);
  process.exitCode = allFailed ? 1 : 0;
}
