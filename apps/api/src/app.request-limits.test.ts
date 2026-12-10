import { request as httpRequest } from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, expect, it, vi } from 'vitest';
import { buildApp } from './app.js';
import { DEFAULT_REQUEST_LIMITS, FixedWindowCounter, type RequestLimits } from './rate-limit.js';
import { SlotPool } from './concurrency.js';
import type { RagService } from './service.js';

/** A service double: chat streams wait on `gate` (or the abort signal), everything else answers at once. */
function stub() {
  let open!: () => void;
  const gate = new Promise<void>((resolve) => { open = resolve; });
  const started = { count: 0 };
  const service = {
    documents: async () => [],
    delete: async () => ({}), tag: async () => ({}), setDate: async () => ({}),
    chat: vi.fn(async () => ({ answer: 'x', sources: [] })),
    ingest: vi.fn(async () => ({ ok: true })),
    batch: vi.fn(async () => ({ succeeded: [], failed: [], has_failures: false })),
    async *chatEvents(q: string, _k: number | undefined, signal?: AbortSignal) {
      if (q === 'poll') { yield { event: 'done', data: { finish_reason: 'stop' } }; return; } // answers at once
      started.count += 1;
      yield { event: 'sources', data: { sources: [] } };
      await Promise.race([gate, new Promise((resolve) => signal?.addEventListener('abort', resolve, { once: true }))]);
      yield { event: 'done', data: { finish_reason: 'stop' } };
    },
  };
  return { service: service as unknown as RagService, open, raw: service, started };
}
const limits = (over: Partial<RequestLimits> = {}): RequestLimits => ({ ...DEFAULT_REQUEST_LIMITS, ...over });
const chat = (app: ReturnType<typeof buildApp>, over: object = {}, remoteAddress = '10.0.0.1') => app.inject({ method: 'POST', url: '/api/rag/chat', payload: { question: 'hi' }, remoteAddress, ...over });
const file = { source_path: 'a.md', content: 'hello' };
const mcp = (app: ReturnType<typeof buildApp>, id: number, method: string, params?: object) => app.inject({ method: 'POST', url: '/mcp', payload: { jsonrpc: '2.0', id, method, ...(params ? { params } : {}) }, remoteAddress: '10.0.0.1' });
const build = (s: ReturnType<typeof stub>, over: Partial<RequestLimits> = {}) => buildApp(s.service, undefined, {}, undefined, limits(over));

describe('FixedWindowCounter and SlotPool', () => {
  it('allows max hits, refuses with the seconds left, and starts a new window', () => {
    let now = 1000;
    const counter = new FixedWindowCounter(2, 60_000, () => now);
    expect(counter.hit('a')).toEqual({ allowed: true }); expect(counter.hit('a')).toEqual({ allowed: true });
    now = 1500;
    expect(counter.hit('a')).toEqual({ allowed: false, retryAfterSeconds: 60 });
    expect(counter.hit('b')).toEqual({ allowed: true });
    now = 60_999; expect(counter.hit('a')).toEqual({ allowed: false, retryAfterSeconds: 1 });
    now = 61_000; expect(counter.hit('a')).toEqual({ allowed: true });
    now = 200_000; counter.sweep(); expect(counter.size).toBe(0);
    counter.close(); counter.close();
  });

  it('frees a slot once however often release is called, and refuses when full', () => {
    const pool = new SlotPool(1);
    const release = pool.tryAcquire()!;
    expect(pool.tryAcquire()).toBeNull();
    release(); release();
    expect(pool.inUse).toBe(0);
    expect(pool.tryAcquire()).not.toBeNull();
  });
});

describe('request budgets', () => {
  it('refuses a chat over the budget with 429, Retry-After, and no stream (invalid bodies count too)', async () => {
    const s = stub(); s.open();
    const app = build(s, { chatPerWindow: 2 });
    expect((await chat(app, { payload: {} })).statusCode).toBe(400);
    expect((await chat(app)).statusCode).toBe(200);
    const refused = await chat(app);
    expect(refused.statusCode).toBe(429);
    expect(refused.headers['content-type']).toContain('application/json');
    expect(refused.headers['retry-after']).toBe(String(refused.json().error.retry_after_seconds));
    expect(refused.json().error).toMatchObject({ code: 'RATE_LIMITED', message: expect.stringContaining('Try again in') });
    await app.close();
  });

  it('keeps separate budgets per forwarded address and falls back to the socket address', async () => {
    const s = stub(); s.open();
    const app = build(s, { chatPerWindow: 1 });
    const viaProxy = (ip: string) => chat(app, { headers: { 'x-forwarded-for': ip } });
    expect((await viaProxy('1.1.1.1')).statusCode).toBe(200);
    expect((await viaProxy('2.2.2.2')).statusCode).toBe(200);
    expect((await viaProxy('1.1.1.1')).statusCode).toBe(429);
    expect((await chat(app)).statusCode).toBe(200);
    expect((await chat(app)).statusCode).toBe(429);
    await app.close();
  });

  it('shares one ingest budget between the JSON and stream routes, and the stream route then answers JSON', async () => {
    const s = stub();
    const app = build(s, { ingestPerWindow: 2 });
    const post = (url: string) => app.inject({ method: 'POST', url, payload: { files: [file] } });
    expect((await post('/api/rag/ingest')).statusCode).toBe(200);
    expect((await post('/api/rag/ingest/stream')).statusCode).toBe(200);
    const refused = await post('/api/rag/ingest/stream');
    expect(refused.statusCode).toBe(429);
    expect(refused.headers['content-type']).toContain('application/json');
    expect(refused.json().error.code).toBe('RATE_LIMITED');
    await app.close();
  });

  it('counts only MCP tools/call, and refuses over the budget with a tool error that echoes the id', async () => {
    const s = stub();
    const app = build(s, { mcpPerWindow: 2 });
    expect((await mcp(app, 1, 'tools/call', { name: 'nope' })).json().result.isError).toBe(true); // unknown tool still counts
    expect((await mcp(app, 2, 'tools/call', { name: 'delete_document', arguments: { source_path: 'a.md' } })).json().result.isError).toBe(false);
    const refused = await mcp(app, 3, 'tools/call', { name: 'delete_document', arguments: { source_path: 'a.md' } });
    expect(refused.statusCode).toBe(200);
    expect(refused.json()).toMatchObject({ id: 3, result: { isError: true } });
    expect(JSON.parse(refused.json().result.content[1].text)).toEqual({ code: 'RATE_LIMITED', retry_after_seconds: expect.any(Number) });
    for (const method of ['ping', 'tools/list', 'initialize']) expect((await mcp(app, 4, method)).statusCode).toBe(200);
    await app.close();
  });

  it('never limits the other routes', async () => {
    const s = stub();
    const app = build(s, { chatPerWindow: 1, ingestPerWindow: 1, mcpPerWindow: 1 });
    for (let i = 0; i < 5; i += 1) {
      for (const url of ['/health', '/api/rag/health', '/api/rag/config', '/api/rag/documents']) expect((await app.inject({ url })).statusCode).toBe(200);
      for (const [url, payload] of [['/api/rag/delete', { source_path: 'a.md' }], ['/api/rag/tag', { source_path: 'a.md', tag: null }], ['/api/rag/date', { source_path: 'a.md', event_date: null }]] as const) expect((await app.inject({ method: 'POST', url, payload })).statusCode).toBe(200);
    }
    await app.close();
  });
});

describe('stream slots', () => {
  it('refuses a chat when the pool is full, with the busy hint, and frees the slot when the stream ends', async () => {
    const s = stub();
    const app = build(s, { chatSlots: 1, chatBusyRetrySeconds: 7 });
    const first = chat(app);
    await vi.waitFor(() => expect(s.started.count).toBe(1));
    expect((await chat(app, {}, '10.0.0.2')).statusCode).toBe(429);
    const busy = await chat(app, {}, '10.0.0.3');
    expect(busy.headers['retry-after']).toBe('7');
    expect(busy.json().error).toMatchObject({ code: 'TOO_MANY_STREAMS', retry_after_seconds: 7 });
    const search = await mcp(app, 9, 'tools/call', { name: 'search_knowledge_base', arguments: { question: 'hi' } });
    expect(JSON.parse(search.json().result.content[1].text).code).toBe('TOO_MANY_STREAMS');
    s.open(); await first;
    expect((await chat(app, {}, '10.0.0.4')).statusCode).toBe(200);
    await app.close();
  });

  it('holds the ingest pool for the JSON, stream and MCP routes, and a bad MCP argument beats busy', async () => {
    const s = stub();
    let release!: () => void;
    s.raw.batch.mockImplementationOnce(() => new Promise((resolve) => { release = () => resolve({ succeeded: [], failed: [], has_failures: false }); }));
    const app = build(s, { ingestSlots: 1, ingestBusyRetrySeconds: 30, ingestPerWindow: 100 });
    const first = app.inject({ method: 'POST', url: '/api/rag/ingest', payload: { files: [file] } });
    await vi.waitFor(() => expect(s.raw.batch).toHaveBeenCalled());
    const json = await app.inject({ method: 'POST', url: '/api/rag/ingest', payload: { files: [file] } });
    expect(json.statusCode).toBe(429); expect(json.headers['retry-after']).toBe('30');
    const stream = await app.inject({ method: 'POST', url: '/api/rag/ingest/stream', payload: { files: [file] } });
    expect(stream.statusCode).toBe(429); expect(stream.headers['content-type']).toContain('application/json');
    const tool = await mcp(app, 1, 'tools/call', { name: 'ingest_document', arguments: file });
    expect(JSON.parse(tool.json().result.content[1].text).code).toBe('TOO_MANY_STREAMS');
    const bad = await mcp(app, 2, 'tools/call', { name: 'ingest_document', arguments: { source_path: 'a.md' } });
    expect(bad.json().result.content[0].text).toContain('content');
    expect(bad.json().result.content).toHaveLength(1);
    release(); await first;
    expect((await app.inject({ method: 'POST', url: '/api/rag/ingest', payload: { files: [file] } })).statusCode).toBe(200);
    await app.close();
  });

  it('still answers 400 and 413 on a full pool, never 429 for a request that was never going to stream', async () => {
    const s = stub();
    const app = build(s, { chatSlots: 1, ingestSlots: 1 });
    const first = chat(app);
    await vi.waitFor(() => expect(s.started.count).toBe(1));
    expect((await chat(app, {}, '10.0.0.2')).statusCode).toBe(429);
    expect((await chat(app, { payload: { question: 'hi', session: { turns: 'x' } } }, '10.0.0.5')).statusCode).toBe(400);
    s.open(); await first;
    await app.close();
  });

  it('answers an oversized ingest with 413, not 429, while the ingest pool is full (AC-8)', async () => {
    const s = stub();
    let release!: () => void;
    s.raw.batch.mockImplementationOnce(() => new Promise((resolve) => { release = () => resolve({ succeeded: [], failed: [], has_failures: false }); }));
    const app = build(s, { ingestSlots: 1, ingestPerWindow: 100 });
    const first = app.inject({ method: 'POST', url: '/api/rag/ingest', payload: { files: [file] } });
    await vi.waitFor(() => expect(s.raw.batch).toHaveBeenCalled());
    const small = await app.inject({ method: 'POST', url: '/api/rag/ingest', payload: { files: [file] } });
    expect(small.statusCode).toBe(429); // the pool really is full
    const tooMany = Array.from({ length: 51 }, (_, i) => ({ source_path: `f${i}.md`, content: 'x' }));
    for (const url of ['/api/rag/ingest', '/api/rag/ingest/stream']) {
      const res = await app.inject({ method: 'POST', url, payload: { files: tooMany } });
      expect(res.statusCode).toBe(413);
      expect(res.json().error.code).toBe('LIMIT_EXCEEDED');
    }
    release(); await first;
    await app.close();
  });

  it('keys the budget on the last forwarded address, so a prefix a caller adds changes nothing', async () => {
    const s = stub(); s.open();
    const app = build(s, { chatPerWindow: 2 });
    const viaProxy = (header: string) => chat(app, { headers: { 'x-forwarded-for': header } });
    expect((await viaProxy('9.9.9.9, 1.1.1.1')).statusCode).toBe(200);
    expect((await viaProxy('9.9.9.9, 1.1.1.1')).statusCode).toBe(200);
    expect((await viaProxy('8.8.8.8, 1.1.1.1')).statusCode).toBe(429);
    await app.close();
  });

  it('frees the chat slot when the client disconnects mid stream', async () => {
    const s = stub();
    const app = build(s, { chatSlots: 1 });
    await app.listen({ port: 0, host: '127.0.0.1' });
    const port = (app.server.address() as AddressInfo).port;
    const req = httpRequest({ port, host: '127.0.0.1', method: 'POST', path: '/api/rag/chat', headers: { 'content-type': 'application/json' } });
    req.on('error', () => undefined);
    req.end(JSON.stringify({ question: 'hi' }));
    await vi.waitFor(() => expect(s.started.count).toBe(1));
    expect((await chat(app, {}, '10.0.0.2')).statusCode).toBe(429);
    req.destroy();
    let n = 0; // a new address each poll, so the polling itself never uses up a budget
    await vi.waitFor(async () => expect((await chat(app, { payload: { question: 'poll' } }, `10.1.0.${n += 1}`)).statusCode).toBe(200), { timeout: 3000 });
    s.open();
    await app.close();
  });
});
