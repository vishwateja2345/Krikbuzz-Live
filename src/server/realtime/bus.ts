import { Redis } from 'ioredis';
import type { ServerEvent } from '../../shared/types';
import type { Logger } from '../logger';

/** What travels between instances: the event kind, the frame, and an optional single-user audience. */
export interface BusEnvelope {
  k: ServerEvent['type'];
  f: ServerEvent;
  u?: string;
}

export type BusHandler = (matchId: string, env: BusEnvelope) => void;

export interface Bus {
  readonly kind: 'local' | 'redis';
  publish(matchId: string, env: BusEnvelope): Promise<void>;
  onMessage(handler: BusHandler): void;
  start(): Promise<void>;
  healthy(): boolean;
  close(): Promise<void>;
}

/** Single-process bus: events are delivered to this instance's hub on the next microtask. */
export class LocalBus implements Bus {
  readonly kind = 'local' as const;
  private readonly handlers: BusHandler[] = [];

  constructor(private readonly log?: Logger) {}

  onMessage(handler: BusHandler): void {
    this.handlers.push(handler);
  }

  async start(): Promise<void> {}

  healthy(): boolean {
    return true;
  }

  async publish(matchId: string, env: BusEnvelope): Promise<void> {
    queueMicrotask(() => dispatch(this.handlers, matchId, env, this.log));
  }

  async close(): Promise<void> {}
}

/** One failing subscriber must neither starve the others nor crash the process from inside a bus callback. */
function dispatch(handlers: BusHandler[], matchId: string, env: BusEnvelope, log?: Logger): void {
  for (const h of handlers) {
    try {
      h(matchId, env);
    } catch (err) {
      if (log) log.error({ err: (err as Error).message, matchId }, 'bus handler failed');
      else console.error('[bus] handler failed', err);
    }
  }
}

const PREFIX = 'kb:ev:';
/** How long start-up waits for Redis before going on without it. */
const START_WAIT_MS = 3000;

/**
 * Redis pub/sub fan-out between instances. Redis delivers at most once, so the hub never trusts it for
 * correctness: it checks sequence numbers and repairs gaps from the database (see Hub).
 */
export class RedisBus implements Bus {
  readonly kind = 'redis' as const;
  private readonly handlers: BusHandler[] = [];
  private pub: Redis | undefined;
  private sub: Redis | undefined;
  private ok = false;
  private subscribed!: () => void;
  private readonly firstSubscription = new Promise<void>((resolve) => {
    this.subscribed = resolve;
  });

  constructor(
    private readonly url: string,
    private readonly log: Logger,
  ) {}

  onMessage(handler: BusHandler): void {
    this.handlers.push(handler);
  }

  async start(): Promise<void> {
    const opts = { maxRetriesPerRequest: 2, enableReadyCheck: true, lazyConnect: false, commandTimeout: 3000 } as const;
    this.pub = new Redis(this.url, opts);
    this.sub = new Redis(this.url, { ...opts, commandTimeout: undefined });
    for (const [name, c] of [['pub', this.pub], ['sub', this.sub]] as const) {
      c.on('error', (err) => this.log.warn({ err: err.message, conn: name }, 'redis error'));
      c.on('ready', () => {
        this.log.info({ conn: name }, 'redis ready');
        if (name === 'sub') void this.subscribe();
      });
      // 'close' fires on every lost connection (ioredis then reconnects); 'end' only when it gives up.
      for (const ev of ['close', 'end'] as const) {
        c.on(ev, () => {
          if (name === 'sub') this.ok = false;
        });
      }
    }
    this.sub.on('pmessage', (_pattern, channel, message) => {
      let env: BusEnvelope;
      try {
        env = JSON.parse(message) as BusEnvelope;
      } catch {
        return;
      }
      dispatch(this.handlers, channel.slice(PREFIX.length), env, this.log);
    });
    // Redis is an accelerator, not a dependency: without it the server starts anyway and subscribes once Redis answers.
    let timer: NodeJS.Timeout | undefined;
    const waited = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, START_WAIT_MS);
    });
    await Promise.race([this.firstSubscription, waited]);
    clearTimeout(timer);
    if (!this.ok) this.log.warn('Redis is not reachable: starting without it, events stay on this instance until it answers');
  }

  /** Runs on every (re)connection. */
  private async subscribe(): Promise<void> {
    try {
      await this.sub?.psubscribe(`${PREFIX}*`);
      this.ok = true;
      this.subscribed();
    } catch (err) {
      // The connection dropped meanwhile: the next 'ready' tries again.
      this.log.warn({ err: (err as Error).message }, 'redis subscribe failed');
    }
  }

  healthy(): boolean {
    return this.ok;
  }

  async publish(matchId: string, env: BusEnvelope): Promise<void> {
    if (!this.pub) throw new Error('RedisBus not started');
    // Our own fans must hear it at once when we cannot hear ourselves (no subscription) or Redis is unreachable.
    const local = !this.ok || this.pub.status !== 'ready';
    if (local) dispatch(this.handlers, matchId, env, this.log);
    if (this.pub.status !== 'ready') return;
    try {
      await this.pub.publish(`${PREFIX}${matchId}`, JSON.stringify(env));
    } catch (err) {
      // Never lose the event for our own fans. Other instances repair themselves from the DB.
      this.log.warn({ err: (err as Error).message }, 'redis publish failed');
      if (!local) dispatch(this.handlers, matchId, env, this.log);
    }
  }

  async close(): Promise<void> {
    await Promise.allSettled(
      [this.pub, this.sub].map(async (c) => {
        // quit() on a connection that is down would wait for a reconnection.
        if (c?.status === 'ready') await c.quit();
        else c?.disconnect();
      }),
    );
  }
}

export function createBus(redisUrl: string | undefined, log: Logger): Bus {
  return redisUrl ? new RedisBus(redisUrl, log) : new LocalBus(log);
}
