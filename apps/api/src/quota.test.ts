import { describe, expect, it, vi } from 'vitest';
import { QUOTA_ENTRY_TTL_MS, QuotaWindow, type QuotaClock } from './quota.js';

/** A clock the test moves by hand; timers fire in order when time passes them. */
function fakeClock() {
  let time = 0;
  const timers: Array<{ at: number; run: () => void; live: boolean }> = [];
  const clock: QuotaClock = {
    now: () => time,
    setTimeout(run, ms) {
      const timer = { at: time + ms, run, live: true };
      timers.push(timer);
      return () => { timer.live = false; };
    },
  };
  const advance = (ms: number) => {
    const target = time + ms;
    for (;;) {
      const next = timers.filter((timer) => timer.live && timer.at <= target).sort((a, b) => a.at - b.at)[0];
      if (!next) break;
      next.live = false;
      time = next.at;
      next.run();
    }
    time = target;
  };
  return { clock, advance, liveTimers: () => timers.filter((timer) => timer.live).length };
}

const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

describe('QuotaWindow', () => {
  it('splits the budget into a chat reserve of one tenth and a bulk budget', () => {
    const window = new QuotaWindow(100, fakeClock().clock);
    expect(window.reserve).toBe(10);
    expect(window.bulkBudget).toBe(90);
    expect(new QuotaWindow(15, fakeClock().clock).reserve).toBe(2);
  });

  it('grants groups that fit at once and counts them as used', async () => {
    const window = new QuotaWindow(100, fakeClock().clock);
    const ticket = await window.acquireBulk(30);
    expect(ticket.waitedMs).toBe(0);
    expect(window.used).toBe(30);
  });

  it('makes a group that does not fit wait until the oldest started entry expires, and reports the wait', async () => {
    const { clock, advance } = fakeClock();
    const window = new QuotaWindow(100, clock);
    for (let n = 0; n < 3; n += 1) (await window.acquireBulk(30)).start();
    const waits: number[] = [];
    let granted = false;
    const pending = window.acquireBulk(30, undefined, (ms) => waits.push(ms)).then((ticket) => { granted = true; return ticket; });
    await flush();
    expect(waits).toEqual([QUOTA_ENTRY_TTL_MS]);
    advance(QUOTA_ENTRY_TTL_MS - 1);
    await flush();
    expect(granted).toBe(false);
    advance(1);
    const ticket = await pending;
    expect(ticket.waitedMs).toBe(QUOTA_ENTRY_TTL_MS);
    expect(window.used).toBe(30);
  });

  it('keeps first in, first out: a small group never jumps ahead of a large one', async () => {
    const { clock, advance } = fakeClock();
    const window = new QuotaWindow(100, clock);
    (await window.acquireBulk(80)).start();
    const order: string[] = [];
    const large = window.acquireBulk(30).then(() => order.push('large'));
    const small = window.acquireBulk(5).then(() => order.push('small'));
    await flush();
    expect(order).toEqual([]);
    advance(QUOTA_ENTRY_TTL_MS);
    await Promise.all([large, small]);
    expect(order).toEqual(['large', 'small']);
  });

  it('never lets bulk fill the reserve, and chat records are counted without waiting', async () => {
    const window = new QuotaWindow(100, fakeClock().clock);
    window.record(10);
    expect(window.used).toBe(10);
    (await window.acquireBulk(80)).start();
    let granted = false;
    void window.acquireBulk(1).then(() => { granted = true; });
    await flush();
    expect(granted).toBe(false); // 90 used, the bulk budget is 90 and chat's 10 count against it
  });

  it('does not set a timer when only reserved entries stand in the way, and wakes up on release', async () => {
    const { clock, liveTimers } = fakeClock();
    const window = new QuotaWindow(100, clock);
    const held = await window.acquireBulk(90);
    const waits: number[] = [];
    const next = window.acquireBulk(30, undefined, (ms) => waits.push(ms));
    await flush();
    expect(liveTimers()).toBe(0);
    expect(waits).toEqual([]);
    held.release();
    await next;
    expect(window.used).toBe(30);
  });

  it('removes a waiting caller when it aborts, and the next one is checked', async () => {
    const { clock, advance } = fakeClock();
    const window = new QuotaWindow(100, clock);
    (await window.acquireBulk(85)).start();
    const controller = new AbortController();
    const first = window.acquireBulk(30, controller.signal);
    const firstResult = first.catch((error: unknown) => error);
    let secondGranted = false;
    const second = window.acquireBulk(5).then(() => { secondGranted = true; });
    await flush();
    expect(secondGranted).toBe(false); // behind the large group
    controller.abort(new Error('stop'));
    expect(await firstResult).toEqual(new Error('stop'));
    await second; // 85 + 5 fits under 90 once the head is gone
    expect(secondGranted).toBe(true);
    advance(1);
  });

  it('rejects at once for a signal that is already aborted and for a group larger than the bulk budget', async () => {
    const window = new QuotaWindow(100, fakeClock().clock);
    const controller = new AbortController();
    controller.abort(new Error('gone'));
    await expect(window.acquireBulk(1, controller.signal)).rejects.toThrow('gone');
    await expect(window.acquireBulk(91)).rejects.toThrow(RangeError);
  });

  it('keeps a started entry that failed, but a ticket released before start gives its room back', async () => {
    const window = new QuotaWindow(100, fakeClock().clock);
    const started = await window.acquireBulk(30);
    started.start();
    started.release();
    expect(window.used).toBe(30);
    const unused = await window.acquireBulk(30);
    unused.release();
    expect(window.used).toBe(30);
  });

  it('holds bulk groups back after a 429 until blockedUntil, and never longer than the latest block', async () => {
    const { clock, advance } = fakeClock();
    const window = new QuotaWindow(100, clock);
    window.block(18000);
    window.block(5000);
    const waits: number[] = [];
    const pending = window.acquireBulk(1, undefined, (ms) => waits.push(ms));
    await flush();
    expect(waits).toEqual([18000]);
    advance(17999);
    let granted = false;
    void pending.then(() => { granted = true; });
    await flush();
    expect(granted).toBe(false);
    advance(1);
    await pending;
  });

  it('reports no wait shorter than one second, and one event per timer', async () => {
    const { clock, advance } = fakeClock();
    const window = new QuotaWindow(100, clock);
    (await window.acquireBulk(90)).start();
    advance(QUOTA_ENTRY_TTL_MS - 500);
    const waits = vi.fn();
    const pending = window.acquireBulk(1, undefined, waits);
    await flush();
    expect(waits).not.toHaveBeenCalled();
    advance(500);
    await pending;
  });

  it('expires started entries from the count', async () => {
    const { clock, advance } = fakeClock();
    const window = new QuotaWindow(100, clock);
    window.record(1);
    (await window.acquireBulk(30)).start();
    expect(window.used).toBe(31);
    advance(QUOTA_ENTRY_TTL_MS);
    expect(window.used).toBe(0);
  });
});
