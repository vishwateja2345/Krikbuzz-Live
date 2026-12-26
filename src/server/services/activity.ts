/**
 * Remembers when each match was last looked at (a WebSocket client, or a snapshot / balls / match read). Background LLM
 * work such as per-ball commentary is only worth spending a small free-tier budget on while somebody is watching.
 */
export class Activity {
  private readonly last = new Map<string, number>();

  constructor(
    private readonly viewersOf: (matchId: string) => number,
    private readonly windowMs = 3 * 60_000,
    private readonly now: () => number = Date.now,
  ) {}

  /** Records a look at the match. Returns true when it ends an idle spell (nobody had looked for a while). */
  touch(matchId: string): boolean {
    const now = this.now();
    const wasIdle = !this.isWatched(matchId);
    this.last.set(matchId, now);
    if (this.last.size > 500) this.last.delete(this.last.keys().next().value as string);
    return wasIdle;
  }

  isWatched(matchId: string): boolean {
    if (this.viewersOf(matchId) > 0) return true;
    const at = this.last.get(matchId);
    return at !== undefined && this.now() - at < this.windowMs;
  }
}
