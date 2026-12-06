import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from './app.js';
import { MemoryRepository, resolveDate } from './repository.js';
import { FakeEmbedder, RagService, dateUpdateFrom } from './service.js';

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

function setup(key = '') {
  const repo = new MemoryRepository();
  const embedder = new FakeEmbedder();
  const embed = vi.spyOn(embedder, 'embed');
  const service = new RagService(repo, embedder, key);
  const app = buildApp(service);
  const ingest = (file: object) => app.inject({ method: 'POST', url: '/api/rag/ingest', payload: { files: [file] } });
  const docs = async () => (await app.inject({ method: 'GET', url: '/api/rag/documents' })).json().documents;
  return { repo, service, app, embed, ingest, docs };
}
const sseEvents = (body: string) => body.split('\n\n').filter((frame) => frame.startsWith('event:')).map((frame) => ({ event: frame.split('\n')[0].slice(7), data: JSON.parse(frame.split('\n')[1].slice(6)) }));
const chat = (app: ReturnType<typeof setup>['app'], payload: object) => app.inject({ method: 'POST', url: '/api/rag/chat', payload: { question: 'streaming', ...payload } });

describe('date update resolution', () => {
  it('keeps, clears and sets the date and kind', () => {
    const stored = { event_date: '2026-03-14', date_kind: 'closed' as const };
    expect(resolveDate(stored, { date: 'keep' })).toEqual(stored);
    expect(resolveDate(stored, { date: 'clear' })).toEqual({ event_date: null, date_kind: null });
    expect(resolveDate(stored, { date: 'set', value: '2026-04-01', kind: 'keep' })).toEqual({ event_date: '2026-04-01', date_kind: 'closed' });
    expect(resolveDate(stored, { date: 'set', value: '2026-04-01', kind: null })).toEqual({ event_date: '2026-04-01', date_kind: null });
    expect(resolveDate(undefined, { date: 'set', value: '2026-04-01', kind: 'keep' })).toEqual({ event_date: '2026-04-01', date_kind: null });
  });
  it('builds updates from requests and rejects a kind without a date', () => {
    expect(dateUpdateFrom({})).toEqual({ date: 'keep' });
    expect(dateUpdateFrom({ event_date: null })).toEqual({ date: 'clear' });
    expect(dateUpdateFrom({ event_date: '2026-03-14' })).toEqual({ date: 'set', value: '2026-03-14', kind: 'keep' });
    expect(() => dateUpdateFrom({ date_kind: 'closed' })).toThrow();
    expect(() => dateUpdateFrom({ date_kind: null })).toThrow();
    expect(() => dateUpdateFrom({ event_date: null, date_kind: 'closed' })).toThrow();
  });
});

describe('ingest dates', () => {
  it('returns null dates when none are given (AC-1, AC-2)', async () => {
    const { ingest, docs } = setup();
    const response = await ingest({ source_path: 'a.md', content: 'streaming text' });
    expect(response.statusCode).toBe(200);
    expect(response.json().succeeded[0]).toMatchObject({ event_date: null, date_kind: null });
    expect((await docs())[0]).toMatchObject({ event_date: null, date_kind: null });
  });

  it('stores and lists a date and kind (AC-2)', async () => {
    const { ingest, docs } = setup();
    const response = await ingest({ source_path: 'a.md', content: 'streaming text', event_date: '2026-03-14', date_kind: 'closed' });
    expect(response.json().succeeded[0]).toMatchObject({ event_date: '2026-03-14', date_kind: 'closed' });
    expect((await docs())[0]).toMatchObject({ event_date: '2026-03-14', date_kind: 'closed' });
  });

  it('fails bad files one by one without embedding them (AC-3)', async () => {
    const { app, embed } = setup();
    const response = await app.inject({ method: 'POST', url: '/api/rag/ingest', payload: { files: [
      { source_path: 'bad-day.md', content: 'x', event_date: '2026-02-30' },
      { source_path: 'bad-kind.md', content: 'x', event_date: '2026-03-01', date_kind: 'resolved' },
      { source_path: 'kind-only.md', content: 'x', date_kind: 'closed' },
      { source_path: 'null-date-kind.md', content: 'x', event_date: null, date_kind: null },
      { source_path: 'good.md', content: 'good', event_date: '2026-03-01' },
    ] } });
    expect(response.statusCode).toBe(207);
    const body = response.json();
    expect(body.failed.map((item: { source_path: string }) => item.source_path)).toEqual(['bad-day.md', 'bad-kind.md', 'kind-only.md', 'null-date-kind.md']);
    expect(body.succeeded).toHaveLength(1);
    expect(embed).toHaveBeenCalledTimes(1);
  });

  it('keeps, clears and changes dates on re ingest (AC-4)', async () => {
    const { ingest, docs } = setup();
    const file = { source_path: 'a.md', content: 'streaming text' };
    await ingest({ ...file, event_date: '2026-03-14', date_kind: 'closed' });
    await ingest(file);
    expect((await docs())[0]).toMatchObject({ event_date: '2026-03-14', date_kind: 'closed' });
    await ingest({ ...file, event_date: '2026-05-01' });
    expect((await docs())[0]).toMatchObject({ event_date: '2026-05-01', date_kind: 'closed' });
    await ingest({ ...file, event_date: '2026-06-01', date_kind: null });
    expect((await docs())[0]).toMatchObject({ event_date: '2026-06-01', date_kind: null });
    await ingest({ ...file, event_date: '2026-06-01', date_kind: 'occurred' });
    await ingest({ ...file, event_date: null });
    expect((await docs())[0]).toMatchObject({ event_date: null, date_kind: null });
  });
});

describe('POST /api/rag/date', () => {
  it('sets, changes and clears a date, and reports errors (AC-5)', async () => {
    const { app, ingest, docs } = setup();
    await ingest({ source_path: 'a.md', content: 'streaming text' });
    const post = (payload: object) => app.inject({ method: 'POST', url: '/api/rag/date', payload });
    const set = await post({ source_path: 'a.md', event_date: '2026-03-14', date_kind: 'occurred' });
    expect(set.json()).toMatchObject({ source_path: 'a.md', event_date: '2026-03-14', date_kind: 'occurred' });
    expect((await post({ source_path: 'a.md', event_date: '2026-04-14' })).json()).toMatchObject({ event_date: '2026-04-14', date_kind: 'occurred' });
    expect((await post({ source_path: 'a.md', event_date: '2026-04-14', date_kind: null })).json()).toMatchObject({ date_kind: null });
    expect((await docs())[0]).toMatchObject({ event_date: '2026-04-14', date_kind: null });
    expect((await post({ source_path: 'a.md', event_date: null })).json()).toMatchObject({ event_date: null, date_kind: null });
    expect((await post({ source_path: 'a.md', event_date: '2026-04-14', date_kind: 'closed' })).json()).toMatchObject({ date_kind: 'closed' });
    expect((await post({ source_path: 'a.md', event_date: null, date_kind: null })).json()).toMatchObject({ event_date: null, date_kind: null });
    expect((await post({ source_path: 'a.md', event_date: null, date_kind: 'closed' })).statusCode).toBe(400);
    expect((await post({ source_path: 'missing.md', event_date: null })).statusCode).toBe(404);
    const bad = await post({ source_path: 'a.md', event_date: '2026-02-30' });
    expect(bad.statusCode).toBe(400);
    expect(bad.json().error.code).toBe('VALIDATION_ERROR');
    expect((await post({ source_path: 'a.md', event_date: '2026-03-01', date_kind: 'nope' })).statusCode).toBe(400);
    expect((await post({ source_path: 'a.md' })).statusCode).toBe(400);
  });
});

describe('chat with a time range', () => {
  async function dated() {
    const ctx = setup();
    await ctx.ingest({ source_path: 'before.md', content: 'streaming before', event_date: '2026-02-28', date_kind: 'closed' });
    await ctx.ingest({ source_path: 'start.md', content: 'streaming start', event_date: '2026-03-01', date_kind: 'closed' });
    await ctx.ingest({ source_path: 'end.md', content: 'streaming end', event_date: '2026-03-31', date_kind: 'occurred' });
    await ctx.ingest({ source_path: 'after.md', content: 'streaming after', event_date: '2026-04-01' });
    await ctx.ingest({ source_path: 'undated.md', content: 'streaming undated' });
    return ctx;
  }
  const paths = (events: ReturnType<typeof sseEvents>) => events[0].data.sources.map((source: { source_path: string }) => source.source_path).sort();

  it('behaves as before without a range, with null dates on sources (AC-1)', async () => {
    const { app, repo } = await dated();
    const search = vi.spyOn(repo, 'search');
    const events = sseEvents((await chat(app, { top_k: 20 })).body);
    expect(events.map((event) => event.event)).toEqual(['sources', 'token', 'done']);
    expect(paths(events)).toHaveLength(5);
    expect(search.mock.calls[0]).toHaveLength(2);
    expect(events[0].data.sources.find((source: { source_path: string }) => source.source_path === 'undated.md')).toMatchObject({ event_date: null, date_kind: null });
    const ignoringNulls = sseEvents((await chat(app, { top_k: 20, date_from: null, date_to: null })).body);
    expect(paths(ignoringNulls)).toHaveLength(5);
  });

  it('keeps only dated documents inside the inclusive range (AC-6)', async () => {
    const { app } = await dated();
    const events = sseEvents((await chat(app, { top_k: 20, date_from: '2026-03-01', date_to: '2026-03-31' })).body);
    expect(paths(events)).toEqual(['end.md', 'start.md']);
    expect(events[0].data.sources.find((s: { source_path: string }) => s.source_path === 'end.md')).toMatchObject({ event_date: '2026-03-31', date_kind: 'occurred' });
    expect(paths(sseEvents((await chat(app, { top_k: 20, date_from: '2026-03-31' })).body))).toEqual(['after.md', 'end.md']);
    expect(paths(sseEvents((await chat(app, { top_k: 20, date_to: '2026-03-01' })).body))).toEqual(['before.md', 'start.md']);
    expect(paths(sseEvents((await chat(app, { top_k: 20, date_from: '2026-03-01', date_to: '2026-03-01' })).body))).toEqual(['start.md']);
  });

  it('rejects bad ranges with a JSON 400 before any stream (AC-7)', async () => {
    const { app } = await dated();
    for (const payload of [{ date_from: '2026-04-01', date_to: '2026-03-01' }, { date_to: '2026-13-01' }, { date_from: '' }]) {
      const response = await chat(app, payload);
      expect(response.statusCode).toBe(400);
      expect(response.headers['content-type']).toContain('application/json');
      expect(response.json().error.code).toBe('VALIDATION_ERROR');
    }
  });

  it('answers an empty range without calling generation (AC-8)', async () => {
    const { app } = await dated();
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const withKey = buildApp(new RagService(new MemoryRepository(), new FakeEmbedder(), 'key'));
    await withKey.inject({ method: 'POST', url: '/api/rag/ingest', payload: { files: [{ source_path: 'a.md', content: 'streaming', event_date: '2026-01-01' }] } });
    for (const [range, message] of [
      [{ date_from: '2026-03-01', date_to: '2026-03-31' }, 'No matching documents found between 2026-03-01 and 2026-03-31.'],
      [{ date_from: '2026-03-01' }, 'No matching documents found since 2026-03-01.'],
      [{ date_to: '2025-12-31' }, 'No matching documents found up to 2025-12-31.'],
    ] as const) {
      const events = sseEvents((await chat(withKey, range)).body);
      expect(events.map((event) => event.event)).toEqual(['sources', 'token', 'done']);
      expect(events[0].data.sources).toEqual([]);
      expect(events[1].data.text).toBe(message);
      expect(events[2].data.finish_reason).toBe('stop');
    }
    expect(fetchMock).not.toHaveBeenCalled();
    void app;
  });

  it('prefixes dated excerpts in the generation prompt and leaves undated ones alone (AC-9)', async () => {
    const ctx = setup('key');
    await ctx.ingest({ source_path: 'closed.md', content: 'streaming closed', event_date: '2026-03-14', date_kind: 'closed' });
    await ctx.ingest({ source_path: 'occurred.md', content: 'streaming occurred', event_date: '2026-03-15', date_kind: 'occurred' });
    await ctx.ingest({ source_path: 'plain.md', content: 'streaming plain', event_date: '2026-03-16' });
    await ctx.ingest({ source_path: 'none.md', content: 'streaming none' });
    const fetchMock = vi.fn(async () => new Response('data: {"candidates":[{"content":{"parts":[{"text":"ok"}]}}]}\n\n'));
    vi.stubGlobal('fetch', fetchMock);
    await chat(ctx.app, { top_k: 10 });
    const calls = fetchMock.mock.calls as unknown as Array<[string, { body: string }]>;
    const prompt: string = JSON.parse(calls[0][1].body).contents[0].parts[0].text;
    expect(prompt).toContain('(closed 2026-03-14) streaming closed');
    expect(prompt).toContain('(occurred 2026-03-15) streaming occurred');
    expect(prompt).toContain('(dated 2026-03-16) streaming plain');
    expect(prompt).toMatch(/\[\d\] streaming none/);
  });
});

describe('MCP date tools', () => {
  const rpc = (app: ReturnType<typeof setup>['app'], name: string, args: object) => app.inject({ method: 'POST', url: '/mcp', payload: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } } }).then((response) => response.json().result);

  it('ingests with dates, sets dates, and filters search (AC-2, AC-5, AC-6)', async () => {
    const { app } = setup();
    const ingested = await rpc(app, 'ingest_document', { source_path: 'a.md', content: 'streaming a', event_date: '2026-03-14', date_kind: 'closed' });
    expect(JSON.parse(ingested.content[0].text)).toMatchObject({ event_date: '2026-03-14', date_kind: 'closed' });
    await rpc(app, 'ingest_document', { source_path: 'b.md', content: 'streaming b' });
    const found = await rpc(app, 'search_knowledge_base', { question: 'streaming', date_from: '2026-03-01', date_to: '2026-03-31' });
    expect(JSON.parse(found.content[0].text).sources.map((s: { source_path: string }) => s.source_path)).toEqual(['a.md']);
    const set = await rpc(app, 'set_document_date', { source_path: 'b.md', event_date: '2026-03-20' });
    expect(set.isError).toBe(false);
    expect(JSON.parse(set.content[0].text)).toMatchObject({ event_date: '2026-03-20', date_kind: null });
    const cleared = await rpc(app, 'set_document_date', { source_path: 'b.md', event_date: null });
    expect(JSON.parse(cleared.content[0].text)).toMatchObject({ event_date: null });
    const empty = await rpc(app, 'search_knowledge_base', { question: 'streaming', date_from: '2027-01-01' });
    expect(JSON.parse(empty.content[0].text).answer).toBe('No matching documents found since 2027-01-01.');
  });

  it('returns tool errors for invalid input (AC-3, AC-5, AC-7)', async () => {
    const { app, embed } = setup();
    expect((await rpc(app, 'ingest_document', { source_path: 'a.md', content: 'x', event_date: '2026-02-30' })).isError).toBe(true);
    expect((await rpc(app, 'ingest_document', { source_path: 'a.md', content: 'x', date_kind: 'closed' })).isError).toBe(true);
    expect((await rpc(app, 'ingest_document', { source_path: 'a.md', content: 'x', event_date: 5 })).isError).toBe(true);
    expect(embed).not.toHaveBeenCalled();
    expect((await rpc(app, 'set_document_date', { source_path: 'missing.md', event_date: null })).isError).toBe(true);
    expect((await rpc(app, 'set_document_date', { source_path: 'a.md' })).isError).toBe(true);
    expect((await rpc(app, 'set_document_date', { source_path: 'a.md', event_date: '2026-03-01', date_kind: 7 })).isError).toBe(true);
    expect((await rpc(app, 'search_knowledge_base', { question: 'q', date_from: '2026-04-01', date_to: '2026-03-01' })).isError).toBe(true);
    expect((await rpc(app, 'search_knowledge_base', { question: 'q', date_from: '' })).isError).toBe(true);
  });

  it('lists the new tool and fields (AC-12)', async () => {
    const { app } = setup();
    const list = (await app.inject({ method: 'POST', url: '/mcp', payload: { jsonrpc: '2.0', id: 1, method: 'tools/list' } })).json().result.tools;
    const byName = Object.fromEntries(list.map((tool: { name: string }) => [tool.name, tool]));
    expect(Object.keys(byName)).toEqual(['search_knowledge_base', 'ingest_document', 'set_document_tag', 'set_document_date', 'delete_document']);
    expect(Object.keys(byName.search_knowledge_base.inputSchema.properties)).toEqual(expect.arrayContaining(['date_from', 'date_to']));
    expect(Object.keys(byName.ingest_document.inputSchema.properties)).toEqual(expect.arrayContaining(['event_date', 'date_kind']));
  });
});

describe('service range and date handling', () => {
  it('passes a given range to the repository as a third argument and none otherwise (AC-1, AC-6)', async () => {
    const { repo, service } = setup();
    const search = vi.spyOn(repo, 'search');
    await service.chat('streaming', 5);
    await service.chat('streaming', 5, undefined, { from: '2026-03-01' });
    expect(search.mock.calls[0]).toHaveLength(2);
    expect(search.mock.calls[1][2]).toEqual({ from: '2026-03-01' });
  });

  it('answers a range with no hits using the range message from chat() as well (AC-8)', async () => {
    const { service } = setup();
    const result = await service.chat('streaming', 5, undefined, { from: '2026-03-01', to: '2026-03-31' });
    expect(result).toEqual({ answer: 'No matching documents found between 2026-03-01 and 2026-03-31.', sources: [] });
    expect((await service.chat('streaming', 5)).answer).toBe('No matching documents found in the knowledge base.');
  });

  it('rejects a missing event_date on setDate and a kind with no date', async () => {
    const { service, ingest } = setup();
    await ingest({ source_path: 'a.md', content: 'streaming' });
    await expect(service.setDate('a.md', undefined)).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    await expect(service.setDate('a.md', null, 'closed')).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    await expect(service.setDate('a.md', '2026-03-01', 'resolved')).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
  });

  it('does not touch the repository when a date is invalid (AC-3)', async () => {
    const { repo, service } = setup();
    const replace = vi.spyOn(repo, 'replace');
    await expect(service.ingest({ source_path: 'a.md', content: 'streaming', event_date: '2026-02-30' })).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    await expect(service.ingest({ source_path: 'a.md', content: 'streaming', date_kind: 'closed' })).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    expect(replace).not.toHaveBeenCalled();
  });

  it('stores a re-ingested document that the repository double returns nothing for as undated', async () => {
    const service = new RagService({ ...new MemoryRepository(), replace: async () => undefined, ready: async () => undefined } as never, new FakeEmbedder());
    expect(await service.ingest({ source_path: 'a.md', content: 'streaming' })).toMatchObject({ event_date: null, date_kind: null });
  });
});

describe('route schema limits for dates', () => {
  it('rejects over long date text before the service runs', async () => {
    const { app } = setup();
    const tooLong = '2026-03-14T00:00:00.000Z-and-more-text';
    const post = (url: string, payload: object) => app.inject({ method: 'POST', url, payload });
    expect((await post('/api/rag/ingest', { files: [{ source_path: 'a.md', content: 'x', event_date: tooLong }] })).statusCode).toBe(400);
    expect((await post('/api/rag/date', { source_path: 'a.md', event_date: tooLong })).statusCode).toBe(400);
    expect((await post('/api/rag/chat', { question: 'q', date_from: '2026-03-14T00' })).statusCode).toBe(400);
  });
});
