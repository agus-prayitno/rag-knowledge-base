import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MemoryRepository } from './repository.js';
import { FakeEmbedder, RagService } from './service.js';
import type { SseEvent } from '@rag/domain';

const frame = (text: string) => `data: {"candidates":[{"content":{"parts":[{"text":"${text}"}]}}]}\n\n`;
const encoder = new TextEncoder();

/** A fetch whose body the test pushes into; it errors when the request signal aborts. */
function controlledStream() {
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  let signal: AbortSignal | undefined;
  const fetchMock = vi.fn((_url: string, init: RequestInit) => {
    signal = init.signal as AbortSignal;
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        controller = c;
        signal?.addEventListener('abort', () => c.error(new DOMException('aborted', 'AbortError')), { once: true });
      },
    });
    return Promise.resolve(new Response(body));
  });
  return { fetchMock, push: (text: string) => controller.enqueue(encoder.encode(text)), close: () => controller.close(), get signal() { return signal; } };
}

async function collect(iterator: AsyncGenerator<SseEvent>) {
  const events: SseEvent[] = [];
  for await (const event of iterator) events.push(event);
  return events;
}

async function ready(logger = { warn: vi.fn(), info: vi.fn() }) {
  const service = new RagService(new MemoryRepository(), new FakeEmbedder(), 'key', { firstTokenTimeoutMs: 20000, idleTimeoutMs: 15000, logger });
  await service.ingest({ source_path: 'guide.md', content: 'Streaming sends tokens to the browser.' });
  return { service, logger };
}

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe('generation timeouts', () => {
  it('falls back with a notice when no token arrives by the first token deadline', async () => {
    const stream = controlledStream();
    vi.stubGlobal('fetch', stream.fetchMock);
    const { service, logger } = await ready();
    const events = collect(service.chatEvents('How?'));
    await vi.advanceTimersByTimeAsync(20000);
    const all = await events;

    expect(all.map((e) => e.event)).toEqual(['sources', 'notice', 'token', 'done']);
    expect(all[1].data).toEqual({
      code: 'GENERATION_PROVIDER_ERROR',
      message: 'Generation timed out; showing retrieved excerpts instead.',
      reason: 'No response from the generation provider within 20s.',
    });
    expect(all[3].data).toEqual({ finish_reason: 'fallback' });
    expect(stream.signal?.aborted).toBe(true);
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn.mock.calls[0][0]).toMatchObject({ op: 'generate', phase: 'first_token', attempt: 1, cause: 'timeout', outcome: 'timeout' });
    expect(JSON.stringify(logger.warn.mock.calls)).not.toMatch(/key=|googleapis|Streaming/);
  });

  it('still cuts the stream when only empty frames arrive', async () => {
    const stream = controlledStream();
    vi.stubGlobal('fetch', stream.fetchMock);
    const { service } = await ready();
    const events = collect(service.chatEvents('How?'));
    await vi.advanceTimersByTimeAsync(10000);
    stream.push(frame(''));
    await vi.advanceTimersByTimeAsync(10000);
    expect((await events).map((e) => e.event)).toEqual(['sources', 'notice', 'token', 'done']);
  });

  it('emits one error and no fallback when the stream goes quiet after a token', async () => {
    const stream = controlledStream();
    vi.stubGlobal('fetch', stream.fetchMock);
    const { service, logger } = await ready();
    const events = collect(service.chatEvents('How?'));
    await vi.advanceTimersByTimeAsync(100);
    stream.push(frame('Hello'));
    await vi.advanceTimersByTimeAsync(15000);
    const all = await events;

    expect(all.map((e) => e.event)).toEqual(['sources', 'token', 'error']);
    expect(all[2].data).toEqual({
      code: 'GENERATION_PROVIDER_ERROR',
      message: 'The answer stopped because the generation provider stopped responding (no data for 15s).',
    });
    expect(logger.warn.mock.calls[0][0]).toMatchObject({ op: 'generate', phase: 'idle' });
  });

  it('completes a long stream whose chunks keep arriving inside the idle window', async () => {
    const stream = controlledStream();
    vi.stubGlobal('fetch', stream.fetchMock);
    const { service, logger } = await ready();
    const events = collect(service.chatEvents('How?'));
    for (let i = 0; i < 6; i += 1) {
      await vi.advanceTimersByTimeAsync(10000);
      stream.push(frame(`t${i}`));
    }
    stream.close();
    const all = await events;
    expect(all.at(-1)).toEqual({ event: 'done', data: { finish_reason: 'stop' } });
    expect(all.filter((e) => e.event === 'token')).toHaveLength(6);
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it('does not count time the consumer spends before pulling the next event', async () => {
    const stream = controlledStream();
    vi.stubGlobal('fetch', stream.fetchMock);
    const { service } = await ready();
    const iterator = service.chatEvents('How?');
    const sources = await iterator.next();
    expect(sources.value.event).toBe('sources');
    const first = iterator.next();
    await vi.advanceTimersByTimeAsync(100);
    stream.push(frame('a'));
    expect((await first).value.event).toBe('token');
    stream.push(frame('b'));
    await vi.advanceTimersByTimeAsync(60000); // slow consumer, healthy provider
    stream.close();
    const rest: string[] = [];
    for await (const event of iterator) rest.push(event.event);
    expect(rest).toEqual(['token', 'done']);
  });

  it('stays silent and logs nothing when the client disconnects mid generation', async () => {
    const stream = controlledStream();
    vi.stubGlobal('fetch', stream.fetchMock);
    const { service, logger } = await ready();
    const controller = new AbortController();
    const events = collect(service.chatEvents('How?', 5, controller.signal));
    await vi.advanceTimersByTimeAsync(100);
    controller.abort();
    expect((await events).map((e) => e.event)).toEqual(['sources']);
    expect(logger.warn).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('yields nothing when the client disconnects during the question embedding', async () => {
    const service = new RagService(new MemoryRepository(), new FakeEmbedder(), 'key');
    const controller = new AbortController();
    vi.spyOn(FakeEmbedder.prototype, 'embed').mockImplementation(async () => { controller.abort(); throw controller.signal.reason; });
    expect(await collect(service.chatEvents('How?', 5, controller.signal))).toEqual([]);
  });

  it('keeps the existing wording for non timeout failures', async () => {
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(new Response('no', { status: 500 }))));
    const { service } = await ready();
    const all = await collect(service.chatEvents('How?'));
    expect(all[1].data.message).toBe('Generation failed; showing retrieved excerpts instead.');
  });
});
