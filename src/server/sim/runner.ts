import type { Config } from '../config';
import type { Logger } from '../logger';
import type { MatchService } from '../services/matches';

/**
 * Drives auto matches. Every instance may run this: each tick tries to claim the current time slot (database clock), so
 * exactly one instance delivers the ball for a slot and a dead instance is replaced with no failover delay.
 */
export class SimRunner {
  private readonly timers = new Map<string, NodeJS.Timeout>();
  private stopped = false;
  private readonly jitterMs = Math.floor(Math.random() * 30);
  private readonly lastOk = new Map<string, number>();
  private failures = 0;
  private readonly inFlight = new Set<Promise<void>>();

  constructor(
    private readonly cfg: Config,
    private readonly matches: MatchService,
    private readonly log: Logger,
  ) {}

  start(matchId: string): void {
    if (this.stopped || this.timers.has(matchId)) return;
    this.schedule(matchId, 0);
  }

  stats(): { running: string[]; failures: number; lastBallMsAgo: Record<string, number> } {
    const now = Date.now();
    const lastBallMsAgo: Record<string, number> = {};
    for (const [id, t] of this.lastOk) lastBallMsAgo[id] = now - t;
    return { running: [...this.timers.keys()], failures: this.failures, lastBallMsAgo };
  }

  private schedule(matchId: string, delayMs: number): void {
    const t = setTimeout(() => {
      const run: Promise<void> = this.tick(matchId).finally(() => this.inFlight.delete(run));
      this.inFlight.add(run);
    }, delayMs);
    t.unref();
    this.timers.set(matchId, t);
  }

  private async tick(matchId: string): Promise<void> {
    if (this.stopped) return;
    try {
      const d = await this.matches.deliver(matchId, { claimSlot: true });
      if (d) this.lastOk.set(matchId, Date.now());
    } catch (err) {
      this.failures++;
      this.log.error({ err: (err as Error).message, matchId }, 'simulator tick failed');
    }
    if (this.stopped) return;
    const interval = this.cfg.sim.intervalMs;
    const now = Date.now();
    const next = (Math.floor(now / interval) + 1) * interval + this.jitterMs;
    this.schedule(matchId, Math.max(5, next - now));
  }

  stop(): void {
    this.stopped = true;
    for (const t of this.timers.values()) clearTimeout(t);
    this.timers.clear();
  }

  /** Resolves when no ball is being written any more: the database must stay open until then. */
  async whenIdle(): Promise<void> {
    await Promise.all(this.inFlight);
  }
}
