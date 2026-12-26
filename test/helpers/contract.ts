// Black-box helpers shared by the contract and integration suites: a plain HTTP client, a "target" (a deployed link given
// as BASE_URL, or an in-process server), and brute-force recomputation of scores from the ball list.
import { randomBytes } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import type { Ball, Bucket, UserDTO } from '../../src/shared/types';

export const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/**
 * The deployed link the contract suite should test. CONTRACT_BASE_URL is the reliable way to give it: vitest overwrites
 * BASE_URL with its own base path ("/") inside test workers, so BASE_URL only counts when it is an absolute URL.
 */
function externalBaseUrl(): string | undefined {
  const explicit = process.env.CONTRACT_BASE_URL?.trim();
  if (explicit) return explicit.replace(/\/+$/, '');
  const base = process.env.BASE_URL?.trim();
  return base && /^https?:\/\//i.test(base) ? base.replace(/\/+$/, '') : undefined;
}
export const EXTERNAL_BASE_URL: string | undefined = externalBaseUrl();
const EXTERNAL_ADMIN = process.env.ADMIN_EMAIL && process.env.ADMIN_PASSWORD ? { email: process.env.ADMIN_EMAIL, password: process.env.ADMIN_PASSWORD } : null;
/** Admin checks run on a local server always, and on a deployed link only when ADMIN_EMAIL and ADMIN_PASSWORD are set. */
export const ADMIN_AVAILABLE = EXTERNAL_BASE_URL === undefined || EXTERNAL_ADMIN !== null;

// ------------------------------------------------------------------------------------------------ HTTP client

export interface ApiResponse<T = any> {
  status: number;
  headers: Headers;
  text: string;
  /** Parsed body, undefined when it is not JSON. */
  json: T;
  ms: number;
}

export interface RequestOptions {
  token?: string;
  body?: unknown;
  /** Sent as-is instead of JSON.stringify(body) (malformed JSON, wrong types). */
  rawBody?: string;
  headers?: Record<string, string>;
  /** On 429, wait for Retry-After and try again (at most 3 times). */
  retry429?: boolean;
  timeoutMs?: number;
}

export interface Fan {
  token: string;
  user: UserDTO;
  email: string;
  password: string;
  name: string;
}

export interface ApiClient {
  baseUrl: string;
  wsBase: string;
  request<T = any>(method: string, path: string, opts?: RequestOptions): Promise<ApiResponse<T>>;
  getJson<T = any>(path: string, token?: string): Promise<ApiResponse<T>>;
  postJson<T = any>(path: string, body?: unknown, token?: string): Promise<ApiResponse<T>>;
  /** Creates a fan with a unique e-mail. Waits out 429s (deployed links limit sign-ups per IP). */
  signup(email?: string, opts?: { password?: string; name?: string }): Promise<Fan>;
  login(email: string, password: string): Promise<ApiResponse<{ token: string; user: UserDTO }>>;
}

export const unique = (prefix = ''): string => `${prefix}${randomBytes(4).toString('hex')}`;

/** A ball without its commentary, which an LLM may upgrade between two reads. */
export const stripCommentary = <T extends object>(ball: T): T & { commentary: undefined; commentarySource: undefined } => ({ ...ball, commentary: undefined, commentarySource: undefined });

export function createApiClient(baseUrl: string): ApiClient {
  const base = baseUrl.replace(/\/+$/, '');

  async function request<T = any>(method: string, path: string, opts: RequestOptions = {}): Promise<ApiResponse<T>> {
    for (let attempt = 0; ; attempt++) {
      const started = performance.now();
      const headers: Record<string, string> = { ...(opts.headers ?? {}) };
      const body = opts.rawBody !== undefined ? opts.rawBody : opts.body !== undefined ? JSON.stringify(opts.body) : undefined;
      if (body !== undefined && !Object.keys(headers).some((h) => h.toLowerCase() === 'content-type')) headers['content-type'] = 'application/json';
      if (opts.token) headers.authorization = `Bearer ${opts.token}`;
      let res: Response;
      let text: string;
      try {
        res = await fetch(base + path, { method, headers, body, redirect: 'manual', signal: AbortSignal.timeout(opts.timeoutMs ?? 20_000) });
        text = await res.text();
      } catch (err) {
        const cause = (err as { cause?: { code?: string; message?: string } }).cause;
        throw new Error(`${method} ${path}: ${cause?.code ?? cause?.message ?? (err as Error).message}`);
      }
      let json: unknown;
      try {
        json = text ? JSON.parse(text) : undefined;
      } catch {
        json = undefined;
      }
      const out: ApiResponse<T> = { status: res.status, headers: res.headers, text, json: json as T, ms: performance.now() - started };
      if (res.status === 429 && opts.retry429 && attempt < 3) {
        const wait = Math.min(65, Number(res.headers.get('retry-after')) || (json as { retryAfterSeconds?: number } | undefined)?.retryAfterSeconds || 5);
        await sleep(wait * 1000 + 100);
        continue;
      }
      return out;
    }
  }

  return {
    baseUrl: base,
    wsBase: base.replace(/^http/i, 'ws'),
    request,
    getJson: (path, token) => request('GET', path, { token }),
    postJson: (path, body, token) => request('POST', path, { body: body ?? {}, token }),
    async signup(email, opts = {}) {
      const tag = unique();
      const mail = email ?? `fan.${tag}@example.com`;
      const password = opts.password ?? `Pw-${tag}-${unique()}`;
      const name = opts.name ?? `Fan ${tag}`;
      const res = await request('POST', '/api/auth/signup', { body: { email: mail, password, name }, retry429: true });
      if ((res.status !== 201 && res.status !== 200) || typeof res.json?.token !== 'string') throw new Error(`signup failed: HTTP ${res.status} ${res.text.slice(0, 200)}`);
      return { token: res.json.token, user: res.json.user, email: mail, password, name };
    },
    login: (email, password) => request('POST', '/api/auth/login', { body: { email, password }, retry429: true }),
  };
}

// ------------------------------------------------------------------------------------------------ polling

export async function pollUntil<T>(
  fn: () => Promise<T | false | undefined | null> | T | false | undefined | null,
  opts: { timeoutMs?: number; intervalMs?: number; what?: string } = {},
): Promise<T> {
  const timeoutMs = opts.timeoutMs ?? 5000;
  const intervalMs = opts.intervalMs ?? 25;
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() >= deadline) throw new Error(`timed out after ${timeoutMs} ms waiting for ${opts.what ?? 'a condition'}`);
    await sleep(intervalMs);
  }
}

// ------------------------------------------------------------------------------------------------ target (deployed link or local server)

export interface ContractTarget extends ApiClient {
  mode: 'external' | 'local';
  /** Null when a deployed link was given without ADMIN_EMAIL / ADMIN_PASSWORD. */
  admin: { email: string; password: string } | null;
  /** The match that never stops: "demo". */
  matchId: string;
  adminToken(): Promise<string>;
  close(): Promise<void>;
  /** Present in local mode only. */
  server: import('./server').TestServer | null;
}

export interface TargetOptions {
  /**
   * cadence: a ball every 2.5 s, like the deployed demo (timing checks: at least one ball every 3 s).
   * fast: a ball every 80 ms (lifecycle checks that would take minutes at 2.5 s). A deployed link is used as it is for both.
   */
  kind: 'cadence' | 'fast';
  /** Balls delivered to the demo match before the simulator starts (local mode). Default 40 for cadence, 0 for fast. */
  prefillBalls?: number;
  /** Extra environment for the local server. */
  env?: Record<string, string | undefined>;
}

export async function openTarget(opts: TargetOptions): Promise<ContractTarget> {
  if (EXTERNAL_BASE_URL) {
    const client = createApiClient(EXTERNAL_BASE_URL);
    let token: Promise<string> | undefined;
    return {
      ...client,
      mode: 'external',
      admin: EXTERNAL_ADMIN,
      matchId: 'demo',
      server: null,
      adminToken() {
        if (!EXTERNAL_ADMIN) throw new Error('ADMIN_EMAIL and ADMIN_PASSWORD are not set');
        token ??= client.login(EXTERNAL_ADMIN.email, EXTERNAL_ADMIN.password).then((res) => {
          if (res.status !== 200 || res.json?.user?.role !== 'admin') throw new Error(`admin login failed: HTTP ${res.status} ${res.text.slice(0, 160)}`);
          return res.json.token;
        });
        return token;
      },
      async close() {},
    };
  }
  const { startTestServer } = await import('./server');
  const server = await startTestServer({
    simIntervalMs: opts.kind === 'cadence' ? 2500 : 80,
    prefillBalls: opts.prefillBalls ?? (opts.kind === 'cadence' ? 40 : 0),
    // Defaults as deployed: the sign-up limit per IP is what the graders' scripts run into.
    relaxLimits: false,
    env: opts.env,
  });
  return {
    ...server,
    mode: 'local',
    admin: { email: server.adminEmail, password: server.adminPassword },
    matchId: 'demo',
    server,
    adminToken: () => server.adminToken(),
    close: () => server.stop(),
  };
}

// ------------------------------------------------------------------------------------------------ balls and scores

export interface BallsPage {
  balls: Ball[];
  lastSeq: number;
  hasMore: boolean;
}

export async function fetchBalls(api: ApiClient, since = 0, matchId = 'demo', limit = 5000): Promise<BallsPage> {
  const res = await api.getJson<BallsPage>(`/api/matches/${matchId}/balls?since=${since}&limit=${limit}`);
  if (res.status !== 200 || !Array.isArray(res.json?.balls)) throw new Error(`GET balls failed: HTTP ${res.status} ${res.text.slice(0, 200)}`);
  return res.json;
}

export interface Tally {
  runs: number;
  wickets: number;
  legalBalls: number;
  overs: string;
  runRate: number;
}

/** Runs, wickets, legal balls, overs and run rate recomputed from nothing but the deliveries. */
export function recomputeTally(balls: Array<Pick<Ball, 'runs' | 'extras' | 'wicket' | 'legal'>>): Tally {
  let runs = 0;
  let wickets = 0;
  let legalBalls = 0;
  for (const b of balls) {
    runs += b.runs + b.extras;
    if (b.wicket) wickets++;
    if (b.legal) legalBalls++;
  }
  return {
    runs,
    wickets,
    legalBalls,
    overs: `${Math.floor(legalBalls / 6)}.${legalBalls % 6}`,
    runRate: legalBalls > 0 ? Math.round(((runs * 6) / legalBalls) * 100) / 100 : 0,
  };
}

/** Balls grouped by game and innings, each group in seq order. */
export function groupByInnings(balls: Ball[]): Map<string, Ball[]> {
  const groups = new Map<string, Ball[]>();
  for (const b of [...balls].sort((a, c) => a.seq - c.seq)) {
    const key = `${b.game}:${b.innings}`;
    const list = groups.get(key);
    if (list) list.push(b);
    else groups.set(key, [b]);
  }
  return groups;
}

/**
 * Every rule a scoreboard must obey, checked ball by ball against a brute-force recomputation. Returns the violations
 * (empty = consistent). The groups must start at the first delivery of their innings (a retained game always does).
 */
export function scoreboardViolations(balls: Ball[], opts: { oversPerInnings?: number } = {}): string[] {
  const problems: string[] = [];
  const firstInningsRuns = new Map<number, number>();
  for (const [key, group] of groupByInnings(balls)) {
    const [game, innings] = key.split(':').map(Number) as [number, number];
    const chaseTarget = innings === 2 && firstInningsRuns.has(game) ? firstInningsRuns.get(game)! + 1 : null;
    let acc: Ball[] = [];
    for (const b of group) {
      const where = `game ${game} innings ${innings} seq ${b.seq}`;
      const legalBefore = acc.filter((x) => x.legal).length;
      acc = [...acc, b];
      const t = recomputeTally(acc);
      if (b.total !== b.runs + b.extras) problems.push(`${where}: total ${b.total} != runs ${b.runs} + extras ${b.extras}`);
      if (b.legal !== (b.extraType !== 'wide' && b.extraType !== 'noball')) problems.push(`${where}: legal=${b.legal} but extraType=${b.extraType}`);
      if (b.score.runs !== t.runs) problems.push(`${where}: score.runs ${b.score.runs}, recomputed ${t.runs}`);
      if (b.score.wickets !== t.wickets) problems.push(`${where}: score.wickets ${b.score.wickets}, recomputed ${t.wickets}`);
      if (b.score.legalBalls !== t.legalBalls) problems.push(`${where}: score.legalBalls ${b.score.legalBalls}, recomputed ${t.legalBalls}`);
      if (b.score.overs !== t.overs) problems.push(`${where}: score.overs ${b.score.overs}, recomputed ${t.overs}`);
      if (b.score.runRate !== t.runRate) problems.push(`${where}: score.runRate ${b.score.runRate}, recomputed ${t.runRate}`);
      if (b.over !== Math.floor(legalBefore / 6)) problems.push(`${where}: over ${b.over}, expected ${Math.floor(legalBefore / 6)} from ${legalBefore} legal balls before it`);
      if (b.ball !== (legalBefore % 6) + 1) problems.push(`${where}: ball ${b.ball}, expected ${(legalBefore % 6) + 1}`);
      if (innings === 1 && b.target !== null) problems.push(`${where}: target ${b.target} in the first innings`);
      if (chaseTarget !== null && b.target !== chaseTarget) problems.push(`${where}: target ${b.target}, expected ${chaseTarget}`);
      if (opts.oversPerInnings !== undefined) {
        const chased = chaseTarget !== null && t.runs >= chaseTarget;
        const finished = t.legalBalls >= opts.oversPerInnings * 6 || t.wickets >= 10 || chased;
        if (b.inningsEnd !== finished) problems.push(`${where}: inningsEnd=${b.inningsEnd} but the innings ${finished ? 'is' : 'is not'} over (${t.runs}/${t.wickets} after ${t.overs})`);
      }
    }
    if (innings === 1) firstInningsRuns.set(game, recomputeTally(group).runs);
  }
  return problems;
}

/** Runs and legal balls of one over, recomputed from the deliveries. */
export function overTotals(balls: Ball[], game: number, innings: number, over: number): { runs: number; legalBalls: number; complete: boolean } {
  const inOver = balls.filter((b) => b.game === game && b.innings === innings && b.over === over);
  const t = recomputeTally(inOver);
  return { runs: t.runs, legalBalls: t.legalBalls, complete: t.legalBalls >= 6 };
}

export function bucketOfRuns(runs: number): Bucket {
  return runs <= 5 ? '0-5' : runs <= 10 ? '6-10' : '11+';
}

const ORDER: Bucket[] = ['0-5', '6-10', '11+'];

/** 10 for the right bucket, 3 for an adjacent one, otherwise 0. */
export function pointsFor(predicted: Bucket, actual: Bucket): number {
  const d = Math.abs(ORDER.indexOf(predicted) - ORDER.indexOf(actual));
  return d === 0 ? 10 : d === 1 ? 3 : 0;
}

/** Batters ranked by runs off the bat in the given balls (one game). */
export function batterRuns(balls: Ball[]): Map<string, number> {
  const runs = new Map<string, number>();
  for (const b of balls) runs.set(b.batter, (runs.get(b.batter) ?? 0) + b.runs);
  return runs;
}

/** The balls of the game the last ball (up to `asOfSeq`) belongs to. */
export function gameOfLastBall(balls: Ball[], asOfSeq: number): Ball[] {
  const upTo = balls.filter((b) => b.seq <= asOfSeq);
  const game = upTo.at(-1)?.game;
  return upTo.filter((b) => b.game === game);
}
