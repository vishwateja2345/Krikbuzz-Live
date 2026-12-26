// @vitest-environment jsdom
import { createElement as h } from 'react';
import { act, cleanup, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Ball, ServerEvent } from '../../../shared/types';
import { api, ApiError, onTokenChange } from '../../client/http';
import { loadSnapshot, saveSnapshot, type StoredSnapshot } from '../../pwa/snapshotStore';
import { makeBall, makeMatch, T0 } from '../../lib/__tests__/fixtures';
import { resetServerClock, serverNow } from '../../lib/serverClock';
import { useLive, type LiveApi } from '../context';
import { LiveProvider, matchIdFromLocation } from '../LiveProvider';
import type { SnapshotResponse } from '../reducer';

vi.mock('../../client/http', () => {
  class ApiError extends Error {
    constructor(
      readonly status: number,
      readonly code: string,
      message: string,
    ) {
      super(message);
    }
  }
  return {
    ApiError,
    api: vi.fn(),
    getToken: vi.fn(() => null),
    onTokenChange: vi.fn(() => () => undefined),
    wsUrl: (p: string) => `ws://test${p}`,
  };
});

vi.mock('../../pwa/snapshotStore', () => ({
  loadSnapshot: vi.fn(async () => null),
  saveSnapshot: vi.fn(async () => undefined),
}));

class FakeWS {
  static all: FakeWS[] = [];
  readyState = 0;
  onopen: ((e: unknown) => void) | null = null;
  onmessage: ((e: { data: unknown }) => void) | null = null;
  onclose: ((e: { code: number }) => void) | null = null;
  onerror: ((e: unknown) => void) | null = null;
  sent: string[] = [];
  constructor(readonly url: string) {
    FakeWS.all.push(this);
  }
  send(d: string) {
    this.sent.push(d);
  }
  close() {
    this.readyState = 3;
  }
  open() {
    this.readyState = 1;
    this.onopen?.({});
  }
  push(frame: ServerEvent | { type: string; [k: string]: unknown }) {
    this.onmessage?.({ data: JSON.stringify(frame) });
  }
  drop() {
    this.readyState = 3;
    this.onclose?.({ code: 1006 });
  }
}
const lastWs = () => FakeWS.all[FakeWS.all.length - 1]!;

const mockedApi = vi.mocked(api);
const mockedLoad = vi.mocked(loadSnapshot);
const mockedSave = vi.mocked(saveSnapshot);

const ballAt = (seq: number, over: Partial<Ball> = {}): Ball =>
  makeBall({ seq, ts: T0 + seq * 2500, over: Math.floor((seq - 1) / 6), ball: ((seq - 1) % 6) + 1, ...over });

function snapshotOf(lastSeq: number, extra: Partial<SnapshotResponse> = {}): SnapshotResponse {
  const balls = Array.from({ length: lastSeq }, (_, i) => ballAt(i + 1));
  return { match: makeMatch({ lastSeq }), balls, lastSeq, serverTime: Date.now(), prediction: { open: null }, viewers: 7, summaries: [], ...extra };
}

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

let live: LiveApi;
function Probe() {
  live = useLive();
  return null;
}

const flush = (ms = 0) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));
const mount = async (matchId = 'demo') => {
  render(h(LiveProvider, { matchId, children: h(Probe) }));
  await flush();
};
const frame = (f: ServerEvent | { type: string; [k: string]: unknown }, ws = lastWs()) => {
  act(() => {
    ws.push(f);
  });
};

function routes(map: Record<string, () => unknown>) {
  mockedApi.mockImplementation(async (path: string) => {
    const key = Object.keys(map).find((k) => path.endsWith(k));
    if (!key) throw new ApiError(404, 'not_found', 'not found');
    return map[key]!() as never;
  });
}

beforeEach(() => {
  vi.useFakeTimers();
  FakeWS.all = [];
  vi.stubGlobal('WebSocket', FakeWS);
  mockedApi.mockReset();
  mockedLoad.mockReset();
  mockedLoad.mockResolvedValue(null);
  mockedSave.mockClear();
  vi.mocked(onTokenChange).mockClear();
  resetServerClock();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('matchIdFromLocation', () => {
  it('reads ?match= and falls back to the demo match', () => {
    expect(matchIdFromLocation('?match=final-2026')).toBe('final-2026');
    expect(matchIdFromLocation('?match=%20abc%20')).toBe('abc');
    expect(matchIdFromLocation('')).toBe('demo');
    expect(matchIdFromLocation('?match=')).toBe('demo');
    expect(matchIdFromLocation(`?match=${'x'.repeat(80)}`)).toBe('demo');
  });
});

describe('LiveProvider loading', () => {
  it('paints the cached scoreboard as stale at once, then replaces it with the snapshot and only then opens the socket', async () => {
    const cached: StoredSnapshot = { matchId: 'demo', savedAt: T0 - 90_000, match: makeMatch(), balls: [ballAt(1), ballAt(2), ballAt(3)], lastSeq: 3 };
    mockedLoad.mockResolvedValue(cached);
    const snap = deferred<SnapshotResponse>();
    routes({ '/snapshot': () => snap.promise });
    await mount();

    expect(live.loading).toBe(false);
    expect(live.error).toBeNull();
    expect(live.stale).toBe(true);
    expect(live.updatedAt).toBe(T0 - 90_000);
    expect(live.balls).toHaveLength(3);
    expect(FakeWS.all).toHaveLength(0);

    snap.resolve(snapshotOf(5, { viewers: 41 }));
    await flush();
    expect(live.stale).toBe(false);
    expect(live.lastSeq).toBe(5);
    expect(live.balls).toHaveLength(5);
    expect(live.viewers).toBe(41);
    expect(FakeWS.all).toHaveLength(1);
    expect(lastWs().url).toBe('ws://test/ws?matchId=demo&since=5');
  });

  it('is loading only while nothing is cached, and reports an error only when there is nothing to show', async () => {
    routes({ '/snapshot': () => Promise.reject(new ApiError(0, 'network_error', 'Cannot reach the server. Check your connection.')) });
    await mount();
    expect(live.match).toBeNull();
    expect(live.loading).toBe(false);
    expect(live.error).toBe('Cannot reach the server. Check your connection.');
    expect(FakeWS.all).toHaveLength(0);

    routes({ '/snapshot': async () => snapshotOf(2) });
    await act(async () => {
      await live.refresh();
    });
    await flush();
    expect(live.error).toBeNull();
    expect(live.match).not.toBeNull();
    expect(FakeWS.all).toHaveLength(1);
  });

  it('shows loading until the first response arrives', async () => {
    const snap = deferred<SnapshotResponse>();
    routes({ '/snapshot': () => snap.promise });
    await mount();
    expect(live.loading).toBe(true);
    expect(live.error).toBeNull();
    snap.resolve(snapshotOf(1));
    await flush();
    expect(live.loading).toBe(false);
  });

  it('keeps retrying a failed first load with a growing delay and recovers by itself', async () => {
    let calls = 0;
    routes({
      '/snapshot': async () => {
        calls += 1;
        if (calls <= 2) throw new ApiError(0, 'network_error', 'Cannot reach the server. Check your connection.');
        return snapshotOf(3);
      },
    });
    await mount();
    expect(calls).toBe(1);
    expect(live.error).toBe('Cannot reach the server. Check your connection.');
    expect(live.connection).toBe('reconnecting');

    await flush(1900);
    expect(calls).toBe(1);
    await flush(200);
    expect(calls).toBe(2);
    // the error stays on screen between attempts instead of flashing the skeleton
    expect(live.error).not.toBeNull();
    expect(live.loading).toBe(false);

    await flush(3800);
    expect(calls).toBe(2);
    await flush(200);
    expect(calls).toBe(3);
    expect(live.error).toBeNull();
    expect(live.match).not.toBeNull();
    expect(live.lastSeq).toBe(3);
    expect(FakeWS.all).toHaveLength(1);

    await flush(60_000);
    expect(calls).toBe(3);
  });

  it('does not retry an unknown match and reports the connection as offline', async () => {
    let calls = 0;
    routes({
      '/snapshot': async () => {
        calls += 1;
        throw new ApiError(404, 'match_not_found', 'Match nope not found');
      },
    });
    await mount('nope');
    expect(live.error).toBe('Match nope not found');
    expect(live.connection).toBe('offline');
    await flush(60_000);
    expect(calls).toBe(1);
  });

  it('refreshes the snapshot when the socket goes live while the cached copy is still on screen', async () => {
    mockedLoad.mockResolvedValue({ matchId: 'demo', savedAt: T0, match: makeMatch(), balls: [ballAt(1), ballAt(2)], lastSeq: 2 });
    let healthy = false;
    routes({
      '/snapshot': async () => {
        if (!healthy) throw new ApiError(0, 'network_error', 'offline');
        return snapshotOf(9);
      },
    });
    await mount();
    expect(live.stale).toBe(true);
    expect(lastWs().url).toContain('since=2');

    healthy = true;
    act(() => lastWs().open());
    await flush(20);
    expect(live.stale).toBe(false);
    expect(live.lastSeq).toBe(9);
  });

  it('keeps the cached scoreboard without an error when the network is down, and still tries to go live', async () => {
    mockedLoad.mockResolvedValue({ matchId: 'demo', savedAt: T0, match: makeMatch(), balls: [ballAt(1), ballAt(2)], lastSeq: 2 });
    routes({ '/snapshot': () => Promise.reject(new ApiError(0, 'network_error', 'offline')) });
    await mount();
    expect(live.error).toBeNull();
    expect(live.stale).toBe(true);
    expect(live.balls).toHaveLength(2);
    expect(FakeWS.all).toHaveLength(1);
    expect(lastWs().url).toContain('since=2');
  });

  it('gives up on a snapshot request that hangs', async () => {
    mockedApi.mockImplementation((_path: string, opts?: { signal?: AbortSignal }) => {
      return new Promise((_res, rej) => {
        opts?.signal?.addEventListener('abort', () => rej(Object.assign(new Error('aborted'), { name: 'AbortError' })));
      }) as never;
    });
    await mount();
    expect(live.loading).toBe(true);
    await flush(8000);
    expect(live.error).toBe('The server took too long to respond.');
  });
});

describe('LiveProvider realtime', () => {
  async function liveAt(lastSeq = 5) {
    routes({ '/snapshot': async () => snapshotOf(lastSeq), [`/api/matches/demo`]: async () => ({ match: makeMatch({ viewers: 99 }), serverTime: Date.now() }) });
    await mount();
    act(() => lastWs().open());
    return lastWs();
  }

  it('goes live on open, appends balls, forwards every frame and drops duplicates', async () => {
    const ws = await liveAt(5);
    expect(live.connection).toBe('live');
    const events: ServerEvent[] = [];
    act(() => void live.subscribe((e) => events.push(e)));

    frame(ballAt(6), ws);
    await flush(20);
    expect(live.balls).toHaveLength(6);
    expect(live.lastSeq).toBe(6);

    frame(ballAt(6), ws);
    await flush(20);
    expect(live.balls).toHaveLength(6);

    frame({ type: 'chat', matchId: 'demo', message: { id: 1, matchId: 'demo', userId: 'u', name: 'A', text: 'hi', ts: T0 } }, ws);
    frame({ type: 'over', matchId: 'demo', over: { matchId: 'demo', game: 1, innings: 1, over: 0, runs: 3, wickets: 0, legalBalls: 6, complete: true, bucket: '0-5', bowler: 'x', ts: T0 }, prediction: null }, ws);
    expect(events.map((e) => e.type)).toEqual(['ball', 'chat', 'over']);
  });

  it('updates commentary of a ball, and applies commentary that arrives before its ball', async () => {
    const ws = await liveAt(5);
    frame({ type: 'commentary', matchId: 'demo', seq: 5, text: 'AI line five', source: 'llm' }, ws);
    await flush(20);
    expect(live.balls[4]!.commentary).toBe('AI line five');
    expect(live.balls[4]!.commentarySource).toBe('llm');

    frame({ type: 'commentary', matchId: 'demo', seq: 6, text: 'early AI line', source: 'llm' }, ws);
    await flush(20);
    expect(live.balls).toHaveLength(5);
    frame(ballAt(6, { commentary: 'template', commentarySource: 'template' }), ws);
    await flush(20);
    expect(live.balls[5]!.commentary).toBe('early AI line');
  });

  it('starts a new game array on rollover, keeping only the latest game', async () => {
    const ws = await liveAt(5);
    frame(ballAt(6, { game: 2 }), ws);
    await flush(20);
    expect(live.balls.map((b) => [b.seq, b.game])).toEqual([[6, 2]]);
    expect(live.game.game).toBe(2);
  });

  it('reloads the match details when a new game starts, so the teams and title follow the rollover', async () => {
    const ws = await liveAt(5);
    const del = { code: 'DEL', name: 'Delhi Dragons', color: '#ef4444' };
    const kol = { code: 'KOL', name: 'Kolkata Kestrels', color: '#8b5cf6' };
    routes({
      '/snapshot': async () => snapshotOf(5),
      '/api/matches/demo': async () => ({ match: makeMatch({ game: 2, title: 'Delhi Dragons v Kolkata Kestrels', teams: { home: del, away: kol }, viewers: 50 }), serverTime: Date.now() }),
    });
    frame(ballAt(6, { game: 2, battingTeam: 'DEL', bowlingTeam: 'KOL' }), ws);
    await flush(20);
    expect(live.match?.teams.home.code).toBe('DEL');
    expect(live.match?.title).toBe('Delhi Dragons v Kolkata Kestrels');
    expect(live.viewers).toBe(50);
    const matchCalls = () => mockedApi.mock.calls.filter(([p]) => String(p) === '/api/matches/demo').length;
    expect(matchCalls()).toBe(1);
    // later balls of the same game do not fetch again
    frame(ballAt(7, { game: 2 }), ws);
    await flush(20);
    expect(matchCalls()).toBe(1);
  });

  it('refreshes the snapshot once when a seq is skipped, without applying the out-of-order ball', async () => {
    const ws = await liveAt(5);
    const snapshotCalls = () => mockedApi.mock.calls.filter(([p]) => String(p).endsWith('/snapshot')).length;
    expect(snapshotCalls()).toBe(1);
    routes({ '/snapshot': async () => snapshotOf(8), '/api/matches/demo': async () => ({ match: makeMatch({ viewers: 99 }), serverTime: Date.now() }) });
    act(() => {
      ws.push(ballAt(8));
      ws.push(ballAt(9));
    });
    await flush(20);
    expect(snapshotCalls()).toBe(2);
    expect(live.lastSeq).toBe(8);
    expect(live.balls).toHaveLength(8);
    frame(ballAt(9), ws);
    await flush(20);
    expect(live.lastSeq).toBe(9);
  });

  it('reloads the snapshot on a resync frame', async () => {
    const ws = await liveAt(5);
    routes({ '/snapshot': async () => snapshotOf(12), '/api/matches/demo': async () => ({ match: makeMatch(), serverTime: Date.now() }) });
    frame({ type: 'resync', matchId: 'demo', reason: 'too_far_behind', lastSeq: 12 }, ws);
    await flush(20);
    expect(live.lastSeq).toBe(12);
  });

  it('reconnects with exponential backoff and always asks to replay from lastSeq', async () => {
    const ws = await liveAt(5);
    frame(ballAt(6), ws);
    frame(ballAt(7), ws);
    await flush(20);
    act(() => ws.drop());
    expect(live.connection).toBe('reconnecting');
    await flush(500);
    expect(FakeWS.all).toHaveLength(2);
    expect(lastWs().url).toBe('ws://test/ws?matchId=demo&since=7');
    act(() => lastWs().drop());
    await flush(1000);
    expect(FakeWS.all).toHaveLength(3);
    expect(lastWs().url).toContain('since=7');
    act(() => lastWs().open());
    expect(live.connection).toBe('live');
  });

  it('reconnects when the auth token changes', async () => {
    await liveAt(5);
    const listener = vi.mocked(onTokenChange).mock.calls[0]![0];
    act(() => listener('new-token'));
    expect(FakeWS.all).toHaveLength(2);
  });

  it('reconnects when the browser comes back online and reports offline while it is away', async () => {
    await liveAt(5);
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
    act(() => void window.dispatchEvent(new Event('offline')));
    expect(live.connection).toBe('offline');
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(true);
    act(() => void window.dispatchEvent(new Event('online')));
    expect(FakeWS.all).toHaveLength(2);
    act(() => lastWs().open());
    expect(live.connection).toBe('live');
  });

  it('forces a reconnect after 15 s without a frame while the match is ticking', async () => {
    await liveAt(5);
    await flush(14_999);
    expect(FakeWS.all).toHaveLength(1);
    await flush(1);
    expect(FakeWS.all).toHaveLength(2);
    expect(live.connection).toBe('reconnecting');
  });

  it('derives the game, the prediction window and the ball interval from the balls', async () => {
    const ws = await liveAt(5);
    frame(ballAt(6), ws);
    frame(ballAt(7), ws);
    await flush(20);
    expect(live.game.current?.legalBalls).toBe(7);
    expect(live.predictionOpen).toEqual({ innings: 1, over: 2 });
    expect(live.ballIntervalMs).toBe(2500);
  });

  it('refreshes the viewer count by polling every 60 seconds as a fallback', async () => {
    await liveAt(5);
    expect(live.viewers).toBe(7);
    await flush(15_000);
    expect(live.viewers).toBe(7);
    await flush(45_000);
    expect(live.viewers).toBe(99);
  });

  it('takes the viewer count from a viewers frame for the same match and ignores others and bad values', async () => {
    const ws = await liveAt(5);
    frame({ type: 'viewers', matchId: 'demo', viewers: 1234 }, ws);
    await flush(20);
    expect(live.viewers).toBe(1234);
    frame({ type: 'viewers', matchId: 'other', viewers: 5 }, ws);
    frame({ type: 'viewers', matchId: 'demo', viewers: -3 }, ws);
    frame({ type: 'viewers', matchId: 'demo', viewers: 'many' }, ws);
    await flush(20);
    expect(live.viewers).toBe(1234);
  });

  it('keeps its clock estimate from serverTime so live detection survives a wrong device clock', async () => {
    routes({ '/snapshot': async () => snapshotOf(1, { serverTime: Date.now() + 3_600_000 }) });
    await mount();
    expect(serverNow() - Date.now()).toBeGreaterThan(3_599_000);
  });
});

describe('LiveProvider persistence', () => {
  it('keeps saving while updates arrive faster than the delay (a debounce would starve)', async () => {
    routes({ '/snapshot': async () => snapshotOf(5) });
    await mount();
    const ws = lastWs();
    act(() => ws.open());
    for (let i = 1; i <= 8; i++) {
      const seq = 5 + Math.ceil(i / 2);
      frame(i % 2 === 1 ? ballAt(seq) : { type: 'commentary', matchId: 'demo', seq, text: `AI ${i}`, source: 'llm' }, ws);
      await flush(700);
    }
    expect(mockedSave.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(mockedSave.mock.calls[mockedSave.mock.calls.length - 1]![0].lastSeq).toBeGreaterThanOrEqual(8);
  });

  it('saves a fresh snapshot (debounced) but never re-saves the cache it painted', async () => {
    routes({ '/snapshot': async () => snapshotOf(4) });
    await mount();
    expect(mockedSave).not.toHaveBeenCalled();
    await flush(1999);
    expect(mockedSave).not.toHaveBeenCalled();
    await flush(1);
    expect(mockedSave).toHaveBeenCalledTimes(1);
    const saved = mockedSave.mock.calls[0]![0];
    expect(saved).toMatchObject({ matchId: 'demo', lastSeq: 4 });
    expect(saved.balls).toHaveLength(4);
    expect(typeof saved.savedAt).toBe('number');
  });

  it('does not write anything when only the stale cache is on screen', async () => {
    mockedLoad.mockResolvedValue({ matchId: 'demo', savedAt: T0, match: makeMatch(), balls: [ballAt(1)], lastSeq: 1 });
    routes({ '/snapshot': () => Promise.reject(new ApiError(0, 'network_error', 'offline')) });
    await mount();
    await flush(5000);
    expect(live.stale).toBe(true);
    expect(mockedSave).not.toHaveBeenCalled();
  });
});
