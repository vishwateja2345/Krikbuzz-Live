import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ServerEvent } from '../../../shared/types';
import type { ConnectionState } from '../context';
import {
  BACKOFF_MAX_MS,
  LiveSocket,
  MIN_STABLE_MS,
  PING_MS,
  RESUME_STALE_MS,
  WATCHDOG_MS,
  backoffDelay,
  livePath,
  type Timers,
  type WebSocketLike,
} from '../socket';

describe('backoffDelay', () => {
  it('doubles from 500 ms up to the 15 s cap (no jitter taken off)', () => {
    const schedule = Array.from({ length: 8 }, (_, attempt) => backoffDelay(attempt, () => 1));
    expect(schedule).toEqual([500, 1000, 2000, 4000, 8000, 15000, 15000, 15000]);
  });

  it('randomises the upper half of each delay', () => {
    expect(backoffDelay(0, () => 0)).toBe(250);
    expect(backoffDelay(3, () => 0)).toBe(2000);
    expect(backoffDelay(10, () => 0)).toBe(BACKOFF_MAX_MS / 2);
    for (let i = 0; i < 50; i++) {
      const d = backoffDelay(2);
      expect(d).toBeGreaterThanOrEqual(1000);
      expect(d).toBeLessThanOrEqual(2000);
    }
  });
});

describe('livePath', () => {
  it('always carries matchId and since, and the token only when present', () => {
    expect(livePath({ matchId: 'demo', since: 0, token: null })).toBe('/ws?matchId=demo&since=0');
    expect(livePath({ matchId: 'demo', since: 42, token: 'a.b+c' })).toBe('/ws?matchId=demo&since=42&token=a.b%2Bc');
    expect(livePath({ matchId: 'a b', since: 7.9, token: null })).toBe('/ws?matchId=a%20b&since=7');
  });
});

class FakeSocket implements WebSocketLike {
  static all: FakeSocket[] = [];
  readyState = 0;
  onopen: ((e: unknown) => void) | null = null;
  onmessage: ((e: { data: unknown }) => void) | null = null;
  onclose: ((e: { code: number }) => void) | null = null;
  onerror: ((e: unknown) => void) | null = null;
  sent: string[] = [];
  closed = false;
  constructor(readonly url: string) {
    FakeSocket.all.push(this);
  }
  send(data: string) {
    this.sent.push(data);
  }
  close() {
    this.closed = true;
    this.readyState = 3;
  }
  open() {
    this.readyState = 1;
    this.onopen?.({});
  }
  message(frame: unknown) {
    this.onmessage?.({ data: typeof frame === 'string' ? frame : JSON.stringify(frame) });
  }
  drop() {
    this.readyState = 3;
    this.onclose?.({ code: 1006 });
  }
}

/** Manual clock: timers only fire when the test advances time. */
class FakeClock implements Timers {
  now = 1_000_000;
  private next = 1;
  private timers = new Map<number, { at: number; fn: () => void }>();
  setTimeout(fn: () => void, ms: number) {
    const id = this.next++;
    this.timers.set(id, { at: this.now + ms, fn });
    return id;
  }
  clearTimeout(handle: unknown) {
    this.timers.delete(handle as number);
  }
  advance(ms: number) {
    const end = this.now + ms;
    for (;;) {
      let nextId: number | null = null;
      let nextAt = Infinity;
      for (const [id, t] of this.timers) {
        if (t.at <= end && t.at < nextAt) {
          nextAt = t.at;
          nextId = id;
        }
      }
      if (nextId === null) break;
      const t = this.timers.get(nextId)!;
      this.timers.delete(nextId);
      this.now = Math.max(this.now, t.at);
      t.fn();
    }
    this.now = end;
  }
  get pending() {
    return this.timers.size;
  }
}

interface Harness {
  clock: FakeClock;
  sock: LiveSocket;
  frames: ServerEvent[];
  states: ConnectionState[];
  seq: { value: number };
  online: { value: boolean };
  ticking: { value: boolean };
  last(): FakeSocket;
}

function harness(opts: { random?: () => number } = {}): Harness {
  const clock = new FakeClock();
  const frames: ServerEvent[] = [];
  const states: ConnectionState[] = [];
  const seq = { value: 0 };
  const online = { value: true };
  const ticking = { value: true };
  const sock = new LiveSocket({
    buildUrl: () => `ws://x/ws?matchId=demo&since=${seq.value}`,
    onFrame: (f) => frames.push(f),
    onState: (s) => states.push(s),
    isTicking: () => ticking.value,
    isOnline: () => online.value,
    createSocket: (url) => new FakeSocket(url),
    timers: clock,
    now: () => clock.now,
    random: opts.random ?? (() => 1),
  });
  return { clock, sock, frames, states, seq, online, ticking, last: () => FakeSocket.all[FakeSocket.all.length - 1]! };
}

const ballFrame = (n: number) => ({ type: 'ball', seq: n });

beforeEach(() => {
  FakeSocket.all = [];
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('LiveSocket reconnect', () => {
  it('connects once, goes live on open and forwards parsed frames (not pongs or junk)', () => {
    const h = harness();
    h.sock.start();
    expect(FakeSocket.all).toHaveLength(1);
    expect(h.last().url).toContain('since=0');
    expect(h.sock.connection).toBe('connecting');
    h.last().open();
    expect(h.sock.connection).toBe('live');
    h.last().message(ballFrame(1));
    h.last().message({ type: 'pong', t: 1 });
    h.last().message('not json');
    h.last().message('"just a string"');
    h.last().message({ nope: true });
    expect(h.frames).toEqual([ballFrame(1)]);
  });

  it('retries with the backoff schedule and always asks for since=lastSeq', () => {
    const h = harness();
    h.sock.start();
    h.last().open();
    h.seq.value = 5;
    h.last().drop();
    expect(h.sock.connection).toBe('reconnecting');
    expect(FakeSocket.all).toHaveLength(1);

    h.clock.advance(499);
    expect(FakeSocket.all).toHaveLength(1);
    h.clock.advance(1);
    expect(FakeSocket.all).toHaveLength(2);
    expect(h.last().url).toContain('since=5');

    // the retry fails before opening: the delays keep growing
    h.seq.value = 6;
    h.last().drop();
    h.clock.advance(999);
    expect(FakeSocket.all).toHaveLength(2);
    h.clock.advance(1);
    expect(FakeSocket.all).toHaveLength(3);
    expect(h.last().url).toContain('since=6');

    h.last().drop();
    h.clock.advance(1999);
    expect(FakeSocket.all).toHaveLength(3);
    h.clock.advance(1);
    expect(FakeSocket.all).toHaveLength(4);
  });

  it('resets the backoff after a successful open that stays up', () => {
    const h = harness();
    h.sock.start();
    h.last().drop();
    h.clock.advance(500);
    h.last().drop();
    h.clock.advance(1000);
    h.last().drop();
    h.clock.advance(2000);
    expect(FakeSocket.all).toHaveLength(4);
    h.last().open();
    h.clock.advance(MIN_STABLE_MS);
    h.last().drop();
    expect(h.sock.connection).toBe('reconnecting');
    h.clock.advance(500);
    expect(FakeSocket.all).toHaveLength(5);
  });

  it('does not reset the backoff when the connection drops right after opening', () => {
    const h = harness();
    h.sock.start();
    h.last().drop();
    h.clock.advance(500);
    h.last().drop();
    h.clock.advance(1000);
    expect(FakeSocket.all).toHaveLength(3);
    h.last().open();
    h.last().drop();
    h.clock.advance(1999);
    expect(FakeSocket.all).toHaveLength(3);
    h.clock.advance(1);
    expect(FakeSocket.all).toHaveLength(4);
  });

  it('treats an error like a close without scheduling twice', () => {
    const h = harness();
    h.sock.start();
    h.last().open();
    h.last().onerror?.({});
    h.last().onclose?.({ code: 1006 });
    expect(h.clock.pending).toBe(1);
    h.clock.advance(500);
    expect(FakeSocket.all).toHaveLength(2);
  });

  it('reports the state changes in order', () => {
    const h = harness();
    h.sock.start();
    h.last().open();
    h.last().drop();
    h.clock.advance(500);
    h.last().open();
    expect(h.states).toEqual(['live', 'reconnecting', 'live']);
  });
});

describe('LiveSocket watchdog and heartbeat', () => {
  it('forces a reconnect after 15 s of silence while the match is ticking', () => {
    const h = harness();
    h.sock.start();
    h.last().open();
    h.clock.advance(WATCHDOG_MS - 1);
    expect(FakeSocket.all).toHaveLength(1);
    h.seq.value = 9;
    h.clock.advance(1);
    expect(h.sock.connection).toBe('reconnecting');
    expect(FakeSocket.all).toHaveLength(2);
    expect(FakeSocket.all[0]!.closed).toBe(true);
    expect(h.last().url).toContain('since=9');
  });

  it('any frame restarts the silence timer', () => {
    const h = harness();
    h.sock.start();
    h.last().open();
    for (let i = 1; i <= 4; i++) {
      h.clock.advance(WATCHDOG_MS - 1000);
      h.last().message(ballFrame(i));
    }
    expect(FakeSocket.all).toHaveLength(1);
    expect(h.sock.connection).toBe('live');
  });

  it('leaves a quiet connection alone when the match is not ticking by itself', () => {
    const h = harness();
    h.ticking.value = false;
    h.sock.start();
    h.last().open();
    h.clock.advance(WATCHDOG_MS * 4);
    expect(FakeSocket.all).toHaveLength(1);
    expect(h.sock.connection).toBe('live');
  });

  it('pings a silent connection so a quiet match still gets frames, and each pong keeps it alive', () => {
    const h = harness();
    h.sock.start();
    h.last().open();
    for (let round = 1; round <= 5; round++) {
      h.clock.advance(PING_MS);
      expect(h.last().sent).toHaveLength(round);
      expect(h.last().sent.every((m) => m === 'ping')).toBe(true);
      h.last().message({ type: 'pong', t: round });
    }
    expect(FakeSocket.all).toHaveLength(1);
    expect(h.sock.connection).toBe('live');
  });

  it('does not ping while frames keep arriving', () => {
    const h = harness();
    h.sock.start();
    h.last().open();
    for (let i = 1; i <= 8; i++) {
      h.clock.advance(2500);
      h.last().message(ballFrame(i));
    }
    expect(h.last().sent).toEqual([]);
  });
});

describe('LiveSocket network and tab signals', () => {
  it('waits while offline and connects as soon as the network is back', () => {
    const h = harness();
    h.online.value = false;
    h.sock.start();
    expect(FakeSocket.all).toHaveLength(0);
    expect(h.sock.connection).toBe('offline');
    h.online.value = true;
    h.sock.notifyOnline();
    expect(FakeSocket.all).toHaveLength(1);
    h.last().open();
    expect(h.sock.connection).toBe('live');
  });

  it('goes offline without retry timers when the browser reports offline, then reconnects immediately', () => {
    const h = harness();
    h.sock.start();
    h.last().open();
    h.online.value = false;
    h.sock.notifyOffline();
    expect(h.sock.connection).toBe('offline');
    expect(FakeSocket.all[0]!.closed).toBe(true);
    expect(h.clock.pending).toBe(0);
    h.online.value = true;
    h.seq.value = 3;
    h.sock.notifyOnline();
    expect(FakeSocket.all).toHaveLength(2);
    expect(h.last().url).toContain('since=3');
  });

  it('skips the backoff wait when the tab becomes visible during a retry', () => {
    const h = harness();
    h.sock.start();
    h.last().open();
    h.last().drop();
    h.clock.advance(250);
    h.sock.notifyVisible();
    expect(FakeSocket.all).toHaveLength(2);
  });

  it('keeps a socket that spoke recently when the tab becomes visible, but reconnects a stale one', () => {
    const h = harness();
    h.sock.start();
    h.last().open();
    h.last().message(ballFrame(1));
    h.clock.advance(1000);
    h.sock.notifyVisible();
    expect(FakeSocket.all).toHaveLength(1);
    h.clock.advance(RESUME_STALE_MS);
    h.sock.notifyVisible();
    expect(FakeSocket.all).toHaveLength(2);
  });

  it('reconnectNow replaces a live socket (token change)', () => {
    const h = harness();
    h.sock.start();
    h.last().open();
    h.sock.reconnectNow();
    expect(FakeSocket.all).toHaveLength(2);
    expect(FakeSocket.all[0]!.closed).toBe(true);
    // the old socket closing must not schedule another retry
    FakeSocket.all[0]!.onclose?.({ code: 1000 });
    h.clock.advance(60_000);
    expect(FakeSocket.all).toHaveLength(2);
  });

  it('stop cancels timers and ignores late events', () => {
    const h = harness();
    h.sock.start();
    h.last().open();
    const ws = h.last();
    h.sock.stop();
    expect(ws.closed).toBe(true);
    expect(h.clock.pending).toBe(0);
    ws.message(ballFrame(1));
    ws.drop();
    h.clock.advance(60_000);
    expect(FakeSocket.all).toHaveLength(1);
    expect(h.frames).toEqual([]);
  });
});

