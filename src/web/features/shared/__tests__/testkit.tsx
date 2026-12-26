import { render, type RenderResult } from '@testing-library/react';
import type { ReactElement } from 'react';
import { vi } from 'vitest';
import { buildGameState } from '../../../../shared/scoreboard';
import type { Ball, MatchSummary, ServerEvent, UserDTO } from '../../../../shared/types';
import { AuthContext, type AuthApi } from '../../../auth/context';
import { LiveContext, type LiveApi } from '../../../live/context';

export function makeMatch(over: Partial<MatchSummary> = {}): MatchSummary {
  return {
    id: 'demo',
    title: 'Mumbai Monsoons v Chennai Chargers',
    status: 'live',
    mode: 'auto',
    format: 'T20',
    oversPerInnings: 20,
    game: 1,
    teams: {
      home: { code: 'MUM', name: 'Mumbai Monsoons', color: '#3b82f6' },
      away: { code: 'CHE', name: 'Chennai Chargers', color: '#eab308' },
    },
    battingTeam: 'MUM',
    innings: 1,
    score: null,
    target: null,
    result: null,
    lastSeq: 0,
    updatedAt: 0,
    viewers: 0,
    ...over,
  };
}

export function makeBall(over: Partial<Ball> = {}): Ball {
  return {
    type: 'ball',
    matchId: 'demo',
    seq: 1,
    game: 1,
    innings: 1,
    over: 0,
    ball: 1,
    legal: true,
    battingTeam: 'MUM',
    bowlingTeam: 'CHE',
    batter: 'Aarav Malhotra',
    nonStriker: 'Rohan Deshmukh',
    bowler: 'Bharath Vijay',
    runs: 0,
    extras: 0,
    extraType: null,
    total: 0,
    isFour: false,
    isSix: false,
    wicket: false,
    dismissal: null,
    freeHit: false,
    shot: null,
    direction: null,
    delivery: null,
    score: { runs: 0, wickets: 0, legalBalls: 1, overs: '0.1', runRate: 0 },
    target: null,
    crease: { striker: 'Aarav Malhotra', nonStriker: 'Rohan Deshmukh' },
    inningsEnd: false,
    matchEnd: false,
    result: null,
    commentary: null,
    commentarySource: null,
    ts: 0,
    ...over,
  };
}

/** `count` legal deliveries of the first innings, six to an over. */
export function legalBalls(count: number): Ball[] {
  return Array.from({ length: count }, (_, i) => makeBall({ seq: i + 1, over: Math.floor(i / 6), ball: (i % 6) + 1 }));
}

export function makeUser(over: Partial<UserDTO> = {}): UserDTO {
  return { id: 'u1', email: 'asha@example.com', name: 'Asha', role: 'fan', createdAt: '2026-01-01T00:00:00.000Z', ...over };
}

export interface FakeLive extends LiveApi {
  emit(event: ServerEvent): void;
}

export function makeLive(over: Partial<LiveApi> = {}): FakeLive {
  const listeners = new Set<(event: ServerEvent) => void>();
  const balls = over.balls ?? [];
  const api: LiveApi = {
    matchId: 'demo',
    loading: false,
    error: null,
    connection: 'live',
    stale: false,
    updatedAt: 0,
    match: makeMatch(),
    balls,
    game: buildGameState(balls, 20),
    lastSeq: balls.length > 0 ? balls[balls.length - 1]!.seq : 0,
    viewers: 0,
    predictionOpen: { innings: 1, over: 0 },
    ballIntervalMs: 2500,
    subscribe: (handler) => {
      listeners.add(handler);
      return () => {
        listeners.delete(handler);
      };
    },
    refresh: vi.fn(async () => undefined),
    ...over,
  };
  return Object.assign(api, {
    emit(event: ServerEvent) {
      for (const l of [...listeners]) l(event);
    },
  });
}

export function makeAuth(over: Partial<AuthApi> = {}): AuthApi {
  return {
    user: null,
    token: null,
    ready: true,
    login: vi.fn(async () => makeUser()),
    signup: vi.fn(async () => makeUser()),
    logout: vi.fn(),
    openAuth: vi.fn(async () => false),
    ...over,
  };
}

export interface AppHarness extends RenderResult {
  live: FakeLive;
  /** Re-renders the same tree with new live/auth values (the event stream and its listeners are kept). */
  update(next: { live?: Partial<LiveApi>; auth?: Partial<AuthApi> }): void;
}

export function renderApp(ui: ReactElement, opts: { live?: Partial<LiveApi>; auth?: Partial<AuthApi> } = {}): AppHarness {
  const live = makeLive(opts.live);
  let auth = makeAuth(opts.auth);
  let liveValue: LiveApi = live;
  const tree = () => (
    <AuthContext.Provider value={auth}>
      <LiveContext.Provider value={liveValue}>{ui}</LiveContext.Provider>
    </AuthContext.Provider>
  );
  const utils = render(tree());
  return Object.assign(utils, {
    live,
    update(next: { live?: Partial<LiveApi>; auth?: Partial<AuthApi> }) {
      if (next.live) liveValue = { ...liveValue, ...next.live };
      if (next.auth) auth = { ...auth, ...next.auth };
      utils.rerender(tree());
    },
  });
}

export interface RecordedRequest {
  method: string;
  path: string;
  query: string;
  body: unknown;
  headers: Record<string, string>;
}

export interface Reply {
  status?: number;
  body?: unknown;
  headers?: Record<string, string>;
}

export type Route = Reply | ((request: RecordedRequest) => Reply | Promise<Reply>);

/** Replaces global fetch. Routes are keyed "METHOD /path" (query ignored); unknown routes answer 404. */
export function mockFetch(routes: Record<string, Route> = {}) {
  const requests: RecordedRequest[] = [];
  const table = new Map<string, Route>(Object.entries(routes));
  const fn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = new URL(String(input), 'http://localhost');
    const method = (init?.method ?? 'GET').toUpperCase();
    const request: RecordedRequest = {
      method,
      path: url.pathname,
      query: url.search,
      body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined,
      headers: (init?.headers ?? {}) as Record<string, string>,
    };
    requests.push(request);
    const route = table.get(`${method} ${url.pathname}`);
    const reply: Reply =
      route === undefined
        ? { status: 404, body: { error: 'not_found', message: `No mock for ${method} ${url.pathname}` } }
        : typeof route === 'function'
          ? await route(request)
          : route;
    return new Response(JSON.stringify(reply.body ?? {}), {
      status: reply.status ?? 200,
      headers: { 'Content-Type': 'application/json', ...reply.headers },
    });
  });
  vi.stubGlobal('fetch', fn);
  return {
    fn,
    requests,
    route(key: string, value: Route) {
      table.set(key, value);
    },
    calls(key: string): RecordedRequest[] {
      return requests.filter((r) => `${r.method} ${r.path}` === key);
    },
  };
}
