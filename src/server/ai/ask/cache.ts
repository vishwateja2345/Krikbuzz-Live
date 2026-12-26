/** Small TTL cache with a size cap: expired entries go first, then the oldest. */
export class TtlCache<V> {
  private readonly map = new Map<string, { value: V; expires: number }>();

  constructor(
    private readonly max: number,
    private readonly now: () => number = Date.now,
  ) {}

  get(key: string): V | undefined {
    const e = this.map.get(key);
    if (!e) return undefined;
    if (e.expires <= this.now()) {
      this.map.delete(key);
      return undefined;
    }
    return e.value;
  }

  set(key: string, value: V, ttlMs: number): void {
    if (this.map.size >= this.max) {
      const t = this.now();
      for (const [k, e] of this.map) if (e.expires <= t) this.map.delete(k);
      while (this.map.size >= this.max) this.map.delete(this.map.keys().next().value as string);
    }
    this.map.delete(key);
    this.map.set(key, { value, expires: this.now() + ttlMs });
  }

  get size(): number {
    return this.map.size;
  }
}
