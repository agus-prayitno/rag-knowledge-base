import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ProviderError } from './provider.js';
import { GeminiEmbedder } from './service.js';

const DIMENSIONS = 1536;
const values = (n: number, length = DIMENSIONS) => Array.from({ length }, () => n);
const batchBody = (init: RequestInit) => JSON.parse(String(init.body)) as { requests: Array<{ model: string; outputDimensionality: number; content: { parts: Array<{ text: string }> } }> };
const textsOf = (init: RequestInit) => batchBody(init).requests.map((request) => request.content.parts[0].text);
const batchOk = (n: number, count: number, length = DIMENSIONS) => new Response(JSON.stringify({ embeddings: Array.from({ length: count }, () => ({ values: values(n, length) })) }));
const hang = (_url: unknown, init: RequestInit) => new Promise<Response>((_resolve, reject) => {
  init.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true });
});

function embedder(options: { batchSize?: number; concurrency?: number } = {}) {
  const logger = { warn: vi.fn(), info: vi.fn() };
  return { logger, embedder: new GeminiEmbedder({ key: 'secret-key', batchSize: 2, batchTimeoutMs: 1000, concurrency: 4, logger, ...options }) };
}

beforeEach(() => { vi.useFakeTimers(); vi.spyOn(Math, 'random').mockReturnValue(0); });
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe('GeminiEmbedder bulk groups', () => {
  it('sends texts in order, in groups, each entry with its own model and 1536 dimensions', async () => {
    const fetchMock = vi.fn(async (_url: string, init: RequestInit) => {
      const texts = textsOf(init);
      return new Response(JSON.stringify({ embeddings: texts.map((text) => ({ values: values(Number(text.slice(1))) })) }));
    });
    vi.stubGlobal('fetch', fetchMock);
    const progress: number[] = [];
    const { embedder: e } = embedder();
    const vectors = await e.embed(['t1', 't2', 't3', 't4', 't5'], { onProgress: (done) => progress.push(done) });
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(String(fetchMock.mock.calls[0][0])).toContain('models/gemini-embedding-2:batchEmbedContents');
    for (const [, init] of fetchMock.mock.calls) {
      for (const request of batchBody(init as RequestInit).requests) {
        expect(request.model).toBe('models/gemini-embedding-2');
        expect(request.outputDimensionality).toBe(1536);
      }
    }
    expect(vectors.map((vector) => vector[0])).toEqual([1, 2, 3, 4, 5]);
    expect(progress).toEqual([2, 4, 5]);
  });

  it('keeps vectors in input order when groups finish out of order', async () => {
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => {
      const texts = textsOf(init);
      await new Promise((resolve) => setTimeout(resolve, texts[0] === 'a' ? 50 : 5));
      return new Response(JSON.stringify({ embeddings: texts.map((text) => ({ values: values(text === 'a' ? 1 : 2) })) }));
    }));
    const promise = embedder().embedder.embed(['a', 'a', 'b', 'b']);
    await vi.advanceTimersByTimeAsync(100);
    expect((await promise).map((vector) => vector[0])).toEqual([1, 1, 2, 2]);
  });

  it.each([
    ['a 400', () => new Response('{}', { status: 400 })],
    ['a 200 that is not JSON', () => new Response('not json')],
    ['too few embeddings', () => batchOk(1, 1)],
    ['a vector of 1535 numbers', () => batchOk(1, 2, 1535)],
    ['a vector with a non number', () => new Response(JSON.stringify({ embeddings: [{ values: [...values(1, 1535), 'x'] }, { values: values(1) }] }))],
  ])('ends the file at once on %s, with no retry and no stored vector', async (_name, make) => {
    const fetchMock = vi.fn(() => Promise.resolve(make()));
    vi.stubGlobal('fetch', fetchMock);
    const { embedder: e, logger } = embedder();
    const error = await e.embed(['a', 'b']).catch((err: unknown) => err) as ProviderError;
    expect(error).toBeInstanceOf(ProviderError);
    expect(error.retryable).toBe(false);
    expect(error.attempts).toBe(1);
    expect(error.message).toBe('Embedding provider request failed');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledTimes(1);
  });

  it('retries a 503 after a one second backoff and then succeeds', async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(new Response('', { status: 503 })).mockResolvedValueOnce(batchOk(3, 2));
    vi.stubGlobal('fetch', fetchMock);
    const { embedder: e, logger } = embedder();
    const result = e.embed(['a', 'b']);
    await vi.advanceTimersByTimeAsync(1100);
    expect(await result).toHaveLength(2);
    expect(logger.warn.mock.calls[0][0]).toMatchObject({ op: 'embed', attempt: 1, outcome: 'retry', batch_size: 2, max_attempts: 4, wait_ms: 1000, wait_source: 'backoff' });
  });

  it('reports a retryable timeout with the attempt count after the last hang', async () => {
    vi.stubGlobal('fetch', vi.fn(hang));
    const { embedder: e } = embedder();
    const result = e.embed(['a']).catch((err: unknown) => err);
    await vi.advanceTimersByTimeAsync(12000);
    const error = await result as ProviderError;
    expect(error.kind).toBe('timeout');
    expect(error.message).toBe('Embedding provider timed out after 1s');
    expect(error).toMatchObject({ retryable: true, attempts: 4 });
  });

  it('fails the file fast: the other group is aborted and queued groups never call fetch', async () => {
    const calls: string[][] = [];
    const signals: AbortSignal[] = [];
    vi.stubGlobal('fetch', vi.fn((url: string, init: RequestInit) => {
      const texts = textsOf(init);
      calls.push(texts); signals.push(init.signal as AbortSignal);
      return texts[0] === 'b1' ? Promise.resolve(new Response('{}', { status: 400 })) : hang(url, init);
    }));
    const { embedder: e } = embedder({ batchSize: 1, concurrency: 3 });
    const error = await e.embed(['a1', 'b1', 'c1', 'd1', 'e1', 'f1']).catch((err: unknown) => err);
    expect(error).toBeInstanceOf(ProviderError);
    expect(calls).toEqual([['a1'], ['b1']]);
    expect(signals.every((signal) => signal.aborted)).toBe(true);
  });

  it('never lets bulk take the last slot, so a chat question starts at once', async () => {
    const started: string[] = [];
    const releases: Array<() => void> = [];
    vi.stubGlobal('fetch', vi.fn((url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body));
      started.push(body.requests ? textsOf(init)[0] : body.content.parts[0].text);
      return new Promise<Response>((resolve) => releases.push(() => resolve(
        body.requests ? batchOk(1, 1) : new Response(JSON.stringify({ embedding: { values: [1] } })),
      )));
    }));
    const { embedder: e } = embedder({ batchSize: 1, concurrency: 2 });
    const bulk = e.embed(['b1', 'b2', 'b3']);
    await vi.advanceTimersByTimeAsync(0);
    expect(started).toEqual(['b1']); // concurrency 2 leaves one slot for chat
    const chat = e.embed(['question'], { priority: 'interactive' });
    await vi.advanceTimersByTimeAsync(0);
    expect(started).toEqual(['b1', 'question']);
    while (releases.length) { releases.shift()!(); await vi.advanceTimersByTimeAsync(0); }
    await Promise.all([bulk, chat]);
    expect(started).toEqual(['b1', 'question', 'b2', 'b3']);
  });

  it('lets bulk use the single slot when the cap is 1', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => batchOk(1, 1)));
    const { embedder: e } = embedder({ batchSize: 1, concurrency: 1 });
    expect(await e.embed(['a', 'b'])).toHaveLength(2);
  });
});
