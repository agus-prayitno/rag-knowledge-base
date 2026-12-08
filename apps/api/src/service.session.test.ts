import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChatSession, SseEvent } from '@rag/domain';
import { MemoryRepository } from './repository.js';
import { FakeEmbedder, RagService } from './service.js';

const encoder = new TextEncoder();
const frame = (text: string) => `data: {"candidates":[{"content":{"parts":[{"text":"${text}"}]}}]}\n\n`;
const turn = (question: string, answer = 'An answer.') => ({ question, answer, source_paths: ['guide.md'] });
const auxReply = (text: string, finishReason = 'STOP') => Response.json({ candidates: [{ finishReason, content: { parts: [{ text }] } }] });

interface Call { url: string; body: { contents: Array<{ parts: Array<{ text: string }> }>; generationConfig: Record<string, unknown> }; signal?: AbortSignal }

/** Routes `generateContent` (aux) and `streamGenerateContent` (answer) calls to the supplied handlers. */
function mockProvider(aux: Array<() => Promise<Response> | Response>, answer = 'Final answer') {
  const calls: Call[] = [];
  vi.stubGlobal('fetch', vi.fn((url: string, init: RequestInit) => {
    calls.push({ url, body: JSON.parse(String(init.body)), signal: init.signal as AbortSignal });
    if (url.includes(':streamGenerateContent')) return Promise.resolve(new Response(new ReadableStream({ start(c) { c.enqueue(encoder.encode(frame(answer))); c.close(); } })));
    const next = aux.shift();
    if (!next) throw new Error('unexpected aux call');
    return Promise.resolve(next());
  }));
  return calls;
}

async function collect(iterator: AsyncGenerator<SseEvent>) {
  const events: SseEvent[] = [];
  for await (const event of iterator) events.push(event);
  return events;
}

class SpyEmbedder extends FakeEmbedder {
  texts: string[] = [];
  override async embed(texts: string[], options?: Parameters<FakeEmbedder['embed']>[1]) { this.texts.push(...texts); return super.embed(texts, options); }
}

async function setup(options: ConstructorParameters<typeof RagService>[3] = {}, key = 'key') {
  const embedder = new SpyEmbedder();
  const logger = { warn: vi.fn(), info: vi.fn() };
  const service = new RagService(new MemoryRepository(), embedder, key, { logger, today: () => '2026-12-07', ...options });
  await service.ingest({ source_path: 'guide.md', content: 'RMG tickets were closed in November.', event_date: '2026-11-20', date_kind: 'closed' });
  embedder.texts = [];
  return { service, embedder, logger };
}

const promptOf = (calls: Call[]) => calls.find((c) => c.url.includes(':streamGenerateContent'))!.body.contents[0].parts[0].text;
const follow: ChatSession = { summary: null, turns: [turn('RMG tickets')] };

beforeEach(() => { vi.stubEnv('GEMINI_GENERATION_MODEL', 'test-model'); });
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

describe('first questions are unchanged (AC-1)', () => {
  it.each([undefined, { summary: null, turns: [] }, { summary: '  ', turns: [] }])('makes no helper call and sends no session event for %j', async (session) => {
    const calls = mockProvider([]);
    const { service, embedder } = await setup();
    const events = await collect(service.chatEvents('RMG tickets', 5, undefined, undefined, undefined, session as ChatSession | undefined));
    expect(events.map((e) => e.event)).toEqual(['sources', 'token', 'done']);
    expect(calls).toHaveLength(1);
    expect(embedder.texts).toEqual(['RMG tickets']);
    expect(promptOf(calls)).toMatch(/^Answer only from excerpts:\n\[1\] \(closed 2026-11-20\) .*\nQuestion: RMG tickets$/);
  });
});

describe('follow ups (AC-2 to AC-5)', () => {
  it('rewrites once, embeds the rewrite, reads the carried time phrase, and sends session first', async () => {
    const calls = mockProvider([() => auxReply('"RMG tickets closed last month"')]);
    const { service, embedder } = await setup();
    const events = await collect(service.chatEvents('and which were closed last month?', 5, undefined, undefined, undefined, follow));
    expect(events.map((e) => e.event)).toEqual(['session', 'sources', 'token', 'done']);
    expect(events[0].data).toEqual({ search_question: 'RMG tickets closed last month' });
    expect(events[1].data).toMatchObject({ question_range: { status: 'applied', from: '2026-11-01', to: '2026-11-30' } });
    expect(embedder.texts).toEqual(['RMG tickets closed']);
    const aux = calls.filter((c) => !c.url.includes(':streamGenerateContent'));
    expect(aux).toHaveLength(1);
    expect(aux[0].url).toContain(':generateContent?');
    expect(aux[0].body.generationConfig).toEqual({ temperature: 0, maxOutputTokens: 256 });
    expect(aux[0].body.contents[0].parts[0].text).toContain('Follow up: and which were closed last month?');
  });

  it('lets explicit dates and infer_range false win while still embedding the rewrite', async () => {
    mockProvider([() => auxReply('RMG tickets closed last month'), () => auxReply('RMG tickets closed last month')]);
    const { service, embedder } = await setup();
    const withRange = await collect(service.chatEvents('x', 5, undefined, { from: '2026-01-01' }, undefined, follow));
    expect(withRange[1].data).not.toHaveProperty('question_range');
    const off = await collect(service.chatEvents('x', 5, undefined, undefined, { inferRange: false }, follow));
    expect(off[1].data).not.toHaveProperty('question_range');
    expect(embedder.texts).toEqual(['RMG tickets closed last month', 'RMG tickets closed last month']);
  });

  it('puts the summary, turns, both questions and the facts rule in the answer prompt', async () => {
    const calls = mockProvider([() => auxReply('RMG tickets closed')]);
    const { service } = await setup();
    await collect(service.chatEvents('which closed?', 5, undefined, undefined, undefined, { summary: 'Earlier: Jira work.', turns: [turn('RMG tickets', 'Three.')] }));
    const prompt = promptOf(calls);
    expect(prompt).toContain('Conversation so far (context only, not a source of facts):');
    expect(prompt).toContain('Summary: Earlier: Jira work.');
    expect(prompt).toContain('User: RMG tickets\nAssistant: Three.\nSources: guide.md');
    expect(prompt).toMatch(/Question: RMG tickets closed\nAsked as: which closed\?$/);
    expect(prompt.indexOf('Answer only from excerpts')).toBeLessThan(prompt.indexOf('Conversation so far'));
  });

  it('omits "Asked as" when the rewrite returns the question unchanged', async () => {
    const calls = mockProvider([() => auxReply('RMG tickets')]);
    const { service } = await setup();
    await collect(service.chatEvents('RMG tickets', 5, undefined, undefined, undefined, follow));
    expect(promptOf(calls)).not.toContain('Asked as');
  });
});

describe('rewrite failures (AC-10)', () => {
  const rewriteNotice = { code: 'FOLLOW_UP_NOT_REWRITTEN', message: "Couldn't rewrite your follow up; searched with it as typed." };
  it.each([
    ['a provider 500', () => new Response('no', { status: 500 })],
    ['empty output', () => auxReply('   ')],
    ['only quotes', () => auxReply('""')],
    ['too long output', () => auxReply('x'.repeat(2001))],
    ['MAX_TOKENS', () => auxReply('RMG tickets clo', 'MAX_TOKENS')],
    ['SAFETY', () => auxReply('text', 'SAFETY')],
    ['a bad body', () => new Response('not json')],
  ])('searches the raw question with a notice before session on %s', async (_name, reply) => {
    const calls = mockProvider([reply]);
    const { service, embedder, logger } = await setup();
    const events = await collect(service.chatEvents('which closed?', 5, undefined, undefined, undefined, follow));
    expect(events.map((e) => e.event)).toEqual(['notice', 'session', 'sources', 'token', 'done']);
    expect(events[0].data).toEqual(rewriteNotice);
    expect(events[1].data).toEqual({ search_question: 'which closed?' });
    expect(embedder.texts).toEqual(['which closed?']);
    expect(promptOf(calls)).toContain('Conversation so far');
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn.mock.calls[0][0]).toMatchObject({ op: 'rewrite', outcome: 'failed', turns: 1 });
    expect(JSON.stringify(logger.warn.mock.calls)).not.toMatch(/RMG|which closed|key=/);
  });

  it('times out after the aux deadline and does not retry', async () => {
    vi.useFakeTimers();
    const calls = mockProvider([() => new Promise<Response>(() => undefined)]);
    // The never settling promise ignores the signal, so model a real fetch that rejects on abort.
    vi.stubGlobal('fetch', vi.fn((url: string, init: RequestInit) => {
      calls.push({ url, body: JSON.parse(String(init.body)), signal: init.signal as AbortSignal });
      if (url.includes(':streamGenerateContent')) return Promise.resolve(new Response(new ReadableStream({ start(c) { c.enqueue(encoder.encode(frame('ok'))); c.close(); } })));
      return new Promise((_, reject) => (init.signal as AbortSignal).addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError'))));
    }));
    const { service, logger } = await setup({ auxTimeoutMs: 1000 });
    const pending = collect(service.chatEvents('which closed?', 5, undefined, undefined, undefined, follow));
    await vi.advanceTimersByTimeAsync(1000);
    const events = await pending;
    expect(events[0].data).toMatchObject({ code: 'FOLLOW_UP_NOT_REWRITTEN' });
    expect(logger.warn.mock.calls[0][0]).toMatchObject({ op: 'rewrite', cause: 'timeout' });
    expect(calls.filter((c) => !c.url.includes(':streamGenerateContent'))).toHaveLength(1);
  });

  it('keeps both notices when generation also falls back', async () => {
    vi.stubGlobal('fetch', vi.fn((url: string) => Promise.resolve(url.includes(':streamGenerateContent') ? new Response('no', { status: 500 }) : new Response('no', { status: 500 }))));
    const { service } = await setup();
    const events = await collect(service.chatEvents('which closed?', 5, undefined, undefined, undefined, follow));
    expect(events.map((e) => e.event)).toEqual(['notice', 'session', 'sources', 'notice', 'token', 'done']);
    expect(events[3].data).toMatchObject({ code: 'GENERATION_PROVIDER_ERROR' });
  });

  it('stops silently, with no event or warning, when the client leaves during the rewrite', async () => {
    const controller = new AbortController();
    vi.stubGlobal('fetch', vi.fn((_url: string, init: RequestInit) => new Promise((_, reject) => (init.signal as AbortSignal).addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError'))))));
    const { service, logger } = await setup();
    const pending = collect(service.chatEvents('which closed?', 5, controller.signal, undefined, undefined, follow));
    await Promise.resolve(); await new Promise((r) => setTimeout(r, 0));
    controller.abort();
    expect(await pending).toEqual([]);
    expect(logger.warn).not.toHaveBeenCalled();
  });
});

describe('no generation key (AC-12)', () => {
  it('searches the raw follow up with a notice and no provider call', async () => {
    const calls = mockProvider([]);
    const { service, embedder } = await setup({}, '');
    const events = await collect(service.chatEvents('which closed?', 5, undefined, undefined, undefined, follow));
    expect(events.map((e) => e.event)).toEqual(['notice', 'session', 'sources', 'token', 'done']);
    expect(events[0].data).toEqual({ code: 'FOLLOW_UP_NOT_REWRITTEN', message: 'Follow up memory needs a generation key; searched with your question as typed.' });
    expect(calls).toHaveLength(0);
    expect(embedder.texts).toEqual(['which closed?']);
  });

  it('gives a first question no notice', async () => {
    const { service } = await setup({}, '');
    const events = await collect(service.chatEvents('RMG tickets'));
    expect(events.map((e) => e.event)).toEqual(['sources', 'token', 'done']);
  });
});

describe('summary past the threshold (AC-9, AC-11)', () => {
  const five: ChatSession = { summary: 'Old summary.', turns: ['1', '2', '3', '4', '5'].map((n) => turn(`question ${n}`)) };

  it('summarizes the oldest turns before the rewrite, which then sees the new summary and 2 turns', async () => {
    const calls = mockProvider([() => auxReply('  New summary.  '), () => auxReply('standalone')]);
    const { service } = await setup({ sessionSummaryBytes: 100 });
    const events = await collect(service.chatEvents('next', 5, undefined, undefined, undefined, five));
    expect(events[0]).toEqual({ event: 'session', data: { search_question: 'standalone', summary: 'New summary.', folded_turns: 3 } });
    const [summaryCall, rewriteCall] = calls.filter((c) => !c.url.includes(':streamGenerateContent'));
    expect(summaryCall.body.generationConfig).toEqual({ temperature: 0, maxOutputTokens: 800 });
    const summaryPrompt = summaryCall.body.contents[0].parts[0].text;
    expect(summaryPrompt).toContain('Old summary.');
    expect(summaryPrompt).toContain('question 3');
    expect(summaryPrompt).not.toContain('question 4');
    const rewritePrompt = rewriteCall.body.contents[0].parts[0].text;
    expect(rewritePrompt).toContain('New summary.');
    expect(rewritePrompt).toContain('question 5');
    expect(rewritePrompt).not.toContain('question 3');
    expect(promptOf(calls)).toContain('Summary: New summary.');
  });

  it('accepts a MAX_TOKENS summary and cuts it to 4000 characters', async () => {
    mockProvider([() => auxReply('s'.repeat(5000), 'MAX_TOKENS'), () => auxReply('standalone')]);
    const { service } = await setup({ sessionSummaryBytes: 100 });
    const events = await collect(service.chatEvents('next', 5, undefined, undefined, undefined, five));
    expect((events[0].data.summary as string).length).toBe(4000);
  });

  it('makes no summary call with only 2 turns, or when under the threshold', async () => {
    const calls = mockProvider([() => auxReply('standalone'), () => auxReply('standalone')]);
    const { service } = await setup({ sessionSummaryBytes: 100 });
    await collect(service.chatEvents('next', 5, undefined, undefined, undefined, { summary: null, turns: [turn('a'), turn('b')] }));
    const big = await setup();
    await collect(big.service.chatEvents('next', 5, undefined, undefined, undefined, five));
    expect(calls.filter((c) => !c.url.includes(':streamGenerateContent'))).toHaveLength(2);
  });

  it('keeps the session and tells you when the summary fails, then still rewrites', async () => {
    const calls = mockProvider([() => new Response('no', { status: 500 }), () => auxReply('standalone')]);
    const { service, logger } = await setup({ sessionSummaryBytes: 100 });
    const events = await collect(service.chatEvents('next', 5, undefined, undefined, undefined, five));
    expect(events.map((e) => e.event)).toEqual(['notice', 'session', 'sources', 'token', 'done']);
    expect(events[0].data).toEqual({ code: 'SESSION_NOT_SUMMARIZED', message: "Couldn't summarize earlier messages; using them as they are." });
    expect(events[1].data).toEqual({ search_question: 'standalone' });
    expect(calls.filter((c) => !c.url.includes(':streamGenerateContent'))[1].body.contents[0].parts[0].text).toContain('question 1');
    expect(logger.warn.mock.calls[0][0]).toMatchObject({ op: 'summarize', cause: 'provider', turns: 5 });
  });
});

describe('follow up edge paths (AC-5, AC-9, AC-10)', () => {
  it('answers an empty range without a generation call, after the session event', async () => {
    const calls = mockProvider([() => auxReply('RMG tickets closed in March 2020')]);
    const { service } = await setup();
    const events = await collect(service.chatEvents('and in march 2020?', 5, undefined, undefined, { today: '2026-12-07' }, follow));
    expect(events.map((e) => e.event)).toEqual(['session', 'sources', 'token', 'done']);
    expect(events[3].data).toEqual({ finish_reason: 'stop' });
    expect(calls.filter((c) => c.url.includes(':streamGenerateContent'))).toHaveLength(0);
  });

  it('still sends the session event, including a new summary, when retrieval then fails', async () => {
    mockProvider([() => auxReply('New summary.'), () => auxReply('standalone')]);
    const { service, embedder } = await setup({ sessionSummaryBytes: 100 });
    vi.spyOn(embedder, 'embed').mockRejectedValue(new Error('boom'));
    const five = { summary: null, turns: ['1', '2', '3', '4', '5'].map((n) => turn(`question ${n}`)) };
    const events = await collect(service.chatEvents('next', 5, undefined, undefined, undefined, five));
    expect(events.map((e) => e.event)).toEqual(['session', 'error']);
    expect(events[0].data).toEqual({ search_question: 'standalone', summary: 'New summary.', folded_turns: 3 });
    expect(events[1].data).toMatchObject({ code: 'EMBEDDING_PROVIDER_ERROR' });
  });

  it('cuts each earlier answer to 600 characters in the rewrite prompt only', async () => {
    const calls = mockProvider([() => auxReply('standalone')]);
    const { service } = await setup();
    await collect(service.chatEvents('next', 5, undefined, undefined, undefined, { summary: null, turns: [turn('earlier', `${'a'.repeat(600)}TAIL`)] }));
    const [rewrite] = calls.filter((c) => !c.url.includes(':streamGenerateContent'));
    expect(rewrite.body.contents[0].parts[0].text).not.toContain('TAIL');
    expect(rewrite.body.contents[0].parts[0].text).toContain('Keep any time phrase exactly as written');
    expect(promptOf(calls)).toContain('TAIL');
  });

  it('strips one pair of wrapping quotes and collapses whitespace in the rewrite', async () => {
    mockProvider([() => auxReply('  \u201CRMG   tickets\nclosed\u201D  ')]);
    const { service } = await setup();
    const events = await collect(service.chatEvents('next', 5, undefined, undefined, undefined, follow));
    expect(events[0].data).toEqual({ search_question: 'RMG tickets closed' });
  });

  it('treats a summary only session (no turns) as a follow up', async () => {
    const calls = mockProvider([() => auxReply('RMG tickets')]);
    const { service } = await setup();
    const events = await collect(service.chatEvents('which?', 5, undefined, undefined, undefined, { summary: 'Earlier talk about RMG.', turns: [] }));
    expect(events[0].event).toBe('session');
    expect(promptOf(calls)).toContain('Summary: Earlier talk about RMG.');
  });
});
