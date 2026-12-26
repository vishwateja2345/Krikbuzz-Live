import { randomUUID } from 'node:crypto';
import { Redis } from 'ioredis';
import type { Logger } from '../logger';

export interface Acquire {
  ok: boolean;
  /** Milliseconds until a slot frees up (0 when ok). */
  retryAfterMs: number;
  /** Pass to release() to hand the slot back, e.g. when the request is rejected later in the pipeline. */
  token: string;
}

/** Sliding-window limiter. acquire() is atomic, so a burst of concurrent requests cannot exceed the limit. */
export interface Limiter {
  readonly kind: 'memory' | 'redis';
  acquire(key: string, limit: number, windowMs: number): Promise<Acquire>;
  release(key: string, token: string): Promise<void>;
  close(): Promise<void>;
}

export class MemoryLimiter implements Limiter {
  readonly kind = 'memory' as const;
  private readonly hits = new Map<string, Array<{ t: number; id: string }>>();
  private readonly sweeper: NodeJS.Timeout;

  constructor(private readonly now: () => number = Date.now) {
    this.sweeper = setInterval(() => this.sweep(), 30_000);
    this.sweeper.unref();
  }

  private windows = new Map<string, number>();

  async acquire(key: string, limit: number, windowMs: number): Promise<Acquire> {
    const now = this.now();
    this.windows.set(key, windowMs);
    const arr = (this.hits.get(key) ?? []).filter((h) => h.t > now - windowMs);
    if (arr.length >= limit) {
      this.hits.set(key, arr);
      // The hit whose expiry frees a slot (the oldest one, unless the limit was lowered while hits were recorded).
      const blocker = arr[arr.length - Math.max(limit, 1)];
      return { ok: false, retryAfterMs: blocker ? Math.max(1, blocker.t + windowMs - now) : windowMs, token: '' };
    }
    const id = randomUUID();
    arr.push({ t: now, id });
    this.hits.set(key, arr);
    return { ok: true, retryAfterMs: 0, token: id };
  }

  async release(key: string, token: string): Promise<void> {
    const arr = this.hits.get(key);
    if (!arr) return;
    this.hits.set(key, arr.filter((h) => h.id !== token));
  }

  private sweep(): void {
    const now = this.now();
    for (const [key, arr] of this.hits) {
      const w = this.windows.get(key) ?? 60_000;
      const live = arr.filter((h) => h.t > now - w);
      if (live.length === 0) {
        this.hits.delete(key);
        this.windows.delete(key);
      } else this.hits.set(key, live);
    }
  }

  async close(): Promise<void> {
    clearInterval(this.sweeper);
  }
}

const ACQUIRE_LUA = `
local key = KEYS[1]
local now = tonumber(ARGV[1])
local window = tonumber(ARGV[2])
local limit = tonumber(ARGV[3])
local id = ARGV[4]
redis.call('ZREMRANGEBYSCORE', key, 0, now - window)
local count = redis.call('ZCARD', key)
if count >= limit then
  if limit <= 0 then
    return {0, window}
  end
  local blocker = redis.call('ZRANGE', key, count - limit, count - limit, 'WITHSCORES')
  return {0, math.max(1, tonumber(blocker[2]) + window - now)}
end
redis.call('ZADD', key, now, id)
redis.call('PEXPIRE', key, window)
return {1, 0}
`;

/** Shared across instances: the 5-messages-per-10-seconds rule holds even when a fan's requests hit different servers. */
export class RedisLimiter implements Limiter {
  readonly kind = 'redis' as const;
  private readonly redis: Redis;
  private readonly fallback = new MemoryLimiter();

  constructor(url: string, private readonly log: Logger) {
    this.redis = new Redis(url, { maxRetriesPerRequest: 1, enableOfflineQueue: false });
    this.redis.on('error', (err) => this.log.warn({ err: err.message }, 'redis limiter error'));
  }

  async acquire(key: string, limit: number, windowMs: number): Promise<Acquire> {
    const id = randomUUID();
    try {
      const res = (await this.redis.eval(ACQUIRE_LUA, 1, `kb:rl:${key}`, Date.now(), windowMs, limit, id)) as [number, number];
      return { ok: res[0] === 1, retryAfterMs: res[0] === 1 ? 0 : Math.max(1, res[1]), token: id };
    } catch {
      // Redis down: degrade to per-instance limiting rather than failing requests.
      return this.fallback.acquire(key, limit, windowMs);
    }
  }

  async release(key: string, token: string): Promise<void> {
    if (!token) return;
    try {
      await this.redis.zrem(`kb:rl:${key}`, token);
    } catch {
      await this.fallback.release(key, token);
    }
  }

  async close(): Promise<void> {
    await this.fallback.close();
    this.redis.disconnect();
  }
}

export function createLimiter(redisUrl: string | undefined, log: Logger): Limiter {
  return redisUrl ? new RedisLimiter(redisUrl, log) : new MemoryLimiter();
}
