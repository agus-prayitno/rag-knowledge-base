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
  private readonly lanes: Record<Priority, Waiter[]> = { interactive: [], bulk: [] };

  constructor(readonly capacity: number) { this.free = capacity; }

  get available(): number { return this.free; }

  acquire(priority: Priority, signal?: AbortSignal): Promise<() => void> {
    if (signal?.aborted) return Promise.reject(signal.reason);
    if (this.free > 0) { this.free -= 1; return Promise.resolve(this.makeRelease()); }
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

  private makeRelease(): () => void {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.free += 1;
      this.drain();
    };
  }

  private drain(): void {
    while (this.free > 0) {
      const waiter = this.lanes.interactive.shift() ?? this.lanes.bulk.shift();
      if (!waiter) return;
      if (waiter.onAbort) waiter.signal?.removeEventListener('abort', waiter.onAbort);
      // Granted in the same tick the signal aborted: skip it, the slot stays free.
      if (waiter.signal?.aborted) { waiter.reject(waiter.signal.reason); continue; }
      this.free -= 1;
      waiter.grant(this.makeRelease());
    }
  }
}
