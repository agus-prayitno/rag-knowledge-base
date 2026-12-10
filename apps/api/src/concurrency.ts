export type Priority = 'interactive' | 'bulk';

interface Waiter {
  signal?: AbortSignal;
  onAbort?: () => void;
  grant(release: () => void): void;
  reject(reason: unknown): void;
}

/** Counting semaphore with two first in, first out lanes; interactive waiters go first. */
export class PrioritySemaphore {
  private free: number;
  private bulkHeld = 0;
  /** Bulk callers never hold the last slot (unless there is only one), so chat can always start. */
  private readonly bulkCeiling: number;
  private readonly lanes: Record<Priority, Waiter[]> = { interactive: [], bulk: [] };

  constructor(readonly capacity: number) { this.free = capacity; this.bulkCeiling = Math.max(1, capacity - 1); }

  get available(): number { return this.free; }

  acquire(priority: Priority, signal?: AbortSignal): Promise<() => void> {
    if (signal?.aborted) return Promise.reject(signal.reason);
    if (this.free > 0 && this.canTake(priority)) { return Promise.resolve(this.take(priority)); }
    return new Promise((resolve, reject) => {
      const lane = this.lanes[priority];
      const waiter: Waiter = { signal, grant: resolve, reject };
      if (signal) {
        waiter.onAbort = () => {
          const index = lane.indexOf(waiter);
          if (index >= 0) lane.splice(index, 1);
          reject(signal.reason);
        };
        signal.addEventListener('abort', waiter.onAbort, { once: true });
      }
      lane.push(waiter);
    });
  }

  private canTake(priority: Priority): boolean {
    return priority === 'interactive' || this.bulkHeld < this.bulkCeiling;
  }

  private take(priority: Priority): () => void {
    this.free -= 1;
    if (priority === 'bulk') this.bulkHeld += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.free += 1;
      if (priority === 'bulk') this.bulkHeld -= 1;
      this.drain();
    };
  }

  private drain(): void {
    while (this.free > 0) {
      const lane: Priority | undefined = this.lanes.interactive.length > 0
        ? 'interactive'
        : this.lanes.bulk.length > 0 && this.canTake('bulk') ? 'bulk' : undefined;
      if (!lane) return;
      const waiter = this.lanes[lane].shift()!;
      if (waiter.onAbort) waiter.signal?.removeEventListener('abort', waiter.onAbort);
      // Granted in the same tick the signal aborted: skip it, the slot stays free.
      if (waiter.signal?.aborted) { waiter.reject(waiter.signal.reason); continue; }
      waiter.grant(this.take(lane));
    }
  }
}

/** A fixed number of slots for long calls. It never queues: a full pool refuses at once. */
export class SlotPool {
  private used = 0;
  constructor(readonly size: number) {}

  get inUse(): number { return this.used; }

  /** Returns an idempotent release function, or null when every slot is taken. */
  tryAcquire(): (() => void) | null {
    if (this.used >= this.size) return null;
    this.used += 1;
    let released = false;
    return () => { if (released) return; released = true; this.used -= 1; };
  }
}
