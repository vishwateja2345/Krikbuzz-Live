import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { MemoryLimiter, RedisLimiter, createLimiter, type Limiter } from '../../src/server/services/rateLimit';
import { silentLog, sleep } from '../helpers/db';

describe('MemoryLimiter', () => {
  let now = 1_000_000;
  const clock = () => now;
  let lim: MemoryLimiter;
  const fresh = () => {
    now = 1_000_000;
    lim = new MemoryLimiter(clock);
    return lim;
  };
  afterEach(async () => {
    await lim?.close();
  });

  it('allows `limit` acquisitions per window and rejects the rest with an exact retry hint', async () => {
    fresh();
    for (let i = 0; i < 5; i++) {
      const r = await lim.acquire('k', 5, 10_000);
      expect(r).toMatchObject({ ok: true, retryAfterMs: 0 });
      expect(r.token).not.toBe('');
      now += 100;
    }
    const denied = await lim.acquire('k', 5, 10_000);
    expect(denied).toEqual({ ok: false, retryAfterMs: 1_000_000 + 10_000 - now, token: '' });
    expect(denied.retryAfterMs).toBe(9_500);
  });

  it('slides: a slot frees up exactly when the oldest hit leaves the window', async () => {
    fresh();
    await lim.acquire('k', 2, 1000); // t = 0
    now += 400;
    await lim.acquire('k', 2, 1000); // t = 400
    now += 599; // t = 999: the first hit is 999 ms old, still inside
    expect((await lim.acquire('k', 2, 1000)).ok).toBe(false);
    now += 1; // t = 1000: the first hit is exactly one window old and no longer counts
    expect((await lim.acquire('k', 2, 1000)).ok).toBe(true);
    expect((await lim.acquire('k', 2, 1000)).ok).toBe(false);
    now += 400; // the second hit (t = 400) expires
    expect((await lim.acquire('k', 2, 1000)).ok).toBe(true);
  });

  it('keeps keys independent and honours a different window per key', async () => {
    fresh();
    expect((await lim.acquire('a', 1, 1000)).ok).toBe(true);
    expect((await lim.acquire('a', 1, 1000)).ok).toBe(false);
    expect((await lim.acquire('b', 1, 1000)).ok).toBe(true);
    expect((await lim.acquire('c', 1, 60_000)).ok).toBe(true);
    now += 2000;
    expect((await lim.acquire('a', 1, 1000)).ok).toBe(true);
    expect((await lim.acquire('c', 1, 60_000)).ok).toBe(false);
  });

  it('release() hands exactly that slot back and ignores unknown or empty tokens', async () => {
    fresh();
    const a = await lim.acquire('k', 2, 10_000);
    const b = await lim.acquire('k', 2, 10_000);
    expect((await lim.acquire('k', 2, 10_000)).ok).toBe(false);
    await lim.release('k', a.token);
    await lim.release('k', 'not-a-token');
    await lim.release('k', '');
    await lim.release('unknown-key', b.token);
    const c = await lim.acquire('k', 2, 10_000);
    expect(c.ok).toBe(true);
    expect((await lim.acquire('k', 2, 10_000)).ok).toBe(false);
    await lim.release('k', a.token); // releasing twice must not free a second slot
    expect((await lim.acquire('k', 2, 10_000)).ok).toBe(false);
  });

  it('cannot be exceeded by a burst of concurrent acquisitions', async () => {
    fresh();
    const out = await Promise.all(Array.from({ length: 60 }, () => lim.acquire('burst', 5, 10_000)));
    expect(out.filter((r) => r.ok)).toHaveLength(5);
    expect(new Set(out.filter((r) => r.ok).map((r) => r.token)).size).toBe(5);
  });

  it('denies everything for a limit of 0 without throwing, and gives a usable hint when the limit is lowered', async () => {
    fresh();
    expect(await lim.acquire('zero', 0, 5000)).toEqual({ ok: false, retryAfterMs: 5000, token: '' });
    expect((await lim.acquire('zero', -3, 5000)).ok).toBe(false);
    for (let i = 0; i < 4; i++) {
      await lim.acquire('lowered', 4, 1000);
      now += 100;
    }
    // hits at 0, 100, 200, 300; now = 400. With a limit of 2 only one hit may remain, so the three oldest must expire: the
    // third (t = 200) leaves the 1000 ms window at t = 1200, i.e. 800 ms from now
    const r = await lim.acquire('lowered', 2, 1000);
    expect(r.ok).toBe(false);
    expect(r.retryAfterMs).toBe(800);
  });

  it('sweeps idle keys', async () => {
    fresh();
    await lim.acquire('idle', 5, 1000);
    await lim.acquire('busy', 5, 60_000);
    now += 5000;
    (lim as unknown as { sweep(): void }).sweep();
    const hits = (lim as unknown as { hits: Map<string, unknown[]> }).hits;
    expect([...hits.keys()]).toEqual(['busy']);
  });
});

describe('createLimiter / RedisLimiter fallback', () => {
  const open: Limiter[] = [];
  afterEach(async () => {
    for (const l of open.splice(0)) await l.close();
  });

  it('uses the in-memory limiter without a Redis URL', async () => {
    const l = createLimiter(undefined, silentLog);
    open.push(l);
    expect(l.kind).toBe('memory');
  });

  it('degrades to per-instance limiting when Redis is unreachable instead of failing requests', async () => {
    const l = createLimiter('redis://127.0.0.1:5279', silentLog); // nothing listens there
    open.push(l);
    expect(l.kind).toBe('redis');
    const out = await Promise.all(Array.from({ length: 8 }, () => l.acquire('down', 5, 10_000)));
    expect(out.filter((r) => r.ok)).toHaveLength(5);
    const ok = out.find((r) => r.ok)!;
    await l.release('down', ok.token);
    expect((await l.acquire('down', 5, 10_000)).ok).toBe(true);
  });
});

// Opt-in: TEST_REDIS_URL=redis://127.0.0.1:6392 npx vitest run test/unit/rateLimit.test.ts
describe.skipIf(!process.env.TEST_REDIS_URL)('RedisLimiter (live Redis, Lua script)', () => {
  const open: RedisLimiter[] = [];
  const make = async () => {
    const l = new RedisLimiter(process.env.TEST_REDIS_URL!, silentLog);
    open.push(l);
    await sleep(100); // let the connection become ready: with the offline queue off, early commands would fall back
    return l;
  };
  afterEach(async () => {
    for (const l of open.splice(0)) await l.close();
  });

  it('enforces the limit with a retry hint and slides with the window', async () => {
    const l = await make();
    const key = `t-${randomUUID()}`;
    for (let i = 0; i < 3; i++) expect((await l.acquire(key, 3, 400)).ok).toBe(true);
    const denied = await l.acquire(key, 3, 400);
    expect(denied.ok).toBe(false);
    expect(denied.retryAfterMs).toBeGreaterThan(0);
    expect(denied.retryAfterMs).toBeLessThanOrEqual(400);
    await sleep(450);
    expect((await l.acquire(key, 3, 400)).ok).toBe(true);
  });

  it('is atomic: concurrent bursts from two instances share one budget', async () => {
    const a = await make();
    const b = await make();
    const key = `t-${randomUUID()}`;
    const out = await Promise.all(Array.from({ length: 60 }, (_, i) => (i % 2 ? a : b).acquire(key, 5, 10_000)));
    expect(out.filter((r) => r.ok)).toHaveLength(5);
  });

  it('release() returns the slot, a limit of 0 denies, and a lowered limit still answers with a hint', async () => {
    const l = await make();
    const key = `t-${randomUUID()}`;
    const first = await l.acquire(key, 1, 10_000);
    expect((await l.acquire(key, 1, 10_000)).ok).toBe(false);
    await l.release(key, first.token);
    expect((await l.acquire(key, 1, 10_000)).ok).toBe(true);
    const zero = await l.acquire(`t-${randomUUID()}`, 0, 5000);
    expect(zero).toMatchObject({ ok: false, retryAfterMs: 5000 });
    const k2 = `t-${randomUUID()}`;
    for (let i = 0; i < 4; i++) await l.acquire(k2, 4, 1000);
    const lowered = await l.acquire(k2, 2, 1000);
    expect(lowered.ok).toBe(false);
    expect(lowered.retryAfterMs).toBeGreaterThan(0);
  });
});
