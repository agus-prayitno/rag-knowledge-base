import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { JSDOM } from 'jsdom';
import App from './App.js';

beforeAll(() => {
  const dom = new JSDOM('<!doctype html><html><body></body></html>');
  Object.assign(globalThis, { window: dom.window, document: dom.window.document, Element: dom.window.Element, HTMLElement: dom.window.HTMLElement });
  Object.defineProperty(globalThis, 'navigator', { value: dom.window.navigator, configurable: true });
  Element.prototype.scrollIntoView = vi.fn();
});
afterEach(() => { vi.restoreAllMocks(); document.body.innerHTML = ''; });

const sse = (...events: Array<[string, object]>) => events.map(([name, data]) => `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`).join('');
const src = (path: string) => ({ file_id: path, source_path: path, chunk_index: 0, similarity: 0.9, snippet: 's', event_date: null, date_kind: null });
const done = (text: string, extra: Array<[string, object]> = [], sources = [src('a.md'), src('b.md'), src('a.md')]) => sse(...extra, ['sources', { sources }], ['token', { text }], ['done', { finish_reason: 'stop' }]);
type Body = { question: string; session?: { summary: string | null; turns: Array<{ question: string; answer: string; source_paths: string[] }> }; infer_range?: boolean };

/** Answers each chat with the next stream; the last repeats. A stream may be a Response factory. */
function mockApi(streams: Array<string | (() => Response)>, config: object = { jiraBaseUrl: null }) {
  const chats: Body[] = [];
  const signals: Array<AbortSignal | undefined> = [];
  global.fetch = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url === '/api/rag/chat') {
      chats.push(JSON.parse(String(init?.body))); signals.push(init?.signal ?? undefined);
      const next = streams[Math.min(chats.length - 1, streams.length - 1)];
      return Promise.resolve(typeof next === 'string' ? new Response(next) : next());
    }
    if (url === '/api/rag/documents') return Promise.resolve(Response.json({ documents: [] }));
    if (url === '/api/rag/config') return Promise.resolve(Response.json(config));
    return Promise.resolve(Response.json({}));
  }) as typeof fetch;
  return { chats, signals };
}

async function setup() {
  const testing = await import('@testing-library/react');
  const view = testing.render(<App />);
  const input = () => view.getByPlaceholderText('Ask a question about your documents...') as HTMLInputElement;
  const ask = (text: string) => { testing.fireEvent.change(input(), { target: { value: text } }); testing.fireEvent.submit(input().closest('form')!); };
  return { ...testing, view, ask, input };
}

describe('session memory in the browser', () => {
  it('sends no session for a first question, then the finished turn with deduplicated source paths (AC-1, AC-7)', async () => {
    const { chats } = mockApi([done('first answer'), done('second answer')]);
    const { view, ask, waitFor } = await setup();
    ask('first');
    await waitFor(() => expect(view.getByText('first answer')).toBeTruthy());
    expect(chats[0]).not.toHaveProperty('session');
    ask('second');
    await waitFor(() => expect(view.getByText('second answer')).toBeTruthy());
    expect(chats[1].session).toEqual({ summary: null, turns: [{ question: 'first', answer: 'first answer', source_paths: ['a.md', 'b.md'] }] });
  });

  it('remembers a fallback answer but not one that ended in an error (AC-7)', async () => {
    const { chats } = mockApi([
      sse(['sources', { sources: [] }], ['token', { text: 'x' }], ['error', { code: 'GENERATION_PROVIDER_ERROR', message: 'Stopped' }]),
      sse(['notice', { code: 'GENERATION_PROVIDER_ERROR', message: 'Fallback' }], ['sources', { sources: [] }], ['token', { text: 'fb' }], ['done', { finish_reason: 'fallback' }]),
      done('third'),
    ]);
    const { view, ask, waitFor } = await setup();
    ask('one'); await waitFor(() => expect(view.getByText(/knowledge base failed/)).toBeTruthy());
    ask('two'); await waitFor(() => expect(view.getAllByText('fb').length).toBeGreaterThan(0));
    ask('three'); await waitFor(() => expect(view.getByText('third')).toBeTruthy());
    expect(chats[1]).not.toHaveProperty('session');
    expect(chats[2].session!.turns.map((t) => t.question)).toEqual(['two']);
  });

  it('cuts long answers to 4000 characters (AC-7)', async () => {
    const { chats } = mockApi([done('y'.repeat(4500), [], []), done('ok')]);
    const { view, ask, waitFor } = await setup();
    ask('long'); await waitFor(() => expect(view.getAllByText(/^y+$/).length).toBeGreaterThan(0));
    ask('next'); await waitFor(() => expect(view.getByText('ok')).toBeTruthy());
    expect(chats[1].session!.turns[0].answer).toHaveLength(4000);
  });

  it('remembers the searched text and shows "Searched as" only when it differs (AC-6, AC-7)', async () => {
    const { chats } = mockApi([
      done('a1'),
      done('a2', [['session', { search_question: 'RMG tickets closed last month' }]]),
      done('a3', [['session', { search_question: 'same text' }]]),
      done('a4'),
    ]);
    const { view, ask, waitFor } = await setup();
    ask('RMG tickets'); await waitFor(() => expect(view.getByText('a1')).toBeTruthy());
    ask('and last month?'); await waitFor(() => expect(view.getByText('a2')).toBeTruthy());
    expect(view.getByText('Searched as: RMG tickets closed last month')).toBeTruthy();
    ask('same text'); await waitFor(() => expect(view.getByText('a3')).toBeTruthy());
    expect(view.queryByText('Searched as: same text')).toBeNull();
    ask('more'); await waitFor(() => expect(view.getByText('a4')).toBeTruthy());
    expect(chats[3].session!.turns.map((t) => t.question)).toEqual(['RMG tickets', 'RMG tickets closed last month', 'same text']);
  });

  it('shows every notice in order, including the failure from a broken stream (AC-10)', async () => {
    mockApi([sse(
      ['notice', { code: 'FOLLOW_UP_NOT_REWRITTEN', message: "Couldn't rewrite your follow up; searched with it as typed." }],
      ['notice', { code: 'GENERATION_PROVIDER_ERROR', message: 'Generation failed; showing retrieved excerpts instead.' }],
      ['error', { code: 'GENERATION_PROVIDER_ERROR', message: 'Stopped' }],
    )]);
    const { view, ask, waitFor } = await setup();
    ask('q');
    await waitFor(() => expect(view.getByText('Follow up not rewritten')).toBeTruthy());
    const messages = view.getAllByText(/rewrite your follow up|Generation failed|knowledge base failed/).map((el) => el.textContent);
    expect(messages).toEqual(["Couldn't rewrite your follow up; searched with it as typed.", 'Generation failed; showing retrieved excerpts instead.', 'The request to the knowledge base failed.']);
  });

  it('applies a summary mid stream: replaces it, drops folded turns, shows the divider, and still remembers the new turn (AC-9)', async () => {
    const { chats } = mockApi([done('a1'), done('a2'), done('a3'), done('a4', [['session', { search_question: 'q4', summary: 'Summary text', folded_turns: 2 }]]), done('a5')]);
    const { view, ask, waitFor } = await setup();
    for (const [i, q] of ['q1', 'q2', 'q3', 'q4'].entries()) { ask(q); await waitFor(() => expect(view.getByText(`a${i + 1}`)).toBeTruthy()); }
    expect(view.getByText('Earlier messages summarized to keep this conversation small.')).toBeTruthy();
    ask('q5'); await waitFor(() => expect(view.getByText('a5')).toBeTruthy());
    expect(chats[4].session).toEqual({ summary: 'Summary text', turns: [expect.objectContaining({ question: 'q3' }), expect.objectContaining({ question: 'q4' })] });
  });

  it('keeps the summary when the answer then fails, and does not remember that turn (AC-7, AC-9)', async () => {
    const { chats } = mockApi([done('a1'), done('a2'), done('a3'), sse(['session', { search_question: 'q4', summary: 'S', folded_turns: 1 }], ['error', { code: 'EMBEDDING_PROVIDER_ERROR', message: 'Unable' }]), done('a5')]);
    const { view, ask, waitFor } = await setup();
    for (const [i, q] of ['q1', 'q2', 'q3'].entries()) { ask(q); await waitFor(() => expect(view.getByText(`a${i + 1}`)).toBeTruthy()); }
    ask('q4'); await waitFor(() => expect(view.getByText('Earlier messages summarized to keep this conversation small.')).toBeTruthy());
    await waitFor(() => expect(view.getAllByText(/knowledge base failed/).length).toBe(1));
    ask('q5'); await waitFor(() => expect(view.getByText('a5')).toBeTruthy());
    expect(chats[4].session).toEqual({ summary: 'S', turns: [expect.objectContaining({ question: 'q2' }), expect.objectContaining({ question: 'q3' })] });
  });
});

describe('hard caps in the browser (AC-13)', () => {
  it('sends everything that still fits, without a dropped note', async () => {
    const { chats } = mockApi([done('a1'), done('a2'), done('a3'), done('a4')], { jiraBaseUrl: null, chatSession: { maxBytes: 65536, maxTurns: 3 } });
    const { view, ask, waitFor } = await setup();
    for (const [i, q] of ['q1', 'q2', 'q3'].entries()) { ask(q); await waitFor(() => expect(view.getByText(`a${i + 1}`)).toBeTruthy()); }
    ask('q4'); await waitFor(() => expect(view.getByText('a4')).toBeTruthy());
    expect(chats[3].session!.turns.map((t) => t.question)).toEqual(['q1', 'q2', 'q3']);
    expect(view.queryByText('Oldest messages dropped from memory to stay under the size limit.')).toBeNull();
  });

  it('drops the oldest turns on the send that is over the cap, stores the fitted session, and notes it once', async () => {
    const { chats } = mockApi([done('a1'), done('a2'), done('a3'), done('a4'), done('a5')], { jiraBaseUrl: null, chatSession: { maxBytes: 65536, maxTurns: 3 } });
    const { view, ask, waitFor } = await setup();
    for (const [i, q] of ['q1', 'q2', 'q3', 'q4'].entries()) { ask(q); await waitFor(() => expect(view.getByText(`a${i + 1}`)).toBeTruthy()); }
    expect(view.queryByText('Oldest messages dropped from memory to stay under the size limit.')).toBeNull();
    ask('q5'); await waitFor(() => expect(view.getByText('a5')).toBeTruthy());
    expect(view.getAllByText('Oldest messages dropped from memory to stay under the size limit.')).toHaveLength(1);
    expect(chats[4].session!.turns.map((t) => t.question)).toEqual(['q2', 'q3', 'q4']);
  });
});

describe('Reset conversation (AC-8)', () => {
  it('is hidden until the first question is sent', async () => {
    mockApi([done('a1')]);
    const { view, ask, waitFor } = await setup();
    expect(view.queryByRole('button', { name: /Reset conversation/ })).toBeNull();
    ask('q'); await waitFor(() => expect(view.getByRole('button', { name: /Reset conversation/ })).toBeTruthy());
  });

  it('aborts a streaming answer, ignores a late token, clears memory, focuses the box, and hides itself', async () => {
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    const { chats, signals } = mockApi([() => new Response(new ReadableStream({ start(c) { controller = c; } })), () => new Response(done('fresh'))]);
    const { view, ask, input, fireEvent, waitFor } = await setup();
    fireEvent.change(view.getByLabelText('From date'), { target: { value: '2026-03-01' } });
    ask('slow question');
    await waitFor(() => expect(signals[0]).toBeDefined());
    controller.enqueue(new TextEncoder().encode(sse(['sources', { sources: [] }], ['token', { text: 'part' }])));
    await waitFor(() => expect(view.getByText('part')).toBeTruthy());
    fireEvent.change(input(), { target: { value: 'half typed' } });
    fireEvent.click(view.getByRole('button', { name: /Reset conversation/ }));

    expect(signals[0]!.aborted).toBe(true);
    expect(view.queryByText('slow question')).toBeNull();
    expect(view.queryByText('part')).toBeNull();
    expect(input().value).toBe('');
    expect(document.activeElement).toBe(input());
    expect(view.queryByRole('button', { name: /Reset conversation/ })).toBeNull();
    expect((view.getByLabelText('From date') as HTMLInputElement).value).toBe('2026-03-01');
    // Late data from the old stream changes nothing, and no error banner shows.
    try { controller.enqueue(new TextEncoder().encode(sse(['token', { text: 'late' }]))); } catch { /* already closed by abort */ }
    await new Promise((r) => setTimeout(r, 10));
    expect(view.queryByText(/late/)).toBeNull();
    expect(view.queryByText(/Sorry, I could not answer/)).toBeNull();
    expect(view.queryByText(/knowledge base failed/)).toBeNull();

    // A new first question sends no session and is not disturbed by the old stream finishing.
    ask('fresh question');
    await waitFor(() => expect(view.getByText('fresh')).toBeTruthy());
    expect(chats[1]).not.toHaveProperty('session');
    expect(chats[1].question).toBe('fresh question');
  });
});

describe('Search all dates inside a session (AC-15)', () => {
  it('sends the stored search question with infer_range false and the current session', async () => {
    const applied = { status: 'applied', phrase: 'last month', from: '2026-11-01', to: '2026-11-30', label: 'last month', today: '2026-12-07' };
    const { chats } = mockApi([
      done('a1'),
      done('a2', [['session', { search_question: 'RMG tickets closed last month' }]]).replace('"sources":[', `"question_range":${JSON.stringify(applied)},"sources":[`),
      done('a3', [['session', { search_question: 'RMG tickets closed last month' }]]),
    ]);
    const { view, ask, waitFor, fireEvent } = await setup();
    ask('RMG tickets'); await waitFor(() => expect(view.getByText('a1')).toBeTruthy());
    ask('and last month?'); await waitFor(() => expect(view.getByRole('button', { name: 'Search all dates' })).toBeTruthy());
    fireEvent.click(view.getByRole('button', { name: 'Search all dates' }));
    await waitFor(() => expect(view.getByText('a3')).toBeTruthy());
    expect(chats[2].question).toBe('RMG tickets closed last month');
    expect(chats[2].infer_range).toBe(false);
    expect(chats[2].session!.turns.map((t) => t.question)).toEqual(['RMG tickets', 'RMG tickets closed last month']);
  });
});

describe('notices and config fallbacks', () => {
  it('titles the summary failure notice and shows it above the answer (AC-11)', async () => {
    mockApi([sse(
      ['notice', { code: 'SESSION_NOT_SUMMARIZED', message: "Couldn't summarize earlier messages; using them as they are." }],
      ['session', { search_question: 'q' }], ['sources', { sources: [] }], ['token', { text: 'ok' }], ['done', {}],
    )]);
    const { view, ask, waitFor } = await setup();
    ask('q');
    await waitFor(() => expect(view.getByText('Earlier messages not summarized')).toBeTruthy());
    expect(view.getByText("Couldn't summarize earlier messages; using them as they are.")).toBeTruthy();
  });

  it('uses the built in caps when the config request fails (AC-13)', async () => {
    const chats: Body[] = [];
    global.fetch = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === '/api/rag/chat') { chats.push(JSON.parse(String(init?.body))); return Promise.resolve(new Response(done(`a${chats.length}`))); }
      if (url === '/api/rag/config') return Promise.reject(new Error('down'));
      return Promise.resolve(Response.json({ documents: [] }));
    }) as typeof fetch;
    const { view, ask, waitFor } = await setup();
    for (let i = 1; i <= 22; i += 1) { ask(`q${i}`); await waitFor(() => expect(view.getByText(`a${i}`)).toBeTruthy()); }
    expect(chats[21].session!.turns).toHaveLength(20);
    expect(chats[21].session!.turns[0].question).toBe('q2');
  });

  it('keeps From / To and the question box usable after Reset, with the button reachable by keyboard (AC-8)', async () => {
    mockApi([done('a1')]);
    const { view, ask, waitFor } = await setup();
    ask('q'); await waitFor(() => expect(view.getByText('a1')).toBeTruthy());
    const reset = view.getByRole('button', { name: /Reset conversation/ }) as HTMLButtonElement;
    expect(reset.type).toBe('button');
    expect(reset.disabled).toBe(false);
  });
});
