import { request as httpRequest } from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, expect, it, vi } from 'vitest';
import { buildApp } from './app.js';
import { ProviderError } from './provider.js';
import { MemoryRepository } from './repository.js';
import { FakeEmbedder, RagService } from './service.js';

const frames = (payload: string) => payload.split('\n\n').filter((frame) => frame && !frame.startsWith(':')).map((frame) => ({
  event: frame.match(/^event: (.+)$/m)![1],
  data: JSON.parse(frame.match(/^data: (.+)$/m)![1]),
}));
const big = 'Lorem ipsum dolor sit amet. '.repeat(3100);

describe('POST /api/rag/ingest/stream', () => {
  it('sends retry and quota_wait frames between progress and the file result', async () => {
    const embedder = new FakeEmbedder();
    vi.spyOn(embedder, 'embed').mockImplementation(async (texts, options) => {
      options?.onQuotaWait?.({ group: 0, waitMs: 12000 });
      options?.onRetry?.({ group: 0, attempt: 1, maxAttempts: 4, waitMs: 18000, cause: 'rate_limited' });
      return texts.map(() => Array<number>(8).fill(1));
    });
    const app = buildApp(new RagService(new MemoryRepository(), embedder));
    const stream = await app.inject({ method: 'POST', url: '/api/rag/ingest/stream', payload: { files: [{ source_path: 'a.md', content: 'short note' }] } });
    const events = frames(stream.payload);
    expect(events.map((event) => event.event)).toEqual(['file_start', 'progress', 'quota_wait', 'retry', 'file_done', 'done']);
    expect(events[2].data).toEqual({ source_path: 'a.md', group: 0, wait_ms: 12000 });
    expect(events[3].data).toEqual({ source_path: 'a.md', group: 0, attempt: 1, max_attempts: 4, wait_ms: 18000, cause: 'rate_limited' });
    await app.close();
  });

  it('answers a bad body with the normal 400 and opens no stream', async () => {
    const app = buildApp(new RagService(new MemoryRepository(), new FakeEmbedder()));
    const response = await app.inject({ method: 'POST', url: '/api/rag/ingest/stream', payload: { files: [] } });
    expect(response.statusCode).toBe(400);
    expect(response.headers['content-type']).toContain('application/json');
    expect(response.json().error.code).toBe('VALIDATION_ERROR');
    await app.close();
  });

  it('turns an empty file into a per file validate failure and still saves the others', async () => {
    const app = buildApp(new RagService(new MemoryRepository(), new FakeEmbedder()));
    const payload = { files: [{ source_path: 'empty.md', content: '' }, { source_path: 'ok.md', content: 'short note' }] };
    const stream = await app.inject({ method: 'POST', url: '/api/rag/ingest/stream', payload });
    expect(stream.statusCode).toBe(200);
    const events = frames(stream.payload);
    expect(events.map((event) => event.event).filter((name) => name !== 'progress')).toEqual(['file_start', 'file_failed', 'file_start', 'file_done', 'done']);
    expect(events.find((event) => event.event === 'file_failed')!.data).toMatchObject({ source_path: 'empty.md', stage: 'validate', code: 'VALIDATION_ERROR', retryable: false });
    const json = await app.inject({ method: 'POST', url: '/api/rag/ingest', payload });
    expect(json.statusCode).toBe(207);
    expect(json.json().succeeded.map((file: { source_path: string }) => file.source_path)).toEqual(['ok.md']);
    expect(json.json().failed[0]).toMatchObject({ source_path: 'empty.md', stage: 'validate', retryable: false });
    await app.close();
  });

  it('streams file_start, progress, file_done and one done with the JSON route summary', async () => {
    const app = buildApp(new RagService(new MemoryRepository(), new FakeEmbedder(8, 50)));
    const response = await app.inject({ method: 'POST', url: '/api/rag/ingest/stream', payload: { files: [{ source_path: 'note.md', content: big }, { source_path: 'b.md', content: 'short' }] } });
    expect(response.statusCode).toBe(200);
    expect(response.headers['content-type']).toBe('text/event-stream');
    const events = frames(response.payload);
    expect(events.map((event) => event.event).filter((name) => name !== 'progress')).toEqual(['file_start', 'file_done', 'file_start', 'file_done', 'done']);
    const done = events.at(-1)!.data;
    expect(done.has_failures).toBe(false);
    expect(done.succeeded.map((file: { source_path: string }) => file.source_path)).toEqual(['note.md', 'b.md']);
    expect(events.find((event) => event.event === 'file_done')!.data.chunk_count).toBe(done.succeeded[0].chunk_count);
    await app.close();
  });

  it('reports a failed file with its stage and goes on with the next one', async () => {
    const embedder = new FakeEmbedder();
    vi.spyOn(embedder, 'embed').mockRejectedValueOnce(new ProviderError('timeout', 'embed', 30000, { attempts: 2, retryable: true }));
    const app = buildApp(new RagService(new MemoryRepository(), embedder));
    const response = await app.inject({ method: 'POST', url: '/api/rag/ingest/stream', payload: { files: [{ source_path: 'a.md', content: 'one' }, { source_path: 'b.md', content: 'two' }] } });
    const events = frames(response.payload);
    expect(events.find((event) => event.event === 'file_failed')!.data).toEqual({
      source_path: 'a.md', error: 'Embedding provider timed out after 30s', code: 'EMBEDDING_PROVIDER_ERROR', stage: 'embed', retryable: true, attempts: 2, reason: 'timeout',
    });
    expect(events.at(-1)).toMatchObject({ event: 'done', data: { has_failures: true } });
    await app.close();
  });

  it('sends one error event when something outside a file breaks', async () => {
    const service = new RagService(new MemoryRepository(), new FakeEmbedder());
    vi.spyOn(service, 'batch').mockRejectedValueOnce(new Error('secret detail'));
    const app = buildApp(service);
    const response = await app.inject({ method: 'POST', url: '/api/rag/ingest/stream', payload: { files: [{ source_path: 'a.md', content: 'one' }] } });
    expect(frames(response.payload)).toEqual([{ event: 'error', data: { code: 'INTERNAL_ERROR', message: 'The upload could not be completed. Please try again.' } }]);
    expect(response.payload).not.toContain('secret detail');
    await app.close();
  });

  it('cancels embedding when the client leaves, writes no more, and lets the app close', async () => {
    let seenSignal: AbortSignal | undefined;
    const embedder = new FakeEmbedder();
    vi.spyOn(embedder, 'embed').mockImplementation((_texts, options) => new Promise((_resolve, reject) => {
      seenSignal = options?.signal;
      options?.signal?.addEventListener('abort', () => reject(options.signal!.reason), { once: true });
    }));
    const repo = new MemoryRepository();
    const replace = vi.spyOn(repo, 'replace');
    const app = buildApp(new RagService(repo, embedder));
    await app.listen({ port: 0, host: '127.0.0.1' });
    const { port } = app.server.address() as AddressInfo;
    const body = JSON.stringify({ files: [{ source_path: 'a.md', content: 'one' }, { source_path: 'b.md', content: 'two' }] });
    const req = httpRequest({ port, host: '127.0.0.1', method: 'POST', path: '/api/rag/ingest/stream', headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) } });
    const firstChunk = new Promise<string>((resolve) => req.on('response', (res) => res.once('data', (chunk) => resolve(String(chunk)))));
    req.on('error', () => undefined);
    req.end(body);
    expect(await firstChunk).toContain('event: file_start');
    req.destroy();
    await vi.waitFor(() => expect(seenSignal?.aborted).toBe(true));
    await app.close();
    expect(replace).not.toHaveBeenCalled();
    expect(vi.mocked(embedder.embed)).toHaveBeenCalledTimes(1); // the second file never started
  });
});

describe('POST /api/rag/ingest and MCP failure fields', () => {
  it('adds code, stage and retryable to 207 failures', async () => {
    const app = buildApp(new RagService(new MemoryRepository(), new FakeEmbedder()));
    const response = await app.inject({ method: 'POST', url: '/api/rag/ingest', payload: { files: [{ source_path: 'a.txt', content: 'one' }, { source_path: 'b.pdf', content: 'two' }] } });
    expect(response.statusCode).toBe(207);
    expect(response.json().failed).toEqual([{ source_path: 'b.pdf', error: 'Only markdown and text files are supported', code: 'UNSUPPORTED_MEDIA_TYPE', stage: 'validate', retryable: false }]);
    await app.close();
  });

  it('keeps the MCP error message first and adds the structured failure second', async () => {
    const embedder = new FakeEmbedder();
    vi.spyOn(embedder, 'embed').mockRejectedValue(new ProviderError('rate_limited', 'embed', undefined, { attempts: 2, retryable: true }));
    const app = buildApp(new RagService(new MemoryRepository(), embedder));
    const response = await app.inject({ method: 'POST', url: '/mcp', payload: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'ingest_document', arguments: { source_path: 'a.md', content: 'x' } } } });
    const result = response.json().result;
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toBe('Embedding provider rate limited the request');
    expect(JSON.parse(result.content[1].text)).toEqual({ code: 'EMBEDDING_PROVIDER_ERROR', stage: 'embed', retryable: true, attempts: 2, reason: 'rate_limited' });
    await app.close();
  });
});
