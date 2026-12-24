// Fixed-window counter per key id, in memory. admin-api runs as one process, so one counter is the whole story;
// with several replicas each would allow the limit, which is still a bound. The caller decides what a refusal looks like.
export class FixedWindowLimiter {
  private readonly windows = new Map<string, { start: number; count: number }>();

  constructor(
    private readonly limit: number,
    private readonly windowMs: number,
    private readonly now: () => number = Date.now,
  ) {}

  get size(): number {
    return this.windows.size;
  }

  // True when this request is within the limit (and is counted), false when the key is over it.
  hit(key: string): boolean {
    const t = this.now();
    // Keeps the map bounded: a window that has ended is dead weight.
    if (this.windows.size > 1000) {
      for (const [k, w] of this.windows) if (t - w.start >= this.windowMs) this.windows.delete(k);
    }
    const w = this.windows.get(key);
    if (!w || t - w.start >= this.windowMs) {
      this.windows.set(key, { start: t, count: 1 });
      return true;
    }
    if (w.count >= this.limit) return false;
    w.count += 1;
    return true;
  }
}
