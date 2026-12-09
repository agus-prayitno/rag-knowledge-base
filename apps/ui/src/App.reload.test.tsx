import { StrictMode } from 'react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { JSDOM } from 'jsdom';
import App from './App.js';
import type { SavedChat } from './chat-store.js';

let dom: JSDOM;
beforeAll(() => {
  // A real origin, so this JSDOM has a working localStorage.
  dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
  Object.assign(globalThis, { window: dom.window, document: dom.window.document, Element: dom.window.Element, HTMLElement: dom.window.HTMLElement });
  Object.defineProperty(globalThis, 'navigator', { value: dom.window.navigator, configurable: true });
  Element.prototype.scrollIntoView = vi.fn();
});

const H = 3_600_000;
const T0 = Date.UTC(2026, 5, 1, 12, 0, 0);
let clock = T0;
beforeEach(() => { clock = T0; window.localStorage.clear(); vi.spyOn(Date, 'now').mockImplementation(() => clock); });
afterEach(async () => { (await import('@testing-library/react')).cleanup(); vi.restoreAllMocks(); document.body.innerHTML = ''; window.localStorage.clear(); });

const sse = (...events: Array<[string, object]>) => events.map(([name, data]) => `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`).join('');
const src = (path: string) => ({ file_id: path, source_path: path, chunk_index: 0, similarity: 0.9, snippet: 's', event_date: null, date_kind: null });
const done = (text: string, extra: Array<[string, object]> = []) => sse(...extra, ['sources', { sources: [src('a.md')] }], ['token', { text }], ['done', { finish_reason: 'stop' }]);
const hang = () => new Response(new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode(sse(['sources', { sources: [] }], ['token', { text: 'partial' }]))); } }));
type Body = { question: string; session?: { summary: string | null; turns: Array<{ question: string; answer: string }> }; infer_range?: boolean; date_from?: string };

function mockApi(streams: Array<string | (() => Response)>, config: object = { jiraBaseUrl: null }) {
  const chats: Body[] = [];
  global.fetch = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url === '/api/rag/chat') {
      chats.push(JSON.parse(String(init?.body)));
      const next = streams[Math.min(chats.length - 1, streams.length - 1)];
      return Promise.resolve(typeof next === 'string' ? new Response(next) : next());
    }
    if (url === '/api/rag/documents') return Promise.resolve(Response.json({ documents: [] }));
    if (url === '/api/rag/config') return Promise.resolve(Response.json(config));
    return Promise.resolve(Response.json({}));
  }) as typeof fetch;
  return { chats };
}

async function setup(strict = false) {
  const testing = await import('@testing-library/react');
  const rendered = testing.render(strict ? <StrictMode><App /></StrictMode> : <App />);
  // Queries stay inside this app, so two open tabs do not see each other's elements.
  const view = Object.assign(testing.within(rendered.container), { unmount: rendered.unmount });
  const input = () => view.getByPlaceholderText('Ask a question about your documents...') as HTMLInputElement;
  const ask = (text: string) => { testing.fireEvent.change(input(), { target: { value: text } }); testing.fireEvent.submit(input().closest('form')!); };
  const from = () => view.getByLabelText('From date') as HTMLInputElement;
  const to = () => view.getByLabelText('To date') as HTMLInputElement;
  /** The page is closed and opened again: unmount, then render a fresh App on the same storage. */
  const reload = async () => { view.unmount(); return setup(strict); };
  return { ...testing, view, ask, input, from, to, reload };
}

const stored = (): SavedChat => JSON.parse(window.localStorage.getItem('rag.chat')!);
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const turn = (n: number) => ({ question: `q${n}`, answer: `a${n}`, source_paths: ['a.md'] });
const pairs = (n: number) => Array.from({ length: n }, (_, i) => [
  { id: `u${i}`, role: 'user', text: `question ${i}`, notices: [] },
  { id: `a${i}`, role: 'assistant', text: `answer ${i}`, notices: [], question: `question ${i}` },
]).flat();
const seed = (over: Partial<SavedChat> = {}) => window.localStorage.setItem('rag.chat', JSON.stringify({
  version: 1, active_at: T0 - H, saved_at: T0 - H, session: { summary: null, turns: [turn(0), turn(1)] }, messages: pairs(2), draft: '', range_from: '', range_to: '', ...over,
}));

describe('a conversation survives a reload (AC-1, AC-2, AC-3)', () => {
  it('shows the same messages, notes and sources, and the next follow up sends the restored session', async () => {
    const { chats } = mockApi([done('first answer'), done('second answer', [['session', { search_question: 'second, rewritten' }]]), done('third answer', [['session', { search_question: 'third' }]])]);
    const page = await setup();
    page.ask('first');
    await page.waitFor(() => expect(page.view.getByText('first answer')).toBeTruthy());
    page.ask('second');
    await page.waitFor(() => expect(page.view.getByText('second answer')).toBeTruthy());
    expect(window.localStorage.getItem('rag.chat')).not.toBeNull();

    const again = await page.reload();
    expect(again.view.getByText('first answer')).toBeTruthy();
    expect(again.view.getByText('second answer')).toBeTruthy();
    expect(again.view.getByText('Searched as: second, rewritten')).toBeTruthy();
    expect(again.view.getByText('Reset conversation')).toBeTruthy();
    expect(again.view.getAllByText(/source chunk #0/)).toHaveLength(2);

    again.ask('third');
    await again.waitFor(() => expect(again.view.getByText('third answer')).toBeTruthy());
    expect(chats[2].session).toEqual({ summary: null, turns: [
      { question: 'first', answer: 'first answer', source_paths: ['a.md'] },
      { question: 'second, rewritten', answer: 'second answer', source_paths: ['a.md'] },
    ] });
  });

  it('"Search all dates" on a restored answer sends its stored search question without a range', async () => {
    const range = { status: 'applied', phrase: 'last month', from: '2026-05-01', to: '2026-05-31', label: 'May 2026', today: '2026-06-01' };
    // The first stream carries the range on its sources event.
    const first = sse(['session', { search_question: 'standalone question' }], ['sources', { sources: [src('a.md')], question_range: range }], ['token', { text: 'dated' }], ['done', {}]);
    const { chats } = mockApi([first, done('again')]);
    const page = await setup();
    page.ask('what happened last month');
    await page.waitFor(() => expect(page.view.getByText('Range from your question: May 2026')).toBeTruthy());
    const again = await page.reload();
    again.fireEvent.click(again.view.getByText('Search all dates'));
    await again.waitFor(() => expect(again.view.getByText('again')).toBeTruthy());
    expect(chats[1]).toMatchObject({ question: 'standalone question', infer_range: false });
  });

  it('saves a summary from the session event and the turns it folded away', async () => {
    mockApi([done('one'), done('two'), done('three'), done('four', [['session', { search_question: 'four', summary: 'The summary', folded_turns: 2 }]])]);
    const page = await setup();
    for (const [i, text] of ['one', 'two', 'three', 'four'].entries()) {
      page.ask(`q ${text}`);
      await page.waitFor(() => expect(page.view.getAllByText(text).length).toBeGreaterThan(0));
      await page.waitFor(() => expect(stored().messages).toHaveLength((i + 1) * 2));
    }
    expect(stored().session.summary).toBe('The summary');
    expect(stored().session.turns.map((t) => t.answer)).toEqual(['three', 'four']);
    expect(page.view.getByText('Earlier messages summarized to keep this conversation small.')).toBeTruthy();
  });

  it('saves a session trimmed by the size limit', async () => {
    seed({ session: { summary: null, turns: Array.from({ length: 6 }, (_, i) => turn(i)) } });
    mockApi([done('ok')], { jiraBaseUrl: null, chatSession: { maxBytes: 65536, maxTurns: 3, idleMinutes: 1440 } });
    const page = await setup();
    await page.waitFor(() => expect((global.fetch as ReturnType<typeof vi.fn>).mock.calls.some(([u]) => u === '/api/rag/config')).toBe(true));
    await wait(20);
    page.ask('next');
    await page.waitFor(() => expect(page.view.getByText('Oldest messages dropped from memory to stay under the size limit.')).toBeTruthy());
    await page.waitFor(() => expect(stored().session.turns).toHaveLength(4));
    expect(stored().session.turns.map((t) => t.question)).toEqual(['q3', 'q4', 'q5', 'next']);
  });

  it('does not save an interrupted answer: a reload mid stream shows the thread as it was before that question', async () => {
    mockApi([done('first answer'), hang]);
    const page = await setup();
    page.ask('first');
    await page.waitFor(() => expect(page.view.getByText('first answer')).toBeTruthy());
    await page.waitFor(() => expect(stored().messages).toHaveLength(2));
    page.ask('second');
    await page.waitFor(() => expect(page.view.getByText('partial')).toBeTruthy());
    expect(stored().messages).toHaveLength(2);
    const again = await page.reload();
    expect(again.view.getByText('first answer')).toBeTruthy();
    expect(again.view.queryByText('partial')).toBeNull();
    expect(again.view.queryByText('second')).toBeNull();
  });

  it('saves an errored answer with its notice, but it never joins the memory', async () => {
    mockApi([sse(['sources', { sources: [] }], ['token', { text: 'half' }], ['error', { code: 'GENERATION_PROVIDER_ERROR', message: 'Stopped' }])]);
    const page = await setup();
    page.ask('boom');
    await page.waitFor(() => expect(page.view.getByText('AI answer unavailable')).toBeTruthy());
    await page.waitFor(() => expect(stored().messages).toHaveLength(2));
    expect(stored().messages[1].notices).toEqual([{ code: 'GENERATION_PROVIDER_ERROR', message: 'The request to the knowledge base failed.', reason: 'Stopped' }]);
    expect(stored().session.turns).toEqual([]);
    const again = await page.reload();
    expect(again.view.getByText('half')).toBeTruthy();
    expect(again.view.getByText('AI answer unavailable')).toBeTruthy();
  });

  it('saves a failed request (network failure) the same way', async () => {
    mockApi([() => new Response('nope', { status: 500 })]);
    const page = await setup();
    page.ask('boom');
    await page.waitFor(() => expect(stored().messages).toHaveLength(2));
    expect(stored().messages[1].notices[0].reason).toBe('Chat request failed (500)');
  });

  it('saves the same JSON keys only, with no server settings in it (AC-12)', async () => {
    mockApi([done('hi')], { jiraBaseUrl: 'https://jira.example.test/browse', chatSession: { maxBytes: 65536, maxTurns: 20, idleMinutes: 1440 } });
    const page = await setup();
    page.ask('hello');
    await page.waitFor(() => expect(stored().messages).toHaveLength(2));
    expect(Object.keys(stored()).sort()).toEqual(['active_at', 'draft', 'messages', 'range_from', 'range_to', 'saved_at', 'session', 'version']);
    expect(window.localStorage.getItem('rag.chat')).not.toMatch(/jira|maxBytes|maxTurns|idleMinutes|embeddingConfigured/i);
  });
});

describe('leaving the page while an answer streams (AC-3, found by /check verify)', () => {
  /** A chat fetch the test settles by hand, like a browser that cancels the request when the page is left. */
  function mockUnloadingApi() {
    let rejectChat: (reason: unknown) => void = () => {};
    let calls = 0;
    global.fetch = vi.fn((input: RequestInfo | URL) => {
      const url = String(input);
      if (url === '/api/rag/chat') {
        calls += 1;
        if (calls === 1) return Promise.resolve(new Response(done('first answer')));
        return new Promise<Response>((_, reject) => { rejectChat = reject; });
      }
      if (url === '/api/rag/documents') return Promise.resolve(Response.json({ documents: [] }));
      return Promise.resolve(Response.json({ jiraBaseUrl: null }));
    }) as typeof fetch;
    return { cancel: () => rejectChat(new TypeError('Failed to fetch')) };
  }

  it('does not save the interrupted question or a failure reply when the browser cancels the request on pagehide (AC-3)', async () => {
    const { cancel } = mockUnloadingApi();
    const page = await setup();
    page.ask('first');
    await page.waitFor(() => expect(stored().messages).toHaveLength(2));
    page.ask('second');
    // The browser fires pagehide, then rejects the pending request while the old page is still alive.
    window.dispatchEvent(new window.Event('pagehide'));
    cancel();
    await wait(50);
    expect(stored().messages).toHaveLength(2);
    expect(stored().messages.some((m) => m.text.includes('second'))).toBe(false);
    expect(stored().session.turns).toHaveLength(1);
    const again = await page.reload();
    expect(again.view.getByText('first answer')).toBeTruthy();
    expect(again.view.queryByText(/could not answer/)).toBeNull();
  });
});

describe('leaving the page while the stream body is being read (AC-3)', () => {
  it('does not save a question whose stream body errors out after pagehide', async () => {
    let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
    const streaming = () => new Response(new ReadableStream<Uint8Array>({ start(c) { controller = c; c.enqueue(new TextEncoder().encode(sse(['sources', { sources: [] }], ['token', { text: 'partial' }]))); } }));
    mockApi([done('first answer'), streaming]);
    const page = await setup();
    page.ask('first');
    await page.waitFor(() => expect(stored().messages).toHaveLength(2));
    page.ask('second');
    await page.waitFor(() => expect(page.view.getByText('partial')).toBeTruthy());
    window.dispatchEvent(new window.Event('pagehide'));
    controller?.error(new TypeError('network error'));
    await wait(50);
    expect(stored().messages).toHaveLength(2);
    expect(stored().session.turns).toHaveLength(1);
  });
});

describe('a page restored after pagehide (back forward cache)', () => {
  it('saves finished answers again once the page is shown', async () => {
    mockApi([done('first answer'), done('second answer')]);
    const page = await setup();
    window.dispatchEvent(new window.Event('pagehide'));
    window.dispatchEvent(new window.Event('pageshow'));
    page.ask('first');
    await page.waitFor(() => expect(stored().messages).toHaveLength(2));
    page.ask('second');
    await page.waitFor(() => expect(stored().messages).toHaveLength(4));
  });
});

describe('stylesheet for the empty chat block (AC-5)', () => {
  it('implements the flex-col class the block uses, so the expiry line stacks under the hint', async () => {
    const { readFileSync } = await import('node:fs');
    const css = readFileSync(new URL('./index.css', import.meta.url), 'utf8');
    expect(css).toMatch(/\.flex-col\s*\{\s*flex-direction:\s*column/);
  });
});

describe('idle expiry (AC-4, AC-5, AC-6, AC-11)', () => {
  it('starts empty on load when past the limit, says so, and clears the saved conversation', async () => {
    mockApi([done('x')]);
    seed({ active_at: T0 - 25 * H, saved_at: T0 - H, draft: 'still here' });
    const page = await setup();
    expect(page.view.queryByText('Reset conversation')).toBeNull();
    const line = page.view.getByRole('note');
    expect(line.textContent).toBe('Your previous conversation expired after 24 hours with no activity.');
    expect(page.input().value).toBe('still here');
    expect(stored()).toMatchObject({ messages: [], session: { summary: null, turns: [] }, draft: 'still here' });
  });

  it('says nothing when the expired copy had no messages, and restores a time in the future', async () => {
    mockApi([done('x')]);
    seed({ active_at: T0 - 25 * H, saved_at: T0 - 25 * H, messages: [], session: { summary: null, turns: [] } });
    const empty = await setup();
    expect(empty.view.queryByRole('note')).toBeNull();
    empty.view.unmount();
    seed({ active_at: T0 + 5 * H, saved_at: T0 + 5 * H });
    const future = await setup();
    expect(future.view.getByText('answer 1')).toBeTruthy();
  });

  it('clears an expired copy once, even under StrictMode, and still shows the line', async () => {
    mockApi([done('x')]);
    seed({ active_at: T0 - 25 * H, saved_at: T0 - H });
    const set = vi.spyOn(window.Storage.prototype, 'setItem');
    const page = await setup(true);
    expect(page.view.getByRole('note').textContent).toMatch(/expired after 24 hours/);
    expect(set).toHaveBeenCalledTimes(1);
    expect(stored().messages).toEqual([]);
  });

  it('removes a damaged copy quietly', async () => {
    mockApi([done('x')]);
    window.localStorage.setItem('rag.chat', '{oops');
    const page = await setup();
    expect(page.view.queryByRole('note')).toBeNull();
    expect(page.view.queryByRole('alert')).toBeNull();
    expect(window.localStorage.getItem('rag.chat')).toBeNull();
  });

  it('typing and changing From / To leave active_at alone', async () => {
    mockApi([done('hi')]);
    const page = await setup();
    page.ask('hello');
    await page.waitFor(() => expect(stored().messages).toHaveLength(2));
    const activeAt = stored().active_at;
    clock += H;
    page.fireEvent.change(page.input(), { target: { value: 'typing' } });
    page.fireEvent.change(page.from(), { target: { value: '2026-01-01' } });
    await wait(650);
    expect(stored()).toMatchObject({ active_at: activeAt, draft: 'typing', range_from: '2026-01-01', saved_at: T0 + H });
  });

  it('a send past the limit starts fresh: no session, old messages gone, a note above the question, From / To kept', async () => {
    const { chats } = mockApi([done('fresh answer')], { jiraBaseUrl: null, chatSession: { maxBytes: 65536, maxTurns: 20, idleMinutes: 1440 } });
    seed();
    const page = await setup();
    await page.waitFor(() => expect((global.fetch as ReturnType<typeof vi.fn>).mock.calls.length).toBeGreaterThan(2));
    await wait(20);
    page.fireEvent.change(page.from(), { target: { value: '2026-01-01' } });
    clock = T0 + 24 * H;
    page.ask('new topic');
    await page.waitFor(() => expect(page.view.getByText('fresh answer')).toBeTruthy());
    expect(chats[0]).not.toHaveProperty('session');
    expect(chats[0].date_from).toBe('2026-01-01');
    expect(page.view.queryByText('answer 0')).toBeNull();
    expect(page.view.getByText('Your previous conversation expired after 24 hours with no activity, so this question starts fresh.')).toBeTruthy();
    expect(page.from().value).toBe('2026-01-01');
    await page.waitFor(() => expect(stored().messages).toHaveLength(2));
    expect(stored().session.turns).toHaveLength(1);
  });

  it('uses the configured limit at send, even when the load default kept the conversation', async () => {
    const { chats } = mockApi([done('a1'), done('a2')], { jiraBaseUrl: null, chatSession: { maxBytes: 65536, maxTurns: 20, idleMinutes: 60 } });
    seed({ active_at: T0 - 10 * 60_000, saved_at: T0 - 10 * 60_000 });
    const page = await setup();
    await wait(30);
    clock = T0 + 30 * 60_000;
    expect(page.view.getByText('answer 1')).toBeTruthy();
    page.ask('within the hour');
    await page.waitFor(() => expect(page.view.getByText('a1')).toBeTruthy());
    expect(chats[0].session?.turns).toHaveLength(2);
    clock = T0 + 2 * H;
    page.ask('two hours later');
    await page.waitFor(() => expect(page.view.getByText('a2')).toBeTruthy());
    expect(chats[1]).not.toHaveProperty('session');
    expect(page.view.getByText('Your previous conversation expired after 1 hour with no activity, so this question starts fresh.')).toBeTruthy();
  });

  it('falls back to the default limit when the server sends no idleMinutes', async () => {
    const { chats } = mockApi([done('a1')], { jiraBaseUrl: null, chatSession: { maxBytes: 65536, maxTurns: 20 } });
    seed();
    const page = await setup();
    await wait(30);
    clock = T0 + 23 * H;
    page.ask('still fine');
    await page.waitFor(() => expect(page.view.getByText('a1')).toBeTruthy());
    expect(chats[0].session?.turns).toHaveLength(2);
  });

  it('a blocked send (invalid range) never clears an expired chat', async () => {
    const { chats } = mockApi([done('x')]);
    seed();
    const page = await setup();
    await wait(30);
    page.fireEvent.change(page.from(), { target: { value: '2026-03-01' } });
    page.fireEvent.change(page.to(), { target: { value: '2026-02-01' } });
    clock = T0 + 30 * H;
    page.ask('blocked');
    await wait(30);
    expect(chats).toHaveLength(0);
    expect(page.view.getByText('answer 1')).toBeTruthy();
  });

  it('"Search all dates" on an expired chat expires it too', async () => {
    const range = { status: 'applied', phrase: 'last month', label: 'May 2026', today: '2026-06-01' };
    const { chats } = mockApi([done('x')]);
    seed({ messages: [
      { id: 'u', role: 'user', text: 'what happened last month', notices: [] },
      { id: 'a', role: 'assistant', text: 'old answer', notices: [], question: 'what happened', questionRange: range },
    ] as never });
    const page = await setup();
    await wait(30);
    clock = T0 + 25 * H;
    page.fireEvent.click(page.view.getByText('Search all dates'));
    await page.waitFor(() => expect(chats).toHaveLength(1));
    expect(chats[0]).not.toHaveProperty('session');
    expect(chats[0]).toMatchObject({ question: 'what happened', infer_range: false });
    await page.waitFor(() => expect(page.view.queryByText('old answer')).toBeNull());
  });
});

describe('idle limit from the server config (AC-11)', () => {
  it.each([['a string', '60'], ['zero', 0], ['negative', -5], ['null', null]])('falls back to the default limit when idleMinutes is %s', async (_name, bad) => {
    const { chats } = mockApi([done('a1')], { jiraBaseUrl: null, chatSession: { maxBytes: 65536, maxTurns: 20, idleMinutes: bad } });
    seed({ active_at: T0 - 10 * 60_000, saved_at: T0 - 10 * 60_000 });
    const page = await setup();
    await wait(30);
    clock = T0 + 23 * H;
    page.ask('still within a day');
    await page.waitFor(() => expect(page.view.getByText('a1')).toBeTruthy());
    expect(chats[0].session?.turns).toHaveLength(2);
  });

  it('shows the expiry line after the hint inside the empty chat block (AC-5)', async () => {
    mockApi([done('x')]);
    seed({ active_at: T0 - 25 * H, saved_at: T0 - H });
    const page = await setup();
    const hint = page.view.getByText(/Ingest some documents, then ask a question/);
    const line = page.view.getByRole('note');
    expect(hint.parentElement).toBe(line.parentElement);
    expect(hint.compareDocumentPosition(line) & 4).toBe(4);
  });

  it('removes the expiry line as soon as a question is sent', async () => {
    mockApi([done('fresh')]);
    seed({ active_at: T0 - 25 * H, saved_at: T0 - H });
    const page = await setup();
    expect(page.view.getByRole('note')).toBeTruthy();
    page.ask('new question');
    await page.waitFor(() => expect(page.view.getByText('fresh')).toBeTruthy());
    expect(page.view.queryByText('Your previous conversation expired after 24 hours with no activity.')).toBeNull();
  });
});

describe('draft and dates (AC-7, AC-8)', () => {
  it('saves 500 ms after the last change, not before, and restores after a reload', async () => {
    mockApi([done('x')]);
    const page = await setup();
    page.fireEvent.change(page.input(), { target: { value: 'half a question' } });
    page.fireEvent.change(page.from(), { target: { value: '2026-01-01' } });
    await wait(200);
    expect(window.localStorage.getItem('rag.chat')).toBeNull();
    await wait(450);
    expect(stored()).toMatchObject({ draft: 'half a question', range_from: '2026-01-01', range_to: '' });
    const again = await page.reload();
    expect(again.input().value).toBe('half a question');
    expect(again.from().value).toBe('2026-01-01');
  });

  it('writes a pending draft at once when the page is hidden', async () => {
    mockApi([done('x')]);
    const page = await setup();
    page.fireEvent.change(page.input(), { target: { value: 'quick' } });
    window.dispatchEvent(new window.Event('pagehide'));
    expect(stored().draft).toBe('quick');
    window.dispatchEvent(new window.Event('pagehide'));
  });

  it('loads empty once the draft is past the idle limit', async () => {
    mockApi([done('x')]);
    seed({ saved_at: T0 - 25 * H, active_at: T0 - 25 * H, draft: 'old', range_from: '2026-01-01' });
    const page = await setup();
    expect(page.input().value).toBe('');
    expect(page.from().value).toBe('');
  });

  it('sending from the box saves an empty draft at once, and an earlier timer never writes the text back', async () => {
    mockApi([done('sent')]);
    const page = await setup();
    page.fireEvent.change(page.input(), { target: { value: 'abc' } });
    page.ask('abc');
    expect(stored().draft).toBe('');
    await page.waitFor(() => expect(page.view.getByText('sent')).toBeTruthy());
    await wait(650);
    expect(stored().draft).toBe('');
    expect(page.input().value).toBe('');
  });

  it('"Search all dates" leaves the box and its saved draft alone, and a stream does not write back an old draft', async () => {
    const range = { status: 'applied', phrase: 'last month', label: 'May 2026', today: '2026-06-01' };
    mockApi([done('again')]);
    seed({ messages: [
      { id: 'u', role: 'user', text: 'q', notices: [] },
      { id: 'a', role: 'assistant', text: 'old', notices: [], question: 'q', questionRange: range },
    ] as never });
    const page = await setup();
    page.fireEvent.change(page.input(), { target: { value: 'my draft' } });
    await wait(650);
    page.fireEvent.click(page.view.getByText('Search all dates'));
    await page.waitFor(() => expect(page.view.getByText('again')).toBeTruthy());
    page.fireEvent.change(page.input(), { target: { value: 'my newer draft' } });
    await wait(650);
    expect(stored().draft).toBe('my newer draft');
    expect(page.input().value).toBe('my newer draft');
  });

  it('Reset removes messages, memory and draft from the saved copy but keeps From / To, with no expiry line after a reload', async () => {
    mockApi([done('one')]);
    const page = await setup();
    page.fireEvent.change(page.from(), { target: { value: '2026-01-01' } });
    page.ask('one');
    await page.waitFor(() => expect(stored().messages).toHaveLength(2));
    page.fireEvent.change(page.input(), { target: { value: 'unsent' } });
    page.fireEvent.click(page.view.getByText('Reset conversation'));
    expect(stored()).toMatchObject({ messages: [], session: { summary: null, turns: [] }, draft: '', range_from: '2026-01-01' });
    await wait(650);
    expect(stored().draft).toBe('');
    const again = await page.reload();
    expect(again.view.queryByText('Reset conversation')).toBeNull();
    expect(again.view.queryByRole('note')).toBeNull();
    expect(again.from().value).toBe('2026-01-01');
    expect(again.input().value).toBe('');
  });

  it('Reset during a stream stops it from saving anything afterwards', async () => {
    mockApi([hang]);
    const page = await setup();
    page.ask('long one');
    await page.waitFor(() => expect(page.view.getByText('partial')).toBeTruthy());
    page.fireEvent.click(page.view.getByText('Reset conversation'));
    await wait(30);
    expect(stored().messages).toEqual([]);
  });
});

describe('storage that fails (AC-10) and tabs (AC-13)', () => {
  it('keeps chatting with no banner when localStorage cannot be read', async () => {
    mockApi([done('still works')]);
    vi.spyOn(window, 'localStorage', 'get').mockImplementation(() => { throw new Error('SecurityError'); });
    const page = await setup();
    page.ask('hello');
    await page.waitFor(() => expect(page.view.getByText('still works')).toBeTruthy());
    expect(page.view.queryByRole('alert')).toBeNull();
  });

  it('keeps chatting with no banner when every write fails', async () => {
    mockApi([done('still works')]);
    vi.spyOn(window.Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('QuotaExceededError'); });
    const page = await setup();
    page.ask('hello');
    await page.waitFor(() => expect(page.view.getByText('still works')).toBeTruthy());
    page.fireEvent.change(page.input(), { target: { value: 'typing' } });
    await wait(600);
    expect(page.view.queryByRole('alert')).toBeNull();
    expect(page.view.getByText('Reset conversation')).toBeTruthy();
  });

  it('each tab loads the saved copy once when it opens; a later write replaces it and an open tab does not follow', async () => {
    mockApi([done('from tab one'), done('from tab two')]);
    const first = await setup();
    const second = await setup();
    first.ask('one');
    await first.waitFor(() => expect(stored().messages).toHaveLength(2));
    expect(second.view.queryByText('from tab one')).toBeNull();
    const third = await setup();
    expect(third.view.getByText('from tab one')).toBeTruthy();
    second.ask('two');
    await second.waitFor(() => expect(stored().messages[1].text).toBe('from tab two'));
    expect(stored().messages).toHaveLength(2);
    expect(first.view.getAllByText('from tab one').length).toBeGreaterThan(0);
  });
});
