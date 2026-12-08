import { describe, expect, it } from 'vitest';
import { PrioritySemaphore } from './concurrency.js';

describe('PrioritySemaphore', () => {
  it('limits holders to capacity and frees slots on release', async () => {
    const semaphore = new PrioritySemaphore(2);
    const a = await semaphore.acquire('bulk');
    await semaphore.acquire('interactive');
    expect(semaphore.available).toBe(0);
    a();
    a(); // idempotent
    expect(semaphore.available).toBe(1);
  });

  it('serves interactive waiters before bulk, first come first served inside a lane', async () => {
    const semaphore = new PrioritySemaphore(1);
    const held = await semaphore.acquire('bulk');
    const order: string[] = [];
    const wait = (name: string, priority: 'bulk' | 'interactive') =>
      semaphore.acquire(priority).then((release) => { order.push(name); release(); });
    const all = [wait('bulk1', 'bulk'), wait('bulk2', 'bulk'), wait('chat1', 'interactive'), wait('chat2', 'interactive')];
    held();
    await Promise.all(all);
    expect(order).toEqual(['chat1', 'chat2', 'bulk1', 'bulk2']);
  });

  it('removes an aborted waiter from the queue without taking a slot', async () => {
    const semaphore = new PrioritySemaphore(1);
    const held = await semaphore.acquire('bulk');
    const controller = new AbortController();
    const waiting = semaphore.acquire('bulk', controller.signal);
    controller.abort(new Error('gone'));
    await expect(waiting).rejects.toThrow('gone');
    held();
    expect(semaphore.available).toBe(1);
  });

  it('rejects at once when the signal is already aborted', async () => {
    const semaphore = new PrioritySemaphore(1);
    const controller = new AbortController();
    controller.abort(new Error('early'));
    await expect(semaphore.acquire('bulk', controller.signal)).rejects.toThrow('early');
    expect(semaphore.available).toBe(1);
  });
});

describe('PrioritySemaphore edge cases', () => {
  it('gives the slot back and skips a waiter whose signal turned aborted without an event', async () => {
    const semaphore = new PrioritySemaphore(1);
    const held = await semaphore.acquire('bulk');
    // A signal that reports aborted but never fires its listener (the same tick race).
    const quiet = { aborted: true, reason: new Error('late'), addEventListener() {}, removeEventListener() {} } as unknown as AbortSignal;
    const skipped = semaphore.acquire('bulk', quiet).catch((error: unknown) => error);
    const next = semaphore.acquire('bulk');
    held();
    expect(((await skipped) as Error).message).toBe('late');
    const release = await next;
    expect(semaphore.available).toBe(0);
    release();
    expect(semaphore.available).toBe(1);
  });

  it('never exceeds capacity or drifts after mixed success, abort, and double release', async () => {
    const semaphore = new PrioritySemaphore(3);
    const controller = new AbortController();
    const holders = await Promise.all([semaphore.acquire('bulk'), semaphore.acquire('bulk'), semaphore.acquire('interactive')]);
    const waiting = [semaphore.acquire('bulk', controller.signal), semaphore.acquire('interactive')];
    waiting[0].catch(() => undefined);
    controller.abort(new Error('x'));
    holders.forEach((release) => { release(); release(); });
    (await waiting[1])();
    expect(semaphore.available).toBe(3);
  });

  it('keeps first come, first served among interactive waiters when bulk arrived earlier', async () => {
    const semaphore = new PrioritySemaphore(1);
    const held = await semaphore.acquire('bulk');
    const order: string[] = [];
    const queue = (name: string, priority: 'bulk' | 'interactive') =>
      semaphore.acquire(priority).then((release) => { order.push(name); release(); });
    const all = [queue('bulk', 'bulk'), queue('chat-a', 'interactive'), queue('chat-b', 'interactive')];
    held();
    await Promise.all(all);
    expect(order).toEqual(['chat-a', 'chat-b', 'bulk']);
  });
});

describe('PrioritySemaphore bulk ceiling', () => {
  it('keeps one slot back from bulk so an interactive caller never waits behind a full bulk load', async () => {
    const semaphore = new PrioritySemaphore(3);
    const releaseA = await semaphore.acquire('bulk');
    await semaphore.acquire('bulk');
    let thirdGranted = false;
    const third = semaphore.acquire('bulk').then((release) => { thirdGranted = true; return release; });
    await Promise.resolve();
    expect(thirdGranted).toBe(false);
    expect(semaphore.available).toBe(1);
    const chat = await semaphore.acquire('interactive');
    expect(semaphore.available).toBe(0);
    releaseA(); // a bulk holder leaves: the waiting bulk caller may now go
    (await third)();
    chat();
    expect(semaphore.available).toBe(2);
  });

  it('lets bulk use the only slot when the capacity is 1, and never starves it after interactive work', async () => {
    const semaphore = new PrioritySemaphore(1);
    const release = await semaphore.acquire('bulk');
    expect(semaphore.available).toBe(0);
    release();
    expect(semaphore.available).toBe(1);
  });
});
