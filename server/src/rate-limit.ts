/**
 * Fixed-window failure counter with bounded memory.
 *
 * Keys are evicted when their window expires, and when the table is full the oldest
 * keys are dropped instead of refusing everyone (a full table must never become a
 * global lockout an attacker can trigger by spraying keys).
 */
export class AttemptLimiter {
  private readonly entries = new Map<string, { count: number; until: number }>();
  private sweepAt = 0;

  constructor(private readonly windowMs = 60_000, private readonly maxKeys = 20_000) {}

  blocked(key: string, limit: number, now = Date.now()) {
    const entry = this.entries.get(key);
    return !!entry && entry.until > now && entry.count >= limit;
  }

  hit(key: string, now = Date.now()) {
    this.sweep(now);
    const existing = this.entries.get(key);
    const current = existing && existing.until > now ? existing : { count: 0, until: now + this.windowMs };
    current.count++;
    // Re-insert so Map order tracks recency for eviction.
    this.entries.delete(key);
    this.entries.set(key, current);
    while (this.entries.size > this.maxKeys) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
  }

  reset(key: string) {
    this.entries.delete(key);
  }

  get size() {
    return this.entries.size;
  }

  private sweep(now: number) {
    if (now < this.sweepAt) return;
    for (const [key, value] of this.entries) if (value.until <= now) this.entries.delete(key);
    this.sweepAt = now + this.windowMs;
  }
}
