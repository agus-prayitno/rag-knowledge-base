import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ProviderError } from './provider.js';
import { GeminiEmbedder, retryDelayMs } from './service.js';

const vector = (n = 1) => new Response(JSON.stringify({ embedding: { values: [n] } }));
const hang = (_url: unknown, init: RequestInit) => new Promise<Response>((_resolve, reject) => {
  init.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true });
});

function embedder(logger = { warn: vi.fn() }, concurrency = 4) {
  return { logger, embedder: new GeminiEmbedder({ key: 'secret-key', timeoutMs: 1000, concurrency, logger }) };
}

beforeEach(() => { vi.useFakeTimers(); vi.spyOn(Math, 'random').mockReturnValue(0); });
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe('GeminiEmbedder timeouts and retry', () => {
  it('aborts a hung attempt at the deadline and retries once', async () => {
    const fetchMock = vi.fn().mockImplementationOnce(hang).mockResolvedValueOnce(vector(7));
    vi.stubGlobal('fetch', fetchMock);
    const { embedder: e, logger } = embedder();
    const result = e.embed(['a']);
    await vi.advanceTimersByTimeAsync(1000 + 500);
    expect(await result).toEqual([[7]]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn.mock.calls[0][0]).toMatchObject({ op: 'embed', phase: 'request', attempt: 1, cause: 'timeout', outcome: 'retry' });
  });

  it('throws a timeout ProviderError after two hangs and logs retry then failed', async () => {
    vi.stubGlobal('fetch', vi.fn(hang));
    const { embedder: e, logger } = embedder();
    const result = e.embed(['a']).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(5000);
    const error = await result as ProviderError;
    expect(error).toBeInstanceOf(ProviderError);
    expect(error.kind).toBe('timeout');
    expect(error.message).toBe('Embedding provider timed out after 1s');
    expect(error.code).toBe('EMBEDDING_PROVIDER_ERROR');
    expect(logger.warn.mock.calls.map(([d]) => d.outcome)).toEqual(['retry', 'failed']);
    expect(JSON.stringify(logger.warn.mock.calls)).not.toMatch(/secret-key|key=|googleapis/);
  });

  it('waits for a numeric Retry-After, and the slot is free during the wait', async () => {
    let firstCalls = 0;
    const fetchMock = vi.fn((_url: string, init: RequestInit) => {
      const text = JSON.parse(String(init.body)).content.parts[0].text as string;
      if (text === 'b') return Promise.resolve(vector(2));
      firstCalls += 1;
      return Promise.resolve(firstCalls === 1
        ? new Response('', { status: 429, headers: { 'retry-after': '2' } })
        : vector(1));
    });
    vi.stubGlobal('fetch', fetchMock);
    const { embedder: e } = embedder(undefined, 1);
    const result = e.embed(['a']);
    await vi.advanceTimersByTimeAsync(1999);
    expect(firstCalls).toBe(1);
    // The only slot is free while the first call waits, so another caller gets it.
    expect(await e.embed(['b'], { priority: 'interactive' })).toEqual([[2]]);
    await vi.advanceTimersByTimeAsync(1);
    expect(await result).toEqual([[1]]);
    expect(firstCalls).toBe(2);
  });

  it('computes retry delays', () => {
    expect(retryDelayMs('2')).toBe(2000);
    expect(retryDelayMs('99')).toBe(5000);
    expect(retryDelayMs('0')).toBe(0);
    expect(retryDelayMs('Wed, 21 Oct 2026 07:28:00 GMT')).toBe(500);
    expect(retryDelayMs(null)).toBe(500);
  });

  it('retries a 503 with an HTML body once, then reports a failed kind', async () => {
    const fetchMock = vi.fn(() => Promise.resolve(new Response('<html>', { status: 503 })));
    vi.stubGlobal('fetch', fetchMock);
    const { embedder: e } = embedder();
    const result = e.embed(['a']).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(2000);
    expect(((await result) as ProviderError).message).toBe('Embedding provider request failed');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('reports rate limiting after a final 429', async () => {
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(new Response('', { status: 429 }))));
    const { embedder: e } = embedder();
    const result = e.embed(['a']).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(2000);
    expect(((await result) as ProviderError).message).toBe('Embedding provider rate limited the request');
  });

  it.each([
    ['a 400', () => new Response('{}', { status: 400 })],
    ['a 200 with a bad body', () => new Response('not json')],
    ['a 200 with no vector', () => new Response('{"embedding":{}}')],
  ])('does not retry %s', async (_name, make) => {
    const fetchMock = vi.fn(() => Promise.resolve(make()));
    vi.stubGlobal('fetch', fetchMock);
    const { embedder: e, logger } = embedder();
    await expect(e.embed(['a'])).rejects.toBeInstanceOf(ProviderError);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn.mock.calls[0][0]).toMatchObject({ attempt: 1, outcome: 'failed' });
  });

  it('retries a network failure once', async () => {
    const fetchMock = vi.fn().mockRejectedValueOnce(new TypeError('fetch failed')).mockResolvedValueOnce(vector());
    vi.stubGlobal('fetch', fetchMock);
    const { embedder: e, logger } = embedder();
    const result = e.embed(['a']);
    await vi.advanceTimersByTimeAsync(500);
    await result;
    expect(logger.warn.mock.calls[0][0]).toMatchObject({ cause: 'network', outcome: 'retry' });
  });

  it('ends at once when the caller aborts during the backoff, with no retry and no log', async () => {
    const fetchMock = vi.fn(() => Promise.resolve(new Response('', { status: 503, headers: { 'retry-after': '3' } })));
    vi.stubGlobal('fetch', fetchMock);
    const { embedder: e, logger } = embedder();
    const controller = new AbortController();
    const result = e.embed(['a'], { signal: controller.signal }).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(10);
    controller.abort(new Error('client gone'));
    expect(((await result) as Error).message).toBe('client gone');
    await vi.advanceTimersByTimeAsync(5000);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledTimes(1); // only the first, retry-bound failure
  });

  it('does not log a cancelled attempt', async () => {
    vi.stubGlobal('fetch', vi.fn(hang));
    const { embedder: e, logger } = embedder();
    const controller = new AbortController();
    const result = e.embed(['a'], { signal: controller.signal }).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(10);
    controller.abort(new Error('stop'));
    await result;
    expect(logger.warn).not.toHaveBeenCalled();
  });
});

describe('GeminiEmbedder concurrency', () => {
  it('never has more than the cap in flight and frees every slot', async () => {
    let inFlight = 0;
    let peak = 0;
    vi.stubGlobal('fetch', vi.fn(async () => {
      inFlight += 1; peak = Math.max(peak, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 10));
      inFlight -= 1;
      return vector();
    }));
    const { embedder: e } = embedder(undefined, 4);
    const promise = e.embed(Array.from({ length: 20 }, (_, i) => `t${i}`));
    await vi.advanceTimersByTimeAsync(100);
    expect(await promise).toHaveLength(20);
    expect(peak).toBe(4);
    expect(inFlight).toBe(0);
  });

  it('gives a chat question the next free slot ahead of queued ingest chunks', async () => {
    const started: string[] = [];
    const releases: Array<() => void> = [];
    vi.stubGlobal('fetch', vi.fn((_url: string, init: RequestInit) => {
      started.push(JSON.parse(String(init.body)).content.parts[0].text);
      return new Promise<Response>((resolve) => releases.push(() => resolve(vector())));
    }));
    const { embedder: e } = embedder(undefined, 2);
    const bulk = e.embed(['b1', 'b2', 'b3', 'b4', 'b5']);
    const chat = e.embed(['question'], { priority: 'interactive' });
    await vi.advanceTimersByTimeAsync(0);
    expect(started).toEqual(['b1', 'b2']);
    releases.shift()!();
    await vi.advanceTimersByTimeAsync(0);
    expect(started[2]).toBe('question');
    while (releases.length) { releases.shift()!(); await vi.advanceTimersByTimeAsync(0); }
    await Promise.all([bulk, chat]);
  });

  it('fails the whole call fast: siblings abort, queued texts never call fetch, real error is reported', async () => {
    const calls: string[] = [];
    const signals: AbortSignal[] = [];
    vi.stubGlobal('fetch', vi.fn((_url: string, init: RequestInit) => {
      const text = JSON.parse(String(init.body)).content.parts[0].text as string;
      calls.push(text); signals.push(init.signal as AbortSignal);
      if (text === 't2') return Promise.resolve(new Response('{}', { status: 400 }));
      return hang(_url, init);
    }));
    const { embedder: e } = embedder(undefined, 3);
    const error = await e.embed(['t1', 't2', 't3', 't4', 't5', 't6']).catch((err: unknown) => err);
    expect(error).toBeInstanceOf(ProviderError);
    expect((error as ProviderError).kind).toBe('failed');
    expect(calls).toEqual(['t1', 't2', 't3']);
    expect(signals.every((s) => s.aborted)).toBe(true);
    const next = vi.fn(() => Promise.resolve(vector()));
    vi.stubGlobal('fetch', next);
    // all slots are free for the next document
    expect(await e.embed(['x', 'y', 'z', 'w'])).toHaveLength(4);
  });
});

describe('GeminiEmbedder guards', () => {
  it('reports whether a key is configured and refuses to call without one', async () => {
    const none = new GeminiEmbedder({ key: undefined });
    expect(none.configured).toBe(false);
    await expect(none.embed(['a'])).rejects.toThrow('GEMINI_API_KEY not configured');
    expect(new GeminiEmbedder({ key: 'k' }).configured).toBe(true);
  });

  it('never calls Gemini when the caller signal is already aborted', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const { embedder: e, logger } = embedder();
    const controller = new AbortController();
    controller.abort(new Error('before start'));
    await expect(e.embed(['a', 'b'], { signal: controller.signal })).rejects.toThrow('before start');
    expect(fetchMock).not.toHaveBeenCalled();
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it('returns an empty list without calling Gemini for no texts', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    expect(await embedder().embedder.embed([])).toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('keeps vectors in input order even when responses finish out of order', async () => {
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => {
      const text = JSON.parse(String(init.body)).content.parts[0].text as string;
      await new Promise((resolve) => setTimeout(resolve, text === 'first' ? 50 : 5));
      return vector(text === 'first' ? 1 : 2);
    }));
    const promise = embedder().embedder.embed(['first', 'second']);
    await vi.advanceTimersByTimeAsync(100);
    expect(await promise).toEqual([[1], [2]]);
  });

  it('sends the key only in the request URL and never in a thrown error or log', async () => {
    vi.stubGlobal('fetch', vi.fn(() => Promise.reject(new TypeError('fetch failed for https://x?key=secret-key'))));
    const { embedder: e, logger } = embedder();
    const result = e.embed(['a']).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(2000);
    const error = await result as ProviderError;
    expect(error.message).toBe('Embedding provider request failed');
    expect(JSON.stringify(logger.warn.mock.calls)).not.toContain('secret-key');
  });

  it('does not log a sibling that was cancelled by another text failing', async () => {
    vi.stubGlobal('fetch', vi.fn((_url: string, init: RequestInit) => {
      const text = JSON.parse(String(init.body)).content.parts[0].text as string;
      return text === 'bad' ? Promise.resolve(new Response('{}', { status: 400 })) : hang(_url, init);
    }));
    const { embedder: e, logger } = embedder();
    await expect(e.embed(['slow', 'bad'])).rejects.toBeInstanceOf(ProviderError);
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn.mock.calls[0][0]).toMatchObject({ attempt: 1, outcome: 'failed', status: 400 });
  });
});
