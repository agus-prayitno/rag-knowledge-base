import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ProviderError } from './provider.js';
import { QuotaWindow } from './quota.js';
import { GeminiEmbedder, isDailyQuota, parseRetryInfoMs, type EmbedRetry } from './service.js';

const DIMENSIONS = 1536;
const batchOk = (count: number) => new Response(JSON.stringify({ embeddings: Array.from({ length: count }, () => ({ values: Array.from({ length: DIMENSIONS }, () => 1) })) }));
const rateLimited = (delay?: string) => new Response(JSON.stringify({
  error: { code: 429, details: delay === undefined ? [] : [{ '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay: delay }] },
}), { status: 429 });

const quotaBody = (quotaId: string, delay = '35s') => JSON.stringify({
  error: { code: 429, details: [
    { '@type': 'type.googleapis.com/google.rpc.QuotaFailure', violations: [{ quotaId }] },
    { '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay: delay },
  ] },
});

function embedder(options: { quota?: QuotaWindow; attempts?: number; maxWaitMs?: number; batchSize?: number } = {}) {
  const logger = { warn: vi.fn(), info: vi.fn() };
  return {
    logger,
    embedder: new GeminiEmbedder({
      key: 'secret-key', batchSize: options.batchSize ?? 2, batchTimeoutMs: 1000, concurrency: 4, logger,
      batchAttempts: options.attempts, retryMaxWaitMs: options.maxWaitMs, quota: options.quota,
    }),
  };
}

// The quota window reads the monotonic clock, so it has to move with the fake timers.
beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date', 'performance'] }); vi.spyOn(Math, 'random').mockReturnValue(0); });
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe('parseRetryInfoMs', () => {
  it.each([
    ['18s', 18000], ['1.5s', 1500], ['0s', 0], ['0.0001s', 1],
  ])('reads %s as %i ms, rounded up', (delay, ms) => {
    expect(parseRetryInfoMs(JSON.stringify({ error: { details: [{ '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay: delay }] } }))).toBe(ms);
  });

  it.each([
    ['not JSON', 'oops'],
    ['no details', '{}'],
    ['another detail type', JSON.stringify({ error: { details: [{ '@type': 'type.googleapis.com/google.rpc.Help', retryDelay: '5s' }] } })],
    ['a delay in another shape', JSON.stringify({ error: { details: [{ '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay: '5 seconds' }] } })],
    ['a numeric delay', JSON.stringify({ error: { details: [{ '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay: 5 }] } })],
  ])('gives nothing for %s', (_name, body) => {
    expect(parseRetryInfoMs(body)).toBeUndefined();
  });
});

describe('isDailyQuota', () => {
  it('is true only for a QuotaFailure naming a per day quota', () => {
    expect(isDailyQuota(quotaBody('EmbedContentRequestsPerDayPerUserPerProjectPerModel-FreeTier'))).toBe(true);
    expect(isDailyQuota(quotaBody('EmbedContentRequestsPerMinutePerProjectPerModel-FreeTier'))).toBe(false);
    expect(isDailyQuota('oops')).toBe(false);
    expect(isDailyQuota('{}')).toBe(false);
  });
});

describe('GeminiEmbedder daily quota', () => {
  it('fails at once as not retryable with its own message, without waiting', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(quotaBody('EmbedContentRequestsPerDayPerUserPerProjectPerModel-FreeTier'), { status: 429 }));
    vi.stubGlobal('fetch', fetchMock);
    const { embedder: e } = embedder();
    const error = await e.embed(['a', 'b']).catch((caught: unknown) => caught);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(error).toBeInstanceOf(ProviderError);
    expect(error).toMatchObject({ kind: 'daily_quota', retryable: false, attempts: 1, message: 'Embedding provider daily quota is used up, try again later' });
  });

  it('still retries a per minute 429', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(quotaBody('EmbedContentRequestsPerMinutePerProjectPerModel-FreeTier', '2s'), { status: 429 }))
      .mockResolvedValueOnce(batchOk(2));
    vi.stubGlobal('fetch', fetchMock);
    const { embedder: e } = embedder();
    const result = e.embed(['a', 'b']);
    await vi.advanceTimersByTimeAsync(2000);
    expect(await result).toHaveLength(2);
  });
});

describe('GeminiEmbedder bulk retry policy', () => {
  it('waits exactly the retryDelay Gemini names, tells the caller, and logs the source', async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(rateLimited('18s')).mockResolvedValueOnce(batchOk(2));
    vi.stubGlobal('fetch', fetchMock);
    const retries: EmbedRetry[] = [];
    const { embedder: e, logger } = embedder();
    const result = e.embed(['a', 'b'], { onRetry: (retry) => retries.push(retry) });
    await vi.advanceTimersByTimeAsync(17999);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(await result).toHaveLength(2);
    expect(retries).toEqual([{ group: 0, attempt: 1, maxAttempts: 4, waitMs: 18000, cause: 'rate_limited' }]);
    expect(logger.warn.mock.calls[0][0]).toMatchObject({ outcome: 'retry', status: 429, wait_ms: 18000, wait_source: 'retry_info', max_attempts: 4 });
  });

  it('adds jitter of up to 500 ms after the base wait', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0.999);
    const fetchMock = vi.fn().mockResolvedValueOnce(rateLimited('2s')).mockResolvedValueOnce(batchOk(1));
    vi.stubGlobal('fetch', fetchMock);
    const retries: EmbedRetry[] = [];
    const result = embedder().embedder.embed(['a'], { onRetry: (retry) => retries.push(retry) });
    await vi.advanceTimersByTimeAsync(2498);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    await result;
    expect(retries[0].waitMs).toBe(2499);
  });

  it('falls back to backoff for a 429 with no usable RetryInfo, doubling each time', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(rateLimited()).mockResolvedValueOnce(new Response('', { status: 503 })).mockResolvedValueOnce(new Response('not json', { status: 429 }))
      .mockResolvedValueOnce(batchOk(1));
    vi.stubGlobal('fetch', fetchMock);
    const retries: EmbedRetry[] = [];
    const { embedder: e, logger } = embedder();
    const result = e.embed(['a'], { onRetry: (retry) => retries.push(retry) });
    await vi.advanceTimersByTimeAsync(1000 + 2000 + 4000);
    await result;
    expect(retries.map((retry) => [retry.attempt, retry.waitMs, retry.cause])).toEqual([[1, 1000, 'rate_limited'], [2, 2000, 'server'], [3, 4000, 'rate_limited']]);
    expect(logger.warn.mock.calls.map(([details]) => details.wait_source)).toEqual(['backoff', 'backoff', 'backoff']);
  });

  it('caps the backoff at the longest accepted wait', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response('', { status: 503 }));
    vi.stubGlobal('fetch', fetchMock);
    const retries: EmbedRetry[] = [];
    const result = embedder({ attempts: 4, maxWaitMs: 1500 }).embedder.embed(['a'], { onRetry: (retry) => retries.push(retry) }).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(10000);
    await result;
    expect(retries.map((retry) => retry.waitMs)).toEqual([1000, 1500, 1500]);
  });

  it('fails the group at once for a retryDelay over the cap, as an exhausted rate limit, without blocking the others', async () => {
    const fetchMock = vi.fn().mockResolvedValue(rateLimited('120s'));
    vi.stubGlobal('fetch', fetchMock);
    const quota = new QuotaWindow(100);
    const block = vi.spyOn(quota, 'block');
    const { embedder: e, logger } = embedder({ quota });
    const error = await e.embed(['a']).catch((err: unknown) => err) as ProviderError;
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(block).not.toHaveBeenCalled();
    expect(error).toBeInstanceOf(ProviderError);
    expect(error.kind).toBe('rate_limited');
    expect(error).toMatchObject({ retryable: true, attempts: 1, message: 'Embedding provider rate limited the request' });
    expect(logger.warn.mock.calls[0][0]).toMatchObject({ outcome: 'failed', status: 429 });
    expect(logger.warn.mock.calls[0][0]).not.toHaveProperty('wait_ms');
  });

  it('stops after the configured number of attempts and reports the count', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response('', { status: 500 }));
    vi.stubGlobal('fetch', fetchMock);
    const { embedder: e, logger } = embedder({ attempts: 3 });
    const result = e.embed(['a']).catch((err: unknown) => err);
    await vi.advanceTimersByTimeAsync(5000);
    const error = await result as ProviderError;
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(error).toMatchObject({ retryable: true, attempts: 3, message: 'Embedding provider request failed' });
    expect(logger.warn.mock.calls.map(([details]) => [details.attempt, details.outcome])).toEqual([[1, 'retry'], [2, 'retry'], [3, 'failed']]);
  });

  it('does not retry a 4xx other than 429', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response('{}', { status: 403 }));
    vi.stubGlobal('fetch', fetchMock);
    const error = await embedder().embedder.embed(['a']).catch((err: unknown) => err) as ProviderError;
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(error).toMatchObject({ retryable: false, attempts: 1 });
  });

  it('holds no slot while it waits, and a 429 holds every other group back too', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(rateLimited('30s'))
      .mockImplementation(async (_url: string, init: RequestInit) => batchOk((JSON.parse(String(init.body)) as { requests: unknown[] }).requests.length));
    vi.stubGlobal('fetch', fetchMock);
    const quota = new QuotaWindow(100);
    const { embedder: e } = embedder({ quota, batchSize: 1 });
    // Group 0 gets the 429; group 1 is queued behind the cooldown instead of spending an attempt.
    const result = e.embed(['a', 'b']);
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchMock.mock.calls.length).toBeLessThanOrEqual(2);
    await vi.advanceTimersByTimeAsync(30000);
    expect(await result).toHaveLength(2);
    // One 429, then one successful retry for each group (the second group may have gone out before the 429 came back).
    expect(fetchMock.mock.calls.length).toBeGreaterThanOrEqual(3);
  });

  it('ends the wait at once when the caller aborts, with no further request and no failure log for the cancel', async () => {
    const fetchMock = vi.fn().mockResolvedValue(rateLimited('60s'));
    vi.stubGlobal('fetch', fetchMock);
    const controller = new AbortController();
    const { embedder: e, logger } = embedder();
    const result = e.embed(['a'], { signal: controller.signal }).catch((err: unknown) => err);
    await vi.advanceTimersByTimeAsync(10);
    controller.abort(new Error('client gone'));
    expect(await result).toEqual(new Error('client gone'));
    await vi.advanceTimersByTimeAsync(120000);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledTimes(1);
  });
});

describe('GeminiEmbedder quota use', () => {
  it('sends the first groups at once, makes the next wait for room, and says so', async () => {
    const fetchMock = vi.fn(async (_url: string, init: RequestInit) => batchOk((JSON.parse(String(init.body)) as { requests: unknown[] }).requests.length));
    vi.stubGlobal('fetch', fetchMock);
    const quota = new QuotaWindow(20); // bulk budget 18
    const waits: Array<{ group: number; waitMs: number }> = [];
    const usage = { groups: 0, quotaWaitMs: 0 };
    const { embedder: e } = embedder({ quota, batchSize: 9 });
    const texts = Array.from({ length: 27 }, (_, n) => `t${n}`);
    const result = e.embed(texts, { onQuotaWait: (wait) => waits.push(wait), usage });
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(waits).toEqual([{ group: 2, waitMs: 62000 }]);
    await vi.advanceTimersByTimeAsync(62000);
    expect(await result).toHaveLength(27);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(usage.groups).toBe(3);
    expect(usage.quotaWaitMs).toBe(62000);
  });

  it('counts a chat question in the window without waiting for it', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ embedding: { values: Array.from({ length: DIMENSIONS }, () => 1) } }))));
    const quota = new QuotaWindow(100);
    const { embedder: e } = embedder({ quota });
    await e.embed(['question'], { priority: 'interactive' });
    expect(quota.used).toBe(1);
  });

  it('shrinks the group size to the bulk budget', async () => {
    const fetchMock = vi.fn(async (_url: string, init: RequestInit) => batchOk((JSON.parse(String(init.body)) as { requests: unknown[] }).requests.length));
    vi.stubGlobal('fetch', fetchMock);
    const { embedder: e } = embedder({ quota: new QuotaWindow(10), batchSize: 30 }); // bulk budget 9
    const result = e.embed(Array.from({ length: 9 }, (_, n) => `t${n}`));
    await vi.advanceTimersByTimeAsync(0);
    expect(await result).toHaveLength(9);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
