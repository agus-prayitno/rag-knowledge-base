export type RateDecision = { allowed: true } | { allowed: false; retryAfterSeconds: number };

/** A fixed window request counter per key. State lives in this process only. */
export class FixedWindowCounter {
  private readonly entries = new Map<string, { count: number; resetAt: number }>();
  private sweeper: NodeJS.Timeout | undefined;

  constructor(readonly max: number, private readonly windowMs: number, private readonly now: () => number = Date.now) {
    this.sweeper = setInterval(() => this.sweep(), windowMs);
    this.sweeper.unref();
  }

  hit(key: string): RateDecision {
    const now = this.now();
    let entry = this.entries.get(key);
    if (!entry || now >= entry.resetAt) { entry = { count: 0, resetAt: now + this.windowMs }; this.entries.set(key, entry); }
    if (entry.count >= this.max) return { allowed: false, retryAfterSeconds: Math.max(1, Math.ceil((entry.resetAt - now) / 1000)) };
    entry.count += 1;
    return { allowed: true };
  }

  /** Removes expired keys. Runs once per window by itself. */
  sweep(): void {
    const now = this.now();
    for (const [key, entry] of this.entries) if (now >= entry.resetAt) this.entries.delete(key);
  }

  get size(): number { return this.entries.size; }

  close(): void { if (this.sweeper) clearInterval(this.sweeper); this.sweeper = undefined; }
}

/** The eight request limits, read once at startup. */
export interface RequestLimits {
  windowSeconds: number;
  chatPerWindow: number;
  ingestPerWindow: number;
  mcpPerWindow: number;
  chatSlots: number;
  ingestSlots: number;
  chatBusyRetrySeconds: number;
  ingestBusyRetrySeconds: number;
}

export const DEFAULT_REQUEST_LIMITS: RequestLimits = {
  windowSeconds: 60, chatPerWindow: 10, ingestPerWindow: 5, mcpPerWindow: 30,
  chatSlots: 8, ingestSlots: 2, chatBusyRetrySeconds: 5, ingestBusyRetrySeconds: 30,
};
