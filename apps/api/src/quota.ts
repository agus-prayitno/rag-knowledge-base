/** Time source for the quota window. Tests pass a fake; `setTimeout` returns a function that cancels the timer. */
export interface QuotaClock {
  now(): number;
  setTimeout(callback: () => void, ms: number): () => void;
}

export const realClock: QuotaClock = {
  now: () => performance.now(),
  setTimeout(callback, ms) {
    const handle = setTimeout(callback, ms);
    return () => clearTimeout(handle);
  },
};

/** A started entry stops counting this long after it started: the 60 s window plus 2 s for clock drift. */
export const QUOTA_ENTRY_TTL_MS = 62000;

interface Entry { count: number; startedAt?: number }

/** Room for one group, reserved in the window. Call `start` right before the request; `release` if the request never starts. */
export interface QuotaTicket {
  /** Milliseconds this caller waited in the queue before the room was granted. */
  readonly waitedMs: number;
  start(): void;
  release(): void;
}

interface Waiter {
  count: number;
  askedAt: number;
  signal?: AbortSignal;
  onAbort?: () => void;
  onWait?: (waitMs: number) => void;
  grant(ticket: QuotaTicket): void;
  reject(reason: unknown): void;
}

/**
 * Process wide count of texts sent to the embedding provider in the last minute.
 * Bulk callers (ingest) wait in one first in, first out queue until their group fits under the bulk budget;
 * interactive callers (chat) are only counted, and 10% of the budget is always left for them.
 */
export class QuotaWindow {
  readonly reserve: number;
  readonly bulkBudget: number;
  private readonly entries: Entry[] = [];
  private readonly queue: Waiter[] = [];
  private blockedUntil = 0;
  private cancelTimer: (() => void) | undefined;
  private timerFor: { waiter: Waiter; at: number } | undefined;

  constructor(readonly budget = 100, private readonly clock: QuotaClock = realClock) {
    this.reserve = Math.ceil(budget / 10);
    this.bulkBudget = budget - this.reserve;
  }

  /** Texts counted right now (expired entries dropped). */
  get used(): number {
    this.prune();
    return this.entries.reduce((sum, entry) => sum + entry.count, 0);
  }

  /** Counts texts an interactive request is about to send. It never waits. */
  record(count: number): void {
    this.entries.push({ count, startedAt: this.clock.now() });
    this.pump();
  }

  /** After a 429 with a usable delay: bulk groups stop sending until `ms` from now. */
  block(ms: number): void {
    this.blockedUntil = Math.max(this.blockedUntil, this.clock.now() + ms);
    this.pump();
  }

  /** Waits in line until `count` texts fit under the bulk budget; the signal removes the caller from the line. */
  acquireBulk(count: number, signal?: AbortSignal, onWait?: (waitMs: number) => void): Promise<QuotaTicket> {
    if (count > this.bulkBudget) return Promise.reject(new RangeError(`A group of ${count} texts can never fit the bulk budget of ${this.bulkBudget}`));
    if (signal?.aborted) return Promise.reject(signal.reason);
    return new Promise<QuotaTicket>((resolve, reject) => {
      const waiter: Waiter = { count, askedAt: this.clock.now(), signal, onWait, grant: resolve, reject };
      if (signal) {
        waiter.onAbort = () => {
          const index = this.queue.indexOf(waiter);
          if (index < 0) return;
          this.queue.splice(index, 1);
          reject(signal.reason);
          this.pump();
        };
        signal.addEventListener('abort', waiter.onAbort, { once: true });
      }
      this.queue.push(waiter);
      this.pump();
    });
  }

  private prune(): void {
    const now = this.clock.now();
    for (let index = this.entries.length - 1; index >= 0; index -= 1) {
      const startedAt = this.entries[index].startedAt;
      if (startedAt !== undefined && startedAt + QUOTA_ENTRY_TTL_MS <= now) this.entries.splice(index, 1);
    }
  }

  /** Grants the head of the queue while it fits, then sets one timer for the earliest time the new head could. */
  private pump(): void {
    while (this.queue.length > 0) {
      const head = this.queue[0];
      const now = this.clock.now();
      if (now >= this.blockedUntil && this.used + head.count <= this.bulkBudget) {
        this.queue.shift();
        if (head.onAbort) head.signal?.removeEventListener('abort', head.onAbort);
        head.grant(this.grantTo(head, now));
        continue;
      }
      this.schedule(head, now);
      return;
    }
    this.clearTimer();
  }

  private grantTo(waiter: Waiter, now: number): QuotaTicket {
    const entry: Entry = { count: waiter.count };
    this.entries.push(entry);
    let finished = false;
    return {
      waitedMs: Math.max(0, now - waiter.askedAt),
      start: () => {
        if (finished) return;
        finished = true;
        entry.startedAt = this.clock.now();
        this.pump();
      },
      release: () => {
        if (finished) return;
        finished = true;
        const index = this.entries.indexOf(entry);
        if (index >= 0) this.entries.splice(index, 1);
        this.pump();
      },
    };
  }

  private schedule(head: Waiter, now: number): void {
    let fitsAt = now;
    let fits = true;
    // Walk the started entries oldest first until enough of them would have expired.
    let room = this.bulkBudget - this.used - head.count;
    if (room < 0) {
      const started = this.entries.filter((entry) => entry.startedAt !== undefined).sort((a, b) => a.startedAt! - b.startedAt!);
      fits = false;
      for (const entry of started) {
        room += entry.count;
        fitsAt = entry.startedAt! + QUOTA_ENTRY_TTL_MS;
        if (room >= 0) { fits = true; break; }
      }
    }
    // Only reserved entries stand in the way: nothing to wait for but a release or a start.
    const at = fits ? Math.max(fitsAt, this.blockedUntil) : this.blockedUntil > now ? this.blockedUntil : undefined;
    if (at === undefined) { this.clearTimer(); return; }
    if (this.timerFor?.waiter === head && this.timerFor.at === at) return;
    this.clearTimer();
    const delay = Math.max(0, at - now);
    this.timerFor = { waiter: head, at };
    this.cancelTimer = this.clock.setTimeout(() => { this.cancelTimer = undefined; this.timerFor = undefined; this.pump(); }, delay);
    if (delay >= 1000) head.onWait?.(Math.ceil(delay));
  }

  private clearTimer(): void {
    this.cancelTimer?.();
    this.cancelTimer = undefined;
    this.timerFor = undefined;
  }
}
