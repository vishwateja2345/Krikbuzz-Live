/* WebSocket fan-out and reconnect-replay load test.
 *
 *   npm run loadtest -- [--url http://localhost:8080] [--match demo] [--clients 50] [--duration 60]
 *                       [--since latest|0|<seq>] [--churn 0.2] [--ramp-ms 20] [--max-spread-ms 1000]
 *                       [--json report.json] [--deflate]
 *
 * Opens N real clients on /ws and records, per ball seq, when it reached each of them.
 * Exit code: 0 PASS, 1 FAIL (or server unreachable), 2 bad usage. Ctrl-C prints the partial results. */
import { writeFileSync, writeSync } from 'node:fs';
import { monitorEventLoopDelay, performance } from 'node:perf_hooks';
import { WebSocket } from 'ws';

const USAGE = `Usage: tsx scripts/loadtest-ws.ts [options]
  --url <base>          http(s):// or ws(s):// base URL (default $BASE_URL or http://localhost:8080)
  --match <id>          match id (default demo)
  --clients <n>         concurrent WebSocket clients (default 50)
  --duration <s>        seconds to stay connected once every client is up (default 60)
  --since <latest|0|n>  replay point of the first connect (default latest = the match's current lastSeq)
  --churn <0..1>        fraction of clients that drop and reconnect with since=<last seq> (default 0.2)
  --ramp-ms <ms>        delay between client connects (default 20)
  --max-spread-ms <ms>  FAIL when a ball needs longer than this to reach every client (default 1000)
  --json <file>         also write the full report as JSON
  --deflate             negotiate permessage-deflate (off by default: measures fan-out, not compression)`;

interface Options {
  url: string;
  match: string;
  clients: number;
  duration: number;
  since: 'latest' | number;
  churn: number;
  rampMs: number;
  maxSpreadMs: number;
  json: string | undefined;
  deflate: boolean;
}

// Synchronous writes: process.exit() would truncate output that is still queued on a pipe.
function usageError(message: string): never {
  writeSync(2, `${message}\n\n${USAGE}\n`);
  process.exit(2);
}

function parseArgs(argv: string[]): Options {
  const flags = new Map<string, string>();
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '-h' || arg === '--help') {
      writeSync(1, `${USAGE}\n`);
      process.exit(0);
    }
    if (!arg.startsWith('--')) usageError(`Unexpected argument "${arg}"`);
    const eq = arg.indexOf('=');
    const key = eq > 0 ? arg.slice(2, eq) : arg.slice(2);
    if (key === 'deflate') {
      flags.set(key, 'true');
      continue;
    }
    const value = eq > 0 ? arg.slice(eq + 1) : argv[++i];
    if (value === undefined) usageError(`Missing value for --${key}`);
    flags.set(key, value);
  }
  const known = ['url', 'match', 'clients', 'duration', 'since', 'churn', 'ramp-ms', 'max-spread-ms', 'json', 'deflate'];
  for (const key of flags.keys()) if (!known.includes(key)) usageError(`Unknown option --${key}`);

  const num = (key: string, def: number, min: number, max = Infinity, int = false): number => {
    const raw = flags.get(key);
    if (raw === undefined) return def;
    const n = Number(raw);
    if (raw.trim() === '' || !Number.isFinite(n) || n < min || n > max || (int && !Number.isInteger(n))) {
      usageError(`--${key} must be ${int ? 'an integer' : 'a number'} in [${min}, ${max}], got "${raw}"`);
    }
    return n;
  };
  const sinceRaw = flags.get('since') ?? 'latest';
  if (sinceRaw !== 'latest' && !/^\d+$/.test(sinceRaw)) usageError(`--since must be "latest", 0 or a ball seq, got "${sinceRaw}"`);
  return {
    url: flags.get('url') ?? process.env.BASE_URL ?? 'http://localhost:8080',
    match: flags.get('match') ?? 'demo',
    clients: num('clients', 50, 1, 100_000, true),
    duration: num('duration', 60, 1),
    since: sinceRaw === 'latest' ? 'latest' : Number(sinceRaw),
    churn: num('churn', 0.2, 0, 1),
    rampMs: num('ramp-ms', 20, 0),
    maxSpreadMs: num('max-spread-ms', 1000, 1),
    json: flags.get('json'),
    deflate: flags.has('deflate'),
  };
}

function targets(url: string): { http: string; ws: string } {
  let u: URL;
  try {
    u = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(url) ? url : `http://${url}`);
  } catch {
    return usageError(`--url is not a valid URL: ${url}`);
  }
  const secure = u.protocol === 'https:' || u.protocol === 'wss:';
  const path = u.pathname.replace(/\/+$/, '');
  return { http: `${secure ? 'https' : 'http'}://${u.host}${path}`, ws: `${secure ? 'wss' : 'ws'}://${u.host}${path}` };
}

// One clock for everything: sub-millisecond, monotonic, and comparable with the server's epoch-millisecond `ts`.
const nowMs = (): number => performance.timeOrigin + performance.now();
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const rand = (min: number, max: number): number => min + Math.random() * (max - min);

interface Dist {
  n: number;
  min: number;
  p50: number;
  p95: number;
  p99: number;
  max: number;
}

const emptyDist = (): Dist => ({ n: 0, min: NaN, p50: NaN, p95: NaN, p99: NaN, max: NaN });

function distOf(values: number[]): Dist {
  if (values.length === 0) return emptyDist();
  const s = [...values].sort((a, b) => a - b);
  const at = (q: number) => s[Math.min(s.length - 1, Math.max(0, Math.ceil(q * s.length) - 1))]!;
  return { n: s.length, min: s[0]!, p50: at(0.5), p95: at(0.95), p99: at(0.99), max: s[s.length - 1]! };
}

/** Streaming histogram with 0.1 ms bins: millions of samples cost a few KB and nothing per message is retained. */
class Hist {
  private readonly bins = new Map<number, number>();
  n = 0;
  min = Infinity;
  max = -Infinity;

  add(v: number): void {
    const key = Math.round(v * 10);
    this.bins.set(key, (this.bins.get(key) ?? 0) + 1);
    this.n++;
    if (v < this.min) this.min = v;
    if (v > this.max) this.max = v;
  }

  dist(shift = 0): Dist {
    if (this.n === 0) return emptyDist();
    const keys = [...this.bins.keys()].sort((a, b) => a - b);
    const at = (q: number): number => {
      const rank = Math.max(1, Math.ceil(q * this.n));
      let seen = 0;
      for (const k of keys) {
        seen += this.bins.get(k)!;
        if (seen >= rank) return Math.min(Math.max(k / 10, this.min), this.max) + shift;
      }
      return this.max + shift;
    };
    return { n: this.n, min: this.min + shift, p50: at(0.5), p95: at(0.95), p99: at(0.99), max: this.max + shift };
  }
}

async function getJson(url: string): Promise<unknown> {
  let res: Response;
  try {
    res = await fetch(url, { signal: AbortSignal.timeout(10_000) });
  } catch (err) {
    const e = err as Error & { cause?: { code?: string; message?: string } };
    throw new Error(`GET ${url} failed: ${e.cause?.code ?? e.cause?.message ?? e.message}`);
  }
  if (!res.ok) throw new Error(`GET ${url} answered HTTP ${res.status}`);
  return res.json();
}

interface Prepared {
  /** The match's lastSeq before any client connected. */
  lastSeq: number;
  /** `since` of every client's first connect. */
  since: number;
  /** First ball seq every client must receive. */
  first: number;
}

async function prepare(httpBase: string, opts: Options): Promise<Prepared> {
  const matchUrl = `${httpBase}/api/matches/${encodeURIComponent(opts.match)}`;
  let lastSeq: number | undefined;
  try {
    const body = (await getJson(matchUrl)) as { match?: { lastSeq?: unknown } };
    if (typeof body.match?.lastSeq === 'number') lastSeq = body.match.lastSeq;
  } catch {
    // fall back to the balls endpoint below, which reports lastSeq as well
  }
  if (lastSeq === undefined) {
    const body = (await getJson(`${matchUrl}/balls?since=0&limit=1`)) as { lastSeq?: unknown };
    if (typeof body.lastSeq !== 'number') throw new Error(`${matchUrl} did not report a lastSeq`);
    lastSeq = body.lastSeq;
  }
  const since = opts.since === 'latest' ? lastSeq : opts.since;
  // With a pruned history the first ball after `since` is not necessarily since + 1.
  const probe = (await getJson(`${matchUrl}/balls?since=${since}&limit=1`)) as { balls?: Array<{ seq?: unknown }> };
  const next = probe.balls?.[0]?.seq;
  return { lastSeq, since, first: typeof next === 'number' ? next : since + 1 };
}

/** One WebSocket connection of a client. */
interface Conn {
  startedAt: number;
  openedAt: number;
  /** Balls up to here had already reached other clients when this socket opened: replay, not live fan-out. */
  cutoff: number;
  /** Everything up to here must be delivered (in order) before any newer ball. */
  replayUntil: number;
  caughtUp: boolean;
  opened: boolean;
  failed: boolean;
  intentional: boolean;
}

/** Windows larger than this are treated as corrupt seqs instead of allocating memory for them. */
const MAX_WINDOW = 1 << 20;
const MAX_CONNECT_ATTEMPTS = 5;

class Client {
  ws: WebSocket | undefined;
  conn: Conn | undefined;
  timer: NodeJS.Timeout | undefined;
  online = false;
  dead = false;
  everOpened = false;
  failStreak = 0;
  maxSeq = 0;
  firstSeq = 0;
  /** seen[seq - first] = 1 once the ball arrived: exact duplicate and gap detection for a few bytes per ball. */
  seen = new Uint8Array(0);
  dups = 0;
  ooo = 0;
  jumps = 0;
  before = 0;
  resyncs = 0;
  replayViolations = 0;

  constructor(
    readonly id: number,
    readonly churned: boolean,
  ) {}
}

interface LiveAcc {
  firstLive: number;
  lastLive: number;
  live: number;
}

interface Check {
  name: string;
  pass: boolean;
  skipped?: boolean;
  detail: string;
}

interface Report {
  target: string;
  options: Options;
  interrupted: boolean;
  seconds: { ramp: number; hold: number; total: number };
  window: { from: number; to: number; balls: number; since: number; lastSeqAtStart: number };
  spreadMs: Dist;
  latencyRawMs: Dist;
  latencyCorrectedMs: Dist;
  clockOffsetMs: number | null;
  connectMs: Dist;
  replayCatchUpMs: Dist;
  /** Health of this process: a saturated load generator inflates the spread and latency it reports. */
  generator: { eventLoopLagP99Ms: number; eventLoopLagMaxMs: number; rssMb: number };
  connections: {
    clients: number;
    opened: number;
    churned: number;
    drops: number;
    reconnects: number;
    replayedBalls: number;
    connectFailures: number;
    unexpectedCloses: number;
    closeCodes: Record<string, number>;
    failureReasons: Record<string, number>;
  };
  integrity: {
    completeClients: number;
    missingBalls: number;
    gaps: number;
    duplicates: number;
    outOfOrder: number;
    wrongFirstBall: number;
    beforeWindow: number;
    resyncFrames: number;
    replayViolations: number;
    offenders: Array<Record<string, number>>;
  };
  checks: Check[];
  pass: boolean;
}

const BALL_RE = /"type"\s*:\s*"ball"/;
const RESYNC_RE = /"type"\s*:\s*"resync"/;

class Run {
  private readonly clients: Client[];
  private readonly balls = new Map<number, LiveAcc>();
  private readonly latency = new Hist();
  private readonly connectMs = new Hist();
  private readonly replayMs: number[] = [];
  private readonly closeCodes = new Map<number, number>();
  private readonly failReasons = new Map<string, number>();
  private globalMax: number;
  private minLatency = Infinity;
  private connectFailures = 0;
  private unexpectedCloses = 0;
  private reconnects = 0;
  private drops = 0;
  private replayedBalls = 0;
  private stopping = false;
  private closing = false;
  private interrupted = false;
  private interrupt!: () => void;
  private readonly interruptSignal = new Promise<void>((resolve) => (this.interrupt = resolve));
  private readonly loopLag = monitorEventLoopDelay({ resolution: 10 });
  private startedAt = nowMs();
  private holdStart = 0;
  private holdEnd = 0;
  private rampMs = 0;
  private endSeq = 0;
  private progressTimer: NodeJS.Timeout | undefined;

  constructor(
    private readonly opts: Options,
    private readonly wsBase: string,
    private readonly prep: Prepared,
  ) {
    this.globalMax = prep.lastSeq;
    const n = opts.clients;
    const churnCount = opts.churn > 0 && n >= 2 ? Math.min(n - 1, Math.max(1, Math.round(n * opts.churn))) : 0;
    const flags = Array.from({ length: n }, (_, i) => i < churnCount);
    for (let i = flags.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [flags[i], flags[j]] = [flags[j]!, flags[i]!];
    }
    this.clients = flags.map((churned, i) => new Client(i + 1, churned));
  }

  requestStop(): void {
    this.interrupted = true;
    this.interrupt();
  }

  async execute(): Promise<Report> {
    const { opts } = this;
    const churned = this.clients.filter((c) => c.churned).length;
    console.log(`Connecting ${opts.clients} clients to ${this.wsBase}/ws?matchId=${opts.match} (since ${this.prep.since}, ${churned} will churn, ramp ~${((opts.clients * opts.rampMs) / 1000).toFixed(1)} s)`);
    this.progressTimer = setInterval(() => this.progress(), 5000);
    this.progressTimer.unref();
    this.loopLag.enable();

    for (let i = 0; i < this.clients.length && !this.interrupted; i++) {
      this.connect(this.clients[i]!);
      if (opts.rampMs > 0) await sleep(opts.rampMs);
      else if (i % 200 === 199) await sleep(0);
    }
    for (let waited = 0; waited < 15_000 && !this.interrupted && this.clients.some((c) => !c.online && !c.dead); waited += 50) await sleep(50);
    this.holdStart = nowMs();
    this.rampMs = this.holdStart - this.startedAt;
    this.holdEnd = this.holdStart + opts.duration * 1000;
    if (!this.interrupted) {
      console.log(`${this.clients.filter((c) => c.online).length}/${opts.clients} connected after ${(this.rampMs / 1000).toFixed(1)} s, holding for ${opts.duration} s`);
      for (const c of this.clients) if (c.churned) this.planDrop(c, 1500, Math.max(3000, opts.duration * 500));
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, opts.duration * 1000);
        void this.interruptSignal.then(() => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
    return this.finish();
  }

  private progress(): void {
    const online = this.clients.filter((c) => c.online).length;
    const t = ((nowMs() - this.startedAt) / 1000).toFixed(0).padStart(4);
    console.log(`[${t} s] online ${online}/${this.clients.length}  last seq ${this.globalMax}  reconnects ${this.reconnects}  unexpected closes ${this.unexpectedCloses}  connect failures ${this.connectFailures}`);
  }

  private connect(c: Client): void {
    if (this.closing || c.dead) return;
    const since = c.maxSeq > 0 ? c.maxSeq : this.prep.since;
    const conn: Conn = { startedAt: nowMs(), openedAt: 0, cutoff: 0, replayUntil: 0, caughtUp: false, opened: false, failed: false, intentional: false };
    const url = `${this.wsBase}/ws?matchId=${encodeURIComponent(this.opts.match)}&since=${since}`;
    const ws = new WebSocket(url, { perMessageDeflate: this.opts.deflate, handshakeTimeout: 10_000 });
    c.ws = ws;
    c.conn = conn;
    ws.on('open', () => {
      conn.opened = true;
      conn.openedAt = nowMs();
      conn.cutoff = conn.replayUntil = this.globalMax;
      conn.caughtUp = conn.replayUntil <= since;
      if (!conn.caughtUp) this.replayedBalls += conn.replayUntil - since;
      if (c.everOpened) this.reconnects++;
      c.everOpened = c.online = true;
      c.failStreak = 0;
      this.connectMs.add(conn.openedAt - conn.startedAt);
    });
    ws.on('message', (data, isBinary) => {
      const t = nowMs();
      if (!isBinary) this.onFrame(c, conn, (data as Buffer).toString(), t);
    });
    ws.on('error', (err) => {
      if (conn.opened || conn.failed || conn.intentional) return;
      conn.failed = true;
      this.connectFailures++;
      const reason = err.message.replace(/\d+\.\d+\.\d+\.\d+:\d+/, '<addr>').slice(0, 90);
      this.failReasons.set(reason, (this.failReasons.get(reason) ?? 0) + 1);
    });
    ws.on('close', (code) => this.onClose(c, conn, code));
  }

  private onClose(c: Client, conn: Conn, code: number): void {
    if (c.conn === conn) c.online = false;
    if (conn.intentional || this.closing) return;
    if (conn.opened) {
      this.unexpectedCloses++;
      this.closeCodes.set(code, (this.closeCodes.get(code) ?? 0) + 1);
    } else {
      if (!conn.failed) {
        conn.failed = true;
        this.connectFailures++;
        this.failReasons.set('closed before open', (this.failReasons.get('closed before open') ?? 0) + 1);
      }
      if (++c.failStreak >= MAX_CONNECT_ATTEMPTS) {
        c.dead = true;
        return;
      }
    }
    c.timer = setTimeout(() => this.connect(c), rand(200, 1000) * Math.max(1, c.failStreak));
    c.timer.unref();
  }

  /** Drops the socket without a close handshake (like a lost network), stays away a few balls, then reconnects with since=<last seq>. */
  private planDrop(c: Client, minDelayMs: number, maxDelayMs: number): void {
    const gapMs = rand(2600, 6000);
    // Leave at least 4 s after the reconnect, so the replay and a few live balls are observed before the run ends.
    const room = this.holdEnd - nowMs() - gapMs - 4000;
    if (this.stopping || room < minDelayMs) return;
    c.timer = setTimeout(() => {
      if (this.stopping || !c.online || !c.conn) return;
      c.conn.intentional = true;
      c.online = false;
      c.ws?.terminate();
      this.drops++;
      c.timer = setTimeout(() => {
        this.connect(c);
        this.planDrop(c, 5000, 15_000);
      }, gapMs);
      c.timer.unref();
    }, rand(minDelayMs, Math.min(maxDelayMs, room)));
    c.timer.unref();
  }

  private onFrame(c: Client, conn: Conn, text: string, t: number): void {
    if (!BALL_RE.test(text)) {
      if (RESYNC_RE.test(text)) c.resyncs++;
      return;
    }
    let frame: { type?: unknown; seq?: unknown; ts?: unknown };
    try {
      frame = JSON.parse(text) as typeof frame;
    } catch {
      return;
    }
    if (frame.type !== 'ball' || typeof frame.seq !== 'number' || !Number.isInteger(frame.seq)) return;
    this.onBall(c, conn, frame.seq, typeof frame.ts === 'number' ? frame.ts : NaN, t);
  }

  private onBall(c: Client, conn: Conn, seq: number, ts: number, t: number): void {
    const idx = seq - this.prep.first;
    if (idx < 0) {
      c.before++;
      return;
    }
    if (idx >= MAX_WINDOW) {
      c.jumps++;
      return;
    }
    if (idx >= c.seen.length) {
      const grown = new Uint8Array(Math.max(idx + 1, Math.min(MAX_WINDOW, c.seen.length * 2), 64));
      grown.set(c.seen);
      c.seen = grown;
    }
    if (c.seen[idx]) {
      c.dups++;
      return;
    }
    c.seen[idx] = 1;
    const expected = c.maxSeq === 0 ? this.prep.first : c.maxSeq + 1;
    if (seq !== expected) {
      if (seq > expected) c.jumps++;
      else c.ooo++;
      if (expected <= conn.replayUntil) c.replayViolations++;
    }
    if (c.firstSeq === 0) c.firstSeq = seq;
    if (seq > c.maxSeq) c.maxSeq = seq;
    if (seq > this.globalMax) this.globalMax = seq;

    if (seq > conn.cutoff) {
      let acc = this.balls.get(seq);
      if (!acc) this.balls.set(seq, (acc = { firstLive: t, lastLive: t, live: 0 }));
      if (t < acc.firstLive) acc.firstLive = t;
      if (t > acc.lastLive) acc.lastLive = t;
      acc.live++;
      if (Number.isFinite(ts)) {
        const lat = t - ts;
        this.latency.add(lat);
        if (lat < this.minLatency) this.minLatency = lat;
      }
    }
    if (!conn.caughtUp && seq >= conn.replayUntil) {
      conn.caughtUp = true;
      this.replayMs.push(t - conn.openedAt);
    }
  }

  private async finish(): Promise<Report> {
    this.stopping = true;
    clearInterval(this.progressTimer);
    for (const c of this.clients) {
      if (c.timer && !c.online && !c.dead) {
        clearTimeout(c.timer);
        c.timer = undefined;
        this.connect(c);
      }
    }
    // The last ball may still be in flight to some clients: wait for them (this is also what the spread measures).
    this.endSeq = this.globalMax;
    const deadline = nowMs() + (this.interrupted ? 1500 : 3000);
    while (nowMs() < deadline && this.clients.some((c) => !c.dead && c.maxSeq < this.endSeq)) await sleep(20);
    this.closing = true;
    this.loopLag.disable();
    const endedAt = nowMs();
    for (const c of this.clients) {
      if (c.conn) c.conn.intentional = true;
      c.ws?.close(1000, 'loadtest finished');
    }
    await sleep(300);
    for (const c of this.clients) c.ws?.terminate();
    return this.buildReport(endedAt);
  }

  private buildReport(endedAt: number): Report {
    const { prep, opts } = this;
    // With an explicit --since the server may have pruned old balls since we asked, so the window starts at the oldest ball any client got.
    const lowest = this.clients.reduce((min, c) => (c.firstSeq > 0 ? Math.min(min, c.firstSeq) : min), Infinity);
    const from = opts.since === 'latest' || !Number.isFinite(lowest) ? prep.first : Math.max(prep.first, lowest);
    const head = from - prep.first;
    const to = this.endSeq;
    const balls = Math.max(0, to - from + 1);

    const spreads: number[] = [];
    for (let seq = from; seq <= to; seq++) {
      const acc = this.balls.get(seq);
      if (acc && acc.live >= 2) spreads.push(acc.lastLive - acc.firstLive);
    }
    const spread = distOf(spreads);
    const offset = Number.isFinite(this.minLatency) ? this.minLatency : null;

    const integ = { completeClients: 0, missingBalls: 0, gaps: 0, duplicates: 0, outOfOrder: 0, wrongFirstBall: 0, beforeWindow: 0, resyncFrames: 0, replayViolations: 0 };
    const offenders: Array<Record<string, number>> = [];
    for (const c of this.clients) {
      let have = 0;
      for (let i = 0; i < balls && head + i < c.seen.length; i++) have += c.seen[head + i]!;
      const missing = balls - have;
      const wrongFirst = c.firstSeq !== 0 && c.firstSeq !== from ? 1 : 0;
      integ.missingBalls += missing;
      integ.gaps += c.jumps;
      integ.duplicates += c.dups;
      integ.outOfOrder += c.ooo;
      integ.wrongFirstBall += wrongFirst;
      integ.beforeWindow += c.before;
      integ.resyncFrames += c.resyncs;
      integ.replayViolations += c.replayViolations;
      if (missing + wrongFirst === 0 && (balls > 0 || c.everOpened)) integ.completeClients++;
      if (missing + wrongFirst + c.jumps + c.dups + c.ooo + c.before + c.resyncs > 0 && offenders.length < 5) {
        offenders.push({ client: c.id, firstSeq: c.firstSeq, lastSeq: c.maxSeq, missing, gaps: c.jumps, duplicates: c.dups, outOfOrder: c.ooo, resyncs: c.resyncs });
      }
    }

    const opened = this.clients.filter((c) => c.everOpened).length;
    const flat = integ.gaps + integ.duplicates + integ.outOfOrder + integ.beforeWindow + integ.resyncFrames;
    const n = this.clients.length;
    const checks: Check[] = [];
    if (n < 2) checks.push({ name: 'fan-out spread', pass: true, skipped: true, detail: 'needs at least 2 clients' });
    else if (spreads.length === 0) checks.push({ name: 'fan-out spread', pass: false, detail: 'no ball reached 2 or more clients live during the window' });
    else checks.push({ name: 'fan-out spread', pass: spread.max < opts.maxSpreadMs, detail: `max ${fmt(spread.max)} ms ${spread.max < opts.maxSpreadMs ? '<' : '>='} ${opts.maxSpreadMs} ms over ${countBalls(spreads.length)}` });
    checks.push({ name: 'order', pass: flat === 0, detail: flat === 0 ? 'no gaps, duplicates or out-of-order balls' : `gaps ${integ.gaps}, duplicates ${integ.duplicates}, out-of-order ${integ.outOfOrder}, before-window ${integ.beforeWindow}, resync frames ${integ.resyncFrames}` });
    const complete = balls > 0 && integ.completeClients === n;
    checks.push({
      name: 'completeness',
      pass: complete,
      detail: balls === 0 ? 'no ball arrived in the window' : `${integ.completeClients}/${n} clients got all ${countBalls(balls)} of seq ${from}..${to} (missing ${integ.missingBalls}, wrong first ball ${integ.wrongFirstBall})`,
    });
    if (this.reconnects === 0) checks.push({ name: 'reconnect replay', pass: true, skipped: true, detail: 'no client reconnected during the run (needs --churn > 0 and a longer --duration)' });
    else {
      const replay = distOf(this.replayMs);
      checks.push({
        name: 'reconnect replay',
        pass: integ.replayViolations === 0,
        detail: `${this.reconnects} reconnects, ${this.replayedBalls} balls replayed, ${integ.replayViolations} delivered out of order or after a newer ball${replay.n ? `, catch-up p95 ${fmt(replay.p95)} ms` : ''}`,
      });
    }
    checks.push({
      name: 'connections',
      pass: this.connectFailures === 0 && this.unexpectedCloses === 0 && opened === n,
      detail: `${opened}/${n} opened, ${this.connectFailures} connect failures, ${this.unexpectedCloses} unexpected closes`,
    });

    return {
      target: `${this.wsBase}/ws?matchId=${opts.match}`,
      options: opts,
      interrupted: this.interrupted,
      seconds: { ramp: this.rampMs / 1000, hold: Math.max(0, endedAt - this.holdStart) / 1000, total: (endedAt - this.startedAt) / 1000 },
      window: { from, to, balls, since: prep.since, lastSeqAtStart: prep.lastSeq },
      spreadMs: spread,
      latencyRawMs: this.latency.dist(),
      latencyCorrectedMs: offset === null ? emptyDist() : this.latency.dist(-offset),
      clockOffsetMs: offset,
      connectMs: this.connectMs.dist(),
      replayCatchUpMs: distOf(this.replayMs),
      generator: {
        // The histogram records the whole timer interval, so the 10 ms resolution is subtracted.
        eventLoopLagP99Ms: Math.max(0, this.loopLag.percentile(99) / 1e6 - 10),
        eventLoopLagMaxMs: Math.max(0, this.loopLag.max / 1e6 - 10),
        rssMb: Math.round(process.memoryUsage().rss / 1e6),
      },
      connections: {
        clients: n,
        opened,
        churned: this.clients.filter((c) => c.churned).length,
        drops: this.drops,
        reconnects: this.reconnects,
        replayedBalls: this.replayedBalls,
        connectFailures: this.connectFailures,
        unexpectedCloses: this.unexpectedCloses,
        closeCodes: Object.fromEntries(this.closeCodes),
        failureReasons: Object.fromEntries(this.failReasons),
      },
      integrity: { ...integ, offenders },
      checks,
      pass: checks.every((ck) => ck.pass),
    };
  }
}

function fmt(v: number): string {
  if (!Number.isFinite(v)) return '-';
  const a = Math.abs(v);
  return a >= 100 ? v.toFixed(0) : a >= 10 ? v.toFixed(1) : v.toFixed(2);
}

const countBalls = (n: number): string => `${n} ball${n === 1 ? '' : 's'}`;

function printReport(r: Report): void {
  const row = (label: string, d: Dist, note = ''): string =>
    [label.padEnd(30), String(d.n).padStart(8), ...[d.min, d.p50, d.p95, d.p99, d.max].map((v) => fmt(v).padStart(9)), note ? `  ${note}` : ''].join('');
  const c = r.connections;
  const out: string[] = [''];
  out.push(r.interrupted ? 'INTERRUPTED - partial results' : 'Results');
  out.push(`target   ${r.target}   clients ${c.clients} (${c.churned} churned)   since ${r.window.since} (lastSeq at start ${r.window.lastSeqAtStart})`);
  out.push(`run      ramp ${r.seconds.ramp.toFixed(1)} s, held ${r.seconds.hold.toFixed(1)} s, window seq ${r.window.from}..${r.window.to} (${countBalls(r.window.balls)})`);
  out.push('');
  out.push(['metric'.padEnd(30), 'n'.padStart(8), ...['min', 'p50', 'p95', 'p99', 'max'].map((h) => h.padStart(9))].join(''));
  out.push(row('fan-out spread (ms)', r.spreadMs, 'per ball, last minus first client'));
  out.push(row('latency vs ball.ts (ms)', r.latencyRawMs, 'raw: includes any client/server clock offset'));
  out.push(row('latency, offset-corrected (ms)', r.latencyCorrectedMs, r.clockOffsetMs !== null ? `raw minus ${fmt(r.clockOffsetMs)} ms (minimum observed)` : ''));
  out.push(row('connect time (ms)', r.connectMs));
  out.push(row('replay catch-up (ms)', r.replayCatchUpMs, 'socket open until the last replayed ball'));
  out.push('');
  out.push(`connections  opened ${c.opened}/${c.clients} | connect failures ${c.connectFailures} | unexpected closes ${c.unexpectedCloses} | churn drops ${c.drops} | reconnects ${c.reconnects} | balls replayed ${c.replayedBalls}`);
  const i = r.integrity;
  out.push(`integrity    complete clients ${i.completeClients}/${c.clients} | missing ${i.missingBalls} | gaps ${i.gaps} | duplicates ${i.duplicates} | out-of-order ${i.outOfOrder} | wrong first ball ${i.wrongFirstBall} | resync frames ${i.resyncFrames}`);
  out.push(`generator    event-loop lag p99 ${fmt(r.generator.eventLoopLagP99Ms)} ms (max ${fmt(r.generator.eventLoopLagMaxMs)} ms), rss ${r.generator.rssMb} MB | a lagging generator inflates spread and latency`);
  for (const [reason, n] of Object.entries(c.failureReasons)) out.push(`  connect failure x${n}: ${reason}${/EMFILE|EADDRNOTAVAIL/.test(reason) ? ' (raise the file descriptor limit: ulimit -n)' : ''}`);
  for (const [code, n] of Object.entries(c.closeCodes)) out.push(`  unexpected close code ${code} x${n}`);
  for (const o of i.offenders) out.push(`  offender: ${Object.entries(o).map(([k, v]) => `${k} ${v}`).join(', ')}`);
  out.push('');
  for (const ck of r.checks) out.push(`${ck.skipped ? 'SKIP' : ck.pass ? 'PASS' : 'FAIL'}  ${ck.name}: ${ck.detail}`);
  out.push(`RESULT: ${r.pass ? 'PASS' : 'FAIL'}${r.interrupted ? ' (partial run)' : ''}`);
  console.log(out.join('\n'));
}

async function main(): Promise<void> {
  const opts = parseArgs(process.argv.slice(2));
  const { http, ws } = targets(opts.url);
  let prep: Prepared;
  try {
    prep = await prepare(http, opts);
  } catch (err) {
    console.error(`FAIL  cannot read the match from ${http}: ${(err as Error).message}`);
    process.exitCode = 1;
    return;
  }
  const run = new Run(opts, ws, prep);
  let firstSigint = 0;
  process.on('SIGINT', () => {
    // One terminal Ctrl-C reaches both the tsx wrapper and this process, so signals within 1.5 s count as one.
    if (firstSigint === 0) {
      firstSigint = Date.now();
      run.requestStop();
      console.log('\nInterrupted: collecting partial results (Ctrl-C again to abort)');
    } else if (Date.now() - firstSigint > 1500) process.exit(130);
  });
  const report = await run.execute();
  printReport(report);
  if (opts.json) {
    writeFileSync(opts.json, `${JSON.stringify(report, null, 2)}\n`);
    console.log(`report written to ${opts.json}`);
  }
  process.exitCode = report.pass ? 0 : 1;
  setTimeout(() => process.exit(), 2000).unref();
}

main().catch((err: unknown) => {
  console.error(`loadtest crashed: ${(err as Error).stack ?? String(err)}`);
  process.exitCode = 1;
  setTimeout(() => process.exit(), 1000).unref();
});
