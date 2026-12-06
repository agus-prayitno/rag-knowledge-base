import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from './app.js';
import { MemoryRepository } from './repository.js';
import { timezoneFromEnv, todayInZone } from './server.js';
import { FakeEmbedder, RagService } from './service.js';

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

const TODAY = '2026-12-06';

function setup(key = '', today?: () => string) {
  const repo = new MemoryRepository();
  const embedder = new FakeEmbedder();
  const embed = vi.spyOn(embedder, 'embed');
  const search = vi.spyOn(repo, 'search');
  const service = new RagService(repo, embedder, key, { today: today ?? (() => TODAY) });
  const app = buildApp(service);
  const ingest = (file: object) => app.inject({ method: 'POST', url: '/api/rag/ingest', payload: { files: [file] } });
  return { repo, service, app, embed, search, ingest };
}
type Ctx = ReturnType<typeof setup>;

const sse = (body: string) => body.split('\n\n').filter((frame) => frame.startsWith('event:')).map((frame) => ({ event: frame.split('\n')[0].slice(7), data: JSON.parse(frame.split('\n')[1].slice(6)) }));
const chat = (app: Ctx['app'], payload: object) => app.inject({ method: 'POST', url: '/api/rag/chat', payload: { top_k: 20, ...payload } });
const rpc = (app: Ctx['app'], args: object) => app.inject({ method: 'POST', url: '/mcp', payload: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'search_knowledge_base', arguments: args } } }).then((r) => r.json().result);
const paths = (events: ReturnType<typeof sse>) => events.find((e) => e.event === 'sources')!.data.sources.map((s: { source_path: string }) => s.source_path);

async function seed(ctx: Ctx) {
  await ctx.ingest({ source_path: 'nov.md', content: 'RMG tickets closed', event_date: '2026-11-26', date_kind: 'closed' });
  await ctx.ingest({ source_path: 'oct.md', content: 'RMG tickets closed', event_date: '2026-10-05', date_kind: 'closed' });
  await ctx.ingest({ source_path: 'aug.md', content: 'RMG tickets closed', event_date: '2026-08-06', date_kind: 'occurred' });
  await ctx.ingest({ source_path: 'undated.md', content: 'RMG tickets closed' });
}

describe('question time range in chat', () => {
  it('reads "last month", filters, embeds the question without the phrase, and reports it (AC-2, AC-10, AC-12)', async () => {
    const ctx = setup(); await seed(ctx);
    ctx.embed.mockClear(); ctx.search.mockClear();
    const events = sse((await chat(ctx.app, { question: 'tell me all Jira tickets start with RMG on last month' })).body);
    expect(paths(events)).toEqual(['nov.md']);
    expect(ctx.embed.mock.calls[0][0]).toEqual(['tell me all Jira tickets start with RMG']);
    expect(ctx.search.mock.calls[0][2]).toEqual({ from: '2026-11-01', to: '2026-11-30' });
    expect(events[0].data.question_range).toEqual({ status: 'applied', phrase: 'last month', from: '2026-11-01', to: '2026-11-30', label: 'last month (2026-11-01 to 2026-11-30)', today: TODAY });
  });

  it('behaves exactly as before when the question has no time phrase (AC-1)', async () => {
    const ctx = setup(); await seed(ctx);
    ctx.embed.mockClear(); ctx.search.mockClear();
    const events = sse((await chat(ctx.app, { question: 'RMG tickets' })).body);
    expect(paths(events)).toHaveLength(4);
    expect(events[0].data).not.toHaveProperty('question_range');
    expect(ctx.embed.mock.calls[0][0]).toEqual(['RMG tickets']);
    expect(ctx.search.mock.calls[0]).toHaveLength(2); // no range argument at all
  });

  it('lets explicit From / To win and ignores the question (AC-8)', async () => {
    const ctx = setup(); await seed(ctx);
    ctx.embed.mockClear();
    const events = sse((await chat(ctx.app, { question: 'RMG tickets last month', date_from: '2026-08-01' })).body);
    expect(paths(events).sort()).toEqual(['aug.md', 'nov.md', 'oct.md']);
    expect(events[0].data).not.toHaveProperty('question_range');
    expect(ctx.embed.mock.calls[0][0]).toEqual(['RMG tickets last month']);
    // one explicit end is enough
    const onlyTo = sse((await chat(ctx.app, { question: 'RMG tickets last month', date_to: '2026-08-31' })).body);
    expect(paths(onlyTo)).toEqual(['aug.md']);
  });

  it('skips reading when infer_range is false (AC-8)', async () => {
    const ctx = setup(); await seed(ctx);
    const events = sse((await chat(ctx.app, { question: 'RMG tickets last month', infer_range: false })).body);
    expect(paths(events)).toHaveLength(4);
    expect(events[0].data).not.toHaveProperty('question_range');
  });

  it('rejects an infer_range that is not a real boolean, and a bad today, before the stream (AC-8, AC-11)', async () => {
    const { app, embed } = setup();
    for (const payload of [{ infer_range: 'false' }, { infer_range: null }, { infer_range: 0 }, { today: '2026-02-30' }, { today: '20261206' }, { today: 'tomorrow' }]) {
      const response = await chat(app, { question: 'RMG last month', ...payload });
      expect(response.statusCode).toBe(400);
      expect(response.json().error.code).toBe('VALIDATION_ERROR');
    }
    expect(embed).not.toHaveBeenCalled();
  });

  it('uses the request today over the service clock (AC-11)', async () => {
    const ctx = setup(); await seed(ctx);
    const events = sse((await chat(ctx.app, { question: 'RMG tickets last month', today: '2026-11-15' })).body);
    expect(events[0].data.question_range).toMatchObject({ from: '2026-10-01', to: '2026-10-31', today: '2026-11-15' });
    expect(paths(events)).toEqual(['oct.md']);
    // null counts as absent
    const fallback = sse((await chat(ctx.app, { question: 'RMG tickets last month', today: null })).body);
    expect(fallback[0].data.question_range.today).toBe(TODAY);
  });

  it('applies no range for two phrases and says so (AC-9)', async () => {
    const ctx = setup(); await seed(ctx);
    ctx.embed.mockClear();
    const events = sse((await chat(ctx.app, { question: 'RMG tickets in October and last week' })).body);
    expect(paths(events)).toHaveLength(4);
    expect(events[0].data.question_range).toEqual({ status: 'ambiguous', phrases: ['october', 'last week'], today: TODAY });
    expect(ctx.embed.mock.calls[0][0]).toEqual(['RMG tickets in October and last week']);
  });

  it('reports an unusable range as invalid and applies none (AC-9)', async () => {
    const ctx = setup(); await seed(ctx);
    const events = sse((await chat(ctx.app, { question: 'RMG tickets between December 2026 and October 2026' })).body);
    expect(paths(events)).toHaveLength(4);
    expect(events[0].data.question_range).toMatchObject({ status: 'invalid', phrase: 'between december 2026 and october 2026' });
  });

  it('answers a range that matched nothing with its label and never calls generation (AC-13)', async () => {
    const ctx = setup('key'); await seed(ctx);
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const events = sse((await chat(ctx.app, { question: 'RMG tickets last year' })).body);
    expect(events.map((e) => e.event)).toEqual(['sources', 'token', 'done']);
    expect(events[0].data.sources).toEqual([]);
    expect(events[0].data.question_range.label).toBe('last year (2025-01-01 to 2025-12-31)');
    expect(events[1].data.text).toBe('No matching documents found for last year (2025-01-01 to 2025-12-31).');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('keeps the explicit range empty message for explicit fields (AC-13)', async () => {
    const ctx = setup(); await seed(ctx);
    const events = sse((await chat(ctx.app, { question: 'RMG tickets', date_from: '2027-01-01' })).body);
    expect(events[1].data.text).toBe('No matching documents found since 2027-01-01.');
  });

  it('adds the time range line to the generation prompt, keeping the full question (AC-10)', async () => {
    const ctx = setup('key'); await seed(ctx);
    const fetchMock = vi.fn(async () => new Response('data: {"candidates":[{"content":{"parts":[{"text":"ok"}]}}]}\n\n'));
    vi.stubGlobal('fetch', fetchMock);
    await chat(ctx.app, { question: 'RMG tickets last month' });
    const calls = fetchMock.mock.calls as unknown as Array<[string, { body: string }]>;
    const prompt: string = JSON.parse(calls[0][1].body).contents[0].parts[0].text;
    expect(prompt).toContain('\nTime range: last month (2026-11-01 to 2026-11-30).\nQuestion: RMG tickets last month');
    // no phrase, no line
    fetchMock.mockClear();
    await chat(ctx.app, { question: 'RMG tickets' });
    expect((JSON.parse((fetchMock.mock.calls as unknown as Array<[string, { body: string }]>)[0][1].body).contents[0].parts[0].text as string)).not.toContain('Time range');
  });

  it('works without a Gemini key, using the extractive answer (AC-12)', async () => {
    const ctx = setup(''); await seed(ctx);
    const events = sse((await chat(ctx.app, { question: 'RMG tickets last month' })).body);
    expect(events.map((e) => e.event)).toEqual(['sources', 'token', 'done']);
    expect(events[0].data.question_range.status).toBe('applied');
  });

  it('ignores date_kind when filtering (AC-10)', async () => {
    const ctx = setup(); await seed(ctx);
    const events = sse((await chat(ctx.app, { question: 'RMG tickets in August' })).body);
    expect(paths(events)).toEqual(['aug.md']);
  });
});

describe('question time range in chat: N units ago and bare month pairs (AC-16, AC-17)', () => {
  it('reads "2 months ago", filters, cuts the phrase from the embedded text, and labels it (AC-10, AC-12, AC-16)', async () => {
    const ctx = setup(); await seed(ctx);
    ctx.embed.mockClear(); ctx.search.mockClear();
    const events = sse((await chat(ctx.app, { question: 'RMG tickets for deployment 2 months ago' })).body);
    expect(paths(events)).toEqual(['oct.md']);
    expect(ctx.embed.mock.calls[0][0]).toEqual(['RMG tickets for deployment']);
    expect(ctx.search.mock.calls[0][2]).toEqual({ from: '2026-10-01', to: '2026-10-31' });
    expect(events[0].data.question_range).toMatchObject({ status: 'applied', phrase: '2 months ago', label: '2 months ago (2026-10-01 to 2026-10-31)', today: TODAY });
  });

  it('filters a bound word combined with an ago phrase (AC-6, AC-16)', async () => {
    const ctx = setup(); await seed(ctx);
    expect(paths(sse((await chat(ctx.app, { question: 'RMG tickets since 3 months ago' })).body)).sort()).toEqual(['nov.md', 'oct.md']);
    expect(paths(sse((await chat(ctx.app, { question: 'RMG tickets before 3 months ago' })).body))).toEqual(['aug.md']);
  });

  it('applies nothing for a compound form and keeps every document (AC-16)', async () => {
    const ctx = setup(); await seed(ctx);
    const events = sse((await chat(ctx.app, { question: 'RMG tickets 2 years and 3 months ago' })).body);
    expect(paths(events)).toHaveLength(4);
    expect(events[0].data).not.toHaveProperty('question_range');
  });

  it('answers an ago range that matches nothing with its label and no generation call (AC-13, AC-16)', async () => {
    const fetchMock = vi.fn(); vi.stubGlobal('fetch', fetchMock);
    const ctx = setup('key'); await seed(ctx);
    const events = sse((await chat(ctx.app, { question: 'RMG tickets 2 years ago' })).body);
    expect(paths(events)).toEqual([]);
    expect(events.filter((e) => e.event === 'token').map((e) => e.data.text).join('')).toBe('No matching documents found for 2 years ago (2024-01-01 to 2024-12-31).');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('lets a request today move a bare month pair to the previous year (AC-11, AC-17)', async () => {
    const ctx = setup(); await seed(ctx);
    const now = sse((await chat(ctx.app, { question: 'RMG tickets between October and December' })).body);
    expect(now[0].data.question_range).toMatchObject({ from: '2026-10-01', to: '2026-12-31' });
    expect(paths(now).sort()).toEqual(['nov.md', 'oct.md']);
    const earlier = sse((await chat(ctx.app, { question: 'RMG tickets between October and December', today: '2026-11-15' })).body);
    expect(earlier[0].data.question_range).toMatchObject({ status: 'applied', from: '2025-10-01', to: '2025-12-31' });
    expect(paths(earlier)).toEqual([]);
  });

  it('wraps a pair across the new year and never reports it as invalid (AC-17)', async () => {
    const ctx = setup(); await seed(ctx);
    const events = sse((await chat(ctx.app, { question: 'RMG tickets from November to March' })).body);
    expect(events[0].data.question_range).toMatchObject({ status: 'applied', from: '2025-11-01', to: '2026-03-31' });
  });
});

describe('question time range in the service', () => {
  it('returns the public result without any internal field (AC-12)', async () => {
    const ctx = setup(); await seed(ctx);
    const result = await ctx.service.chat('RMG tickets last month', 20);
    expect(Object.keys(result).sort()).toEqual(['answer', 'question_range', 'sources']);
    const plain = await ctx.service.chat('RMG tickets', 20);
    expect(Object.keys(plain).sort()).toEqual(['answer', 'sources']);
  });

  it('rejects a today that is not a real day when it has to read the question (AC-11)', async () => {
    const { service } = setup();
    await expect(service.chat('RMG last month', 5, undefined, undefined, { today: '2026-02-30' })).rejects.toThrow('today');
  });

  it('does not check today when an explicit range or infer_range false means the question is not read', async () => {
    const { service } = setup();
    await expect(service.chat('RMG last month', 5, undefined, { from: '2026-01-01' }, { today: 'not a date' })).resolves.toBeDefined();
    await expect(service.chat('RMG last month', 5, undefined, undefined, { today: 'not a date', inferRange: false })).resolves.toBeDefined();
  });

  it('yields nothing and does not throw when the client has already gone (AC-1)', async () => {
    const { service } = setup();
    const controller = new AbortController();
    controller.abort();
    const events = [];
    for await (const event of service.chatEvents('RMG last month', 5, controller.signal)) events.push(event);
    expect(events).toEqual([]);
  });

  it('sends the notice and extractive text on a generation failure, still with the range and its prompt line (AC-10, AC-12)', async () => {
    const ctx = setup('key'); await seed(ctx);
    vi.stubGlobal('fetch', vi.fn(async () => new Response('no', { status: 500 })));
    const events = sse((await chat(ctx.app, { question: 'RMG tickets last month' })).body);
    expect(events.map((e) => e.event)).toEqual(['sources', 'notice', 'token', 'done']);
    expect(events[0].data.question_range.status).toBe('applied');
    expect(events.at(-1)!.data.finish_reason).toBe('fallback');
  });

  it('leaves the Time range line out of the prompt for ambiguous and invalid phrases (AC-9, AC-10)', async () => {
    const ctx = setup('key'); await seed(ctx);
    const fetchMock = vi.fn(async () => new Response('data: {"candidates":[{"content":{"parts":[{"text":"ok"}]}}]}\n\n'));
    vi.stubGlobal('fetch', fetchMock);
    await chat(ctx.app, { question: 'RMG tickets in October and last week' });
    await chat(ctx.app, { question: 'RMG tickets between December 2026 and October 2026' });
    const calls = fetchMock.mock.calls as unknown as Array<[string, { body: string }]>;
    expect(calls).toHaveLength(2);
    for (const call of calls) expect(JSON.parse(call[1].body).contents[0].parts[0].text as string).not.toContain('Time range');
  });

  it('retrieves the same sources for the phrase and for typing the same dates (AC-10)', async () => {
    const ctx = setup(); await seed(ctx);
    const viaPhrase = paths(sse((await chat(ctx.app, { question: 'RMG tickets last month' })).body));
    const viaFields = paths(sse((await chat(ctx.app, { question: 'RMG tickets', date_from: '2026-11-01', date_to: '2026-11-30' })).body));
    expect(viaPhrase).toEqual(viaFields);
  });

  it('reads at most the question text, so a very long question stays fast (limits)', async () => {
    const ctx = setup(); await seed(ctx);
    const started = performance.now();
    const events = sse((await chat(ctx.app, { question: `${'in may '.repeat(2800)}last month`, top_k: 1 })).body);
    expect(events[0].event).toBe('sources');
    expect(performance.now() - started).toBeLessThan(2000);
  });
});

describe('question time range in MCP search (AC-15)', () => {
  it('reads the question and returns question_range, without the internal range', async () => {
    const ctx = setup(); await seed(ctx);
    const result = await rpc(ctx.app, { question: 'RMG tickets last month', top_k: 20 });
    expect(result.isError).toBe(false);
    const body = JSON.parse(result.content[0].text);
    expect(body.sources.map((s: { source_path: string }) => s.source_path)).toEqual(['nov.md']);
    expect(body.question_range).toMatchObject({ status: 'applied', from: '2026-11-01', to: '2026-11-30' });
    expect(body).not.toHaveProperty('applied');
  });

  it('reads an ago phrase and a bare month pair through the tool (AC-16, AC-17)', async () => {
    const ctx = setup(); await seed(ctx);
    const ago = JSON.parse((await rpc(ctx.app, { question: 'RMG tickets 2 months ago', top_k: 20 })).content[0].text);
    expect(ago.sources.map((s: { source_path: string }) => s.source_path)).toEqual(['oct.md']);
    expect(ago.question_range).toMatchObject({ status: 'applied', phrase: '2 months ago', from: '2026-10-01', to: '2026-10-31' });
    const pair = JSON.parse((await rpc(ctx.app, { question: 'RMG tickets between October and December', today: '2026-11-15', top_k: 20 })).content[0].text);
    expect(pair.question_range).toMatchObject({ status: 'applied', from: '2025-10-01', to: '2025-12-31' });
  });

  it('accepts today, infer_range and explicit dates, and keeps explicit dates ahead', async () => {
    const ctx = setup(); await seed(ctx);
    const withToday = JSON.parse((await rpc(ctx.app, { question: 'RMG tickets last month', today: '2026-11-15', top_k: 20 })).content[0].text);
    expect(withToday.sources.map((s: { source_path: string }) => s.source_path)).toEqual(['oct.md']);
    const off = JSON.parse((await rpc(ctx.app, { question: 'RMG tickets last month', infer_range: false, top_k: 20 })).content[0].text);
    expect(off.sources).toHaveLength(4);
    expect(off).not.toHaveProperty('question_range');
    const explicit = JSON.parse((await rpc(ctx.app, { question: 'RMG tickets last month', date_from: '2026-08-01', infer_range: true, top_k: 20 })).content[0].text);
    expect(explicit.sources).toHaveLength(3);
    expect(explicit).not.toHaveProperty('question_range');
  });

  it('returns tool errors for a bad today or infer_range', async () => {
    const { app, embed } = setup();
    for (const args of [{ today: '2026-02-30' }, { today: 20261206 }, { infer_range: 'false' }, { infer_range: null }]) {
      expect((await rpc(app, { question: 'RMG last month', ...args })).isError).toBe(true);
    }
    expect(embed).not.toHaveBeenCalled();
  });

  it('lists today and infer_range in the tool schema', async () => {
    const { app } = setup();
    const list = (await app.inject({ method: 'POST', url: '/mcp', payload: { jsonrpc: '2.0', id: 1, method: 'tools/list' } })).json().result.tools;
    const properties = list.find((t: { name: string }) => t.name === 'search_knowledge_base').inputSchema.properties;
    expect(properties).toHaveProperty('today');
    expect(properties.infer_range).toEqual({ type: 'boolean' });
  });
});

describe('default service clock', () => {
  it('uses the UTC date when no clock and no today are given (AC-11)', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date('2027-01-15T23:30:00Z'));
      const service = new RagService(new MemoryRepository(), new FakeEmbedder(), '');
      const result = await service.chat('anything last month');
      expect(result.question_range).toMatchObject({ from: '2026-12-01', to: '2026-12-31', today: '2027-01-15' });
    } finally { vi.useRealTimers(); }
  });
});

describe('APP_TIMEZONE', () => {
  it('uses UTC when unset or blank, and accepts an IANA zone (AC-11)', () => {
    expect(timezoneFromEnv({})).toEqual({ timeZone: 'UTC', warnings: [] });
    expect(timezoneFromEnv({ APP_TIMEZONE: '  ' })).toEqual({ timeZone: 'UTC', warnings: [] });
    expect(timezoneFromEnv({ APP_TIMEZONE: 'Asia/Jakarta' })).toEqual({ timeZone: 'Asia/Jakarta', warnings: [] });
  });
  it('warns once and uses UTC for an unknown zone (AC-11)', () => {
    const result = timezoneFromEnv({ APP_TIMEZONE: 'Mars/Base' });
    expect(result.timeZone).toBe('UTC');
    expect(result.warnings).toHaveLength(1);
    expect(result.warnings[0]).toContain('APP_TIMEZONE');
  });
  it('gives different dates near midnight in different zones (AC-11)', () => {
    const instant = new Date('2026-11-30T20:00:00Z');
    expect(todayInZone('UTC', instant)).toBe('2026-11-30');
    expect(todayInZone('Asia/Jakarta', instant)).toBe('2026-12-01');
  });
});
