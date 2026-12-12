import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ProviderError, createDeferredLogger, noopLogger, sleep } from './provider.js';

describe('ProviderError', () => {
  it.each([
    ['timeout', 'embed', 15000, 'Embedding provider timed out after 15s', 'EMBEDDING_PROVIDER_ERROR'],
    ['timeout', 'embed', 1500, 'Embedding provider timed out after 1.5s', 'EMBEDDING_PROVIDER_ERROR'],
    ['rate_limited', 'embed', undefined, 'Embedding provider rate limited the request', 'EMBEDDING_PROVIDER_ERROR'],
    ['provider_failed', 'embed', undefined, 'Embedding provider request failed', 'EMBEDDING_PROVIDER_ERROR'],
    ['timeout', 'generate', 20000, 'Generation provider timed out after 20s', 'GENERATION_PROVIDER_ERROR'],
    ['provider_failed', 'generate', undefined, 'Generation provider request failed', 'GENERATION_PROVIDER_ERROR'],
  ] as const)('%s on %s gives a fixed message and code', (kind, op, timeoutMs, message, code) => {
    const error = new ProviderError(kind, op, timeoutMs);
    expect(error.message).toBe(message);
    expect(error.code).toBe(code);
    expect(error.status).toBe(502);
    expect(error.kind).toBe(kind);
  });

  it('maps to a 502 envelope through the shared error mapper', async () => {
    const { toErrorEnvelope } = await import('@rag/domain');
    expect(toErrorEnvelope(new ProviderError('provider_failed', 'embed'))).toEqual({
      status: 502,
      error: { code: 'EMBEDDING_PROVIDER_ERROR', message: 'Embedding provider request failed' },
    });
  });
});

describe('noopLogger', () => {
  it('accepts entries and returns nothing', () => {
    expect(noopLogger.warn({ a: 1 }, 'x')).toBeUndefined();
  });
});

describe('createDeferredLogger', () => {
  it('can be rebound or unbound', () => {
    const logger = createDeferredLogger();
    const first = vi.fn();
    const second = vi.fn();
    logger.bind({ warn: first, info() {} });
    logger.warn({ n: 1 }, 'one');
    logger.bind({ warn: second, info() {} });
    logger.warn({ n: 2 }, 'two');
    logger.bind(undefined);
    logger.warn({ n: 3 }, 'three');
    expect(first).toHaveBeenCalledWith({ n: 1 }, 'one');
    expect(second).toHaveBeenCalledWith({ n: 2 }, 'two');
    expect(first).toHaveBeenCalledTimes(1);
    expect(second).toHaveBeenCalledTimes(1);
  });
});

describe('sleep', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('resolves after the delay and leaves no timer behind', async () => {
    const done = vi.fn();
    const promise = sleep(500).then(done);
    await vi.advanceTimersByTimeAsync(499);
    expect(done).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await promise;
    expect(done).toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('rejects with the abort reason and clears its timer', async () => {
    const controller = new AbortController();
    const promise = sleep(5000, controller.signal).catch((error: unknown) => error);
    controller.abort(new Error('cancelled'));
    expect(((await promise) as Error).message).toBe('cancelled');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('rejects at once for a signal that is already aborted', async () => {
    const controller = new AbortController();
    controller.abort(new Error('already'));
    await expect(sleep(5000, controller.signal)).rejects.toThrow('already');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('removes its abort listener after it resolves', async () => {
    const controller = new AbortController();
    const remove = vi.spyOn(controller.signal, 'removeEventListener');
    const promise = sleep(10, controller.signal);
    await vi.advanceTimersByTimeAsync(10);
    await promise;
    expect(remove).toHaveBeenCalledWith('abort', expect.any(Function));
  });
});
