import { request as httpRequest } from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, expect, it, vi } from 'vitest';
import { buildApp } from './app.js';
import { DEFAULT_REQUEST_LIMITS } from './rate-limit.js';
import type { RagService } from './service.js';

type ChatMode = 'wait' | 'throw' | 'error-event' | 'flood' | 'instant';
/** A service double whose chat, ingest and search behavior is chosen per test. Every wait ends when the request aborts. */
function stub(mode: ChatMode) {
  const state = { mode, started: 0, batchThrows: false, batchWaits: false, batchStarted: 0, searchThrows: false };
  const untilAbort = (signal?: AbortSignal) => new Promise<void>((resolve) => { if (signal?.aborted) resolve(); signal?.addEventListener('abort', () => resolve(), { once: true }); });
  const service = {
    documents: async () => [],
    async *chatEvents(q: string, _k: number | undefined, signal?: AbortSignal) {
      if (q === 'poll') { yield { event: 'done', data: { finish_reason: 'stop' } }; return; }
      state.started += 1;
      if (state.mode === 'throw') throw new Error('generator broke');
      if (state.mode === 'error-event') { yield { event: 'error', data: { code: 'GENERATION_PROVIDER_ERROR', message: 'stopped' } }; yield { event: 'token', data: { text: 'never sent' } }; return; }
      if (state.mode === 'flood') { for (let i = 0; i < 200 && !signal?.aborted; i += 1) yield { event: 'token', data: { text: 'x'.repeat(256_000) } }; return; }
      yield { event: 'sources', data: { sources: [] } };
      await untilAbort(signal);
    },
    batch: async (_files: unknown, signal?: AbortSignal) => {
      state.batchStarted += 1;
      if (state.batchThrows) throw new Error('batch broke');
      if (state.batchWaits) await untilAbort(signal);
      return { succeeded: [], failed: [], has_failures: false };
    },
    chat: async () => { if (state.searchThrows) throw new Error('search broke'); return { answer: 'x', sources: [] }; },
    ingest: async () => { throw new Error('ingest broke'); },
  };
  const app = buildApp(service as unknown as RagService, undefined, {}, undefined, { ...DEFAULT_REQUEST_LIMITS, chatSlots: 1, ingestSlots: 1, chatPerWindow: 10_000, ingestPerWindow: 10_000, mcpPerWindow: 10_000 });
  return { app, state };
}
type App = ReturnType<typeof stub>['app'];
let ipCounter = 0;
const fresh = () => `10.2.${Math.floor(ipCounter / 250)}.${(ipCounter += 1) % 250}`;
const poll = (app: App) => app.inject({ method: 'POST', url: '/api/rag/chat', payload: { question: 'poll' }, remoteAddress: fresh() });
const file = { source_path: 'a.md', content: 'hello' };
const mcpCall = (app: App, name: string, args: object) => app.inject({ method: 'POST', url: '/mcp', payload: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }, remoteAddress: fresh() });

async function openOverHttp(app: App, path: string, body: object, onResponse?: (res: import('node:http').IncomingMessage) => void) {
  await app.listen({ port: 0, host: '127.0.0.1' });
  const port = (app.server.address() as AddressInfo).port;
  const req = httpRequest({ port, host: '127.0.0.1', method: 'POST', path, headers: { 'content-type': 'application/json' } }, onResponse);
  req.on('error', () => undefined);
  req.end(JSON.stringify(body));
  return req;
}

describe('AC-7: a slot is freed however the call ends', () => {
  it('chat: a thrown generator ends in an error event and frees the slot', async () => {
    const { app } = stub('throw');
    const res = await app.inject({ method: 'POST', url: '/api/rag/chat', payload: { question: 'hi' }, remoteAddress: fresh() });
    expect(res.payload).toContain('event: error');
    expect(res.payload).toContain('INTERNAL_ERROR');
    expect((await poll(app)).statusCode).toBe(200);
    await app.close();
  });

  it('chat: an error event stops the stream, sends nothing after it, and frees the slot', async () => {
    const { app } = stub('error-event');
    const res = await app.inject({ method: 'POST', url: '/api/rag/chat', payload: { question: 'hi' }, remoteAddress: fresh() });
    expect(res.payload).toContain('GENERATION_PROVIDER_ERROR');
    expect(res.payload).not.toContain('never sent');
    expect((await poll(app)).statusCode).toBe(200);
    await app.close();
  });

  it('chat: a client that stops reading while a write waits on drain cannot hold the slot', async () => {
    const { app, state } = stub('flood');
    let slowRes: import('node:http').IncomingMessage | undefined;
    const req = await openOverHttp(app, '/api/rag/chat', { question: 'flood' }, (res) => { slowRes = res; res.pause(); });
    await vi.waitFor(() => expect(state.started).toBe(1));
    await vi.waitFor(() => expect(slowRes).toBeDefined());
    // The reader is paused, so the buffers fill and the server write waits on drain. The slot is held now.
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect((await poll(app)).statusCode).toBe(429);
    req.destroy();
    await vi.waitFor(async () => expect((await poll(app)).statusCode).toBe(200), { timeout: 4000 });
    await app.close();
  });

  it('ingest stream: a thrown batch sends one error event and frees the slot', async () => {
    const { app, state } = stub('instant');
    state.batchThrows = true;
    const res = await app.inject({ method: 'POST', url: '/api/rag/ingest/stream', payload: { files: [file] }, remoteAddress: fresh() });
    expect(res.payload).toContain('event: error');
    state.batchThrows = false;
    const next = await app.inject({ method: 'POST', url: '/api/rag/ingest/stream', payload: { files: [file] }, remoteAddress: fresh() });
    expect(next.statusCode).toBe(200);
    expect(next.payload).toContain('event: done');
    await app.close();
  });

  it('ingest stream: a client disconnect mid ingest frees the slot', async () => {
    const { app, state } = stub('instant');
    state.batchWaits = true;
    const req = await openOverHttp(app, '/api/rag/ingest/stream', { files: [file] });
    await vi.waitFor(() => expect(state.batchStarted).toBe(1));
    expect((await app.inject({ method: 'POST', url: '/api/rag/ingest', payload: { files: [file] }, remoteAddress: fresh() })).statusCode).toBe(429);
    req.destroy();
    state.batchWaits = false;
    await vi.waitFor(async () => expect((await app.inject({ method: 'POST', url: '/api/rag/ingest', payload: { files: [file] }, remoteAddress: fresh() })).statusCode).toBe(200), { timeout: 3000 });
    await app.close();
  });

  it('ingest JSON: a thrown batch answers an error and frees the slot', async () => {
    const { app, state } = stub('instant');
    state.batchThrows = true;
    const failed = await app.inject({ method: 'POST', url: '/api/rag/ingest', payload: { files: [file] }, remoteAddress: fresh() });
    expect(failed.statusCode).toBe(500);
    state.batchThrows = false;
    expect((await app.inject({ method: 'POST', url: '/api/rag/ingest', payload: { files: [file] }, remoteAddress: fresh() })).statusCode).toBe(200);
    await app.close();
  });

  it('MCP: a failing search or ingest tool frees its slot', async () => {
    const { app, state } = stub('instant');
    state.searchThrows = true;
    for (let i = 0; i < 3; i += 1) {
      const search = await mcpCall(app, 'search_knowledge_base', { question: 'x' });
      expect(search.json().result.content[0].text).toBe('search broke'); // never "busy": the slot came back each time
      const ingest = await mcpCall(app, 'ingest_document', file);
      expect(ingest.json().result.content[0].text).toBe('ingest broke');
    }
    await app.close();
  });

  it('MCP: a request that fails its argument check never takes a slot', async () => {
    const { app } = stub('instant');
    for (let i = 0; i < 3; i += 1) expect((await mcpCall(app, 'search_knowledge_base', { question: '' })).json().result.content[0].text).toContain('question');
    expect((await poll(app)).statusCode).toBe(200);
    await app.close();
  });
});
