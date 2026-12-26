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

  onMessage(handler: BusHandler): void {
    this.handlers.push(handler);
  }

  async start(): Promise<void> {}

  healthy(): boolean {
    return true;
  }

  async publish(matchId: string, env: BusEnvelope): Promise<void> {
    queueMicrotask(() => {
      for (const h of this.handlers) h(matchId, env);
    });
  }

  async close(): Promise<void> {}
}

const PREFIX = 'kb:ev:';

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

  constructor(
    private readonly url: string,
    private readonly log: Logger,
  ) {}

  onMessage(handler: BusHandler): void {
    this.handlers.push(handler);
  }

  async start(): Promise<void> {
    const opts = { maxRetriesPerRequest: 2, enableReadyCheck: true, lazyConnect: false } as const;
    this.pub = new Redis(this.url, opts);
    this.sub = new Redis(this.url, opts);
    for (const [name, c] of [['pub', this.pub], ['sub', this.sub]] as const) {
      c.on('error', (err) => this.log.warn({ err: err.message, conn: name }, 'redis error'));
      c.on('ready', () => {
        if (name === 'sub') this.ok = true;
        this.log.info({ conn: name }, 'redis ready');
      });
      c.on('end', () => {
        if (name === 'sub') this.ok = false;
      });
    }
    this.sub.on('pmessage', (_pattern, channel, message) => {
      let env: BusEnvelope;
      try {
        env = JSON.parse(message) as BusEnvelope;
      } catch {
        return;
      }
      const matchId = channel.slice(PREFIX.length);
      for (const h of this.handlers) h(matchId, env);
    });
    await this.sub.psubscribe(`${PREFIX}*`);
    this.ok = true;
  }

  healthy(): boolean {
    return this.ok;
  }

  async publish(matchId: string, env: BusEnvelope): Promise<void> {
    if (!this.pub) throw new Error('RedisBus not started');
    try {
      await this.pub.publish(`${PREFIX}${matchId}`, JSON.stringify(env));
    } catch (err) {
      // Never lose the event for our own fans. Other instances repair themselves from the DB.
      this.log.warn({ err: (err as Error).message }, 'redis publish failed, delivering locally');
      for (const h of this.handlers) h(matchId, env);
    }
  }

  async close(): Promise<void> {
    await Promise.allSettled([this.pub?.quit(), this.sub?.quit()]);
  }
}

export function createBus(redisUrl: string | undefined, log: Logger): Bus {
  return redisUrl ? new RedisBus(redisUrl, log) : new LocalBus();
}
