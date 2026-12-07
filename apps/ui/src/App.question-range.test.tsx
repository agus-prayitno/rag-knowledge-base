import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { JSDOM } from 'jsdom';
import App from './App.js';

beforeAll(() => {
  const dom = new JSDOM('<!doctype html><html><body></body></html>');
  Object.assign(globalThis, { window: dom.window, document: dom.window.document, Element: dom.window.Element, HTMLElement: dom.window.HTMLElement });
  Object.defineProperty(globalThis, 'navigator', { value: dom.window.navigator, configurable: true });
  Element.prototype.scrollIntoView = vi.fn();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  document.body.innerHTML = '';
});

const sse = (...events: Array<[string, object]>) => events.map(([name, data]) => `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`).join('');
const applied = { status: 'applied', phrase: 'last month', from: '2026-11-01', to: '2026-11-30', label: 'last month (2026-11-01 to 2026-11-30)', today: '2026-12-06' };
const source = { file_id: 'f1', chunk_index: 5, similarity: 0.68, snippet: 's', event_date: '2026-11-26', date_kind: 'occurred' };

/** Answers each chat call with the next stream in `streams`; the last one repeats. */
function mockApi(streams: string[]) {
  const chats: Array<Record<string, unknown>> = [];
  global.fetch = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url === '/api/rag/chat') {
      chats.push(JSON.parse(String(init?.body)));
      return Promise.resolve(new Response(streams[Math.min(chats.length - 1, streams.length - 1)]));
    }
    if (url === '/api/rag/documents') return Promise.resolve(Response.json({ documents: [] }));
    if (url === '/api/rag/config') return Promise.resolve(Response.json({ jiraBaseUrl: null }));
    return Promise.resolve(Response.json({}));
  }) as typeof fetch;
  return chats;
}

async function setup() {
  const testing = await import('@testing-library/react');
  const view = testing.render(<App />);
  const ask = async (text: string) => {
    const input = view.getByPlaceholderText('Ask a question about your documents...');
    testing.fireEvent.change(input, { target: { value: text } });
    testing.fireEvent.submit(input.closest('form')!);
  };
  return { ...testing, view, ask };
}

describe('range read from the question', () => {
  it('sends the browser local date, not a UTC one, with every question (AC-14)', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(2026, 11, 6, 23, 30)); // local time, late evening
    const chats = mockApi([sse(['sources', { sources: [] }], ['token', { text: 'x' }], ['done', {}])]);
    const { view, ask, waitFor } = await setup();
    await ask('RMG last month');
    await waitFor(() => expect(view.getAllByText('x').length).toBeGreaterThan(0));
    expect(chats[0]).toEqual({ question: 'RMG last month', today: '2026-12-06' });
  });

  it('shows the applied range above the sources, even with no sources, and keeps it on the message (AC-14)', async () => {
    mockApi([
      sse(['sources', { sources: [source], question_range: applied }], ['token', { text: 'first answer' }], ['done', {}]),
      sse(['sources', { sources: [] }], ['token', { text: 'second answer' }], ['done', {}]),
    ]);
    const { view, ask, waitFor } = await setup();
    await ask('RMG last month');
    await waitFor(() => expect(view.getByText('Range from your question: last month (2026-11-01 to 2026-11-30)')).toBeTruthy());
    expect(view.getByText(/source chunk #5 · 68% match · occurred 2026-11-26/)).toBeTruthy();
    expect(view.getByRole('button', { name: 'Search all dates' })).toBeTruthy();
    await ask('another question');
    await waitFor(() => expect(view.getByText('second answer')).toBeTruthy());
    // the first answer keeps its note
    expect(view.getAllByText(/Range from your question/)).toHaveLength(1);
  });

  it('shows the note when nothing matched (AC-13, AC-14)', async () => {
    mockApi([sse(['sources', { sources: [], question_range: { ...applied, label: 'last year (2025-01-01 to 2025-12-31)' } }], ['token', { text: 'No matching documents found for last year (2025-01-01 to 2025-12-31).' }], ['done', {}])]);
    const { view, ask, waitFor } = await setup();
    await ask('RMG last year');
    await waitFor(() => expect(view.getByText('Range from your question: last year (2025-01-01 to 2025-12-31)')).toBeTruthy());
    expect(view.getByRole('button', { name: 'Search all dates' })).toBeTruthy();
  });

  it('asks again with no range when you press Search all dates, ignoring filled in From / To (AC-14)', async () => {
    const chats = mockApi([
      sse(['sources', { sources: [source], question_range: applied }], ['token', { text: 'narrow' }], ['done', {}]),
      sse(['sources', { sources: [source, { ...source, chunk_index: 3, event_date: null, date_kind: null }] }], ['token', { text: 'wide' }], ['done', {}]),
    ]);
    const { view, ask, waitFor, fireEvent } = await setup();
    await ask('RMG last month');
    await waitFor(() => expect(view.getByRole('button', { name: 'Search all dates' })).toBeTruthy());
    fireEvent.change(view.getByLabelText('From date'), { target: { value: '2026-03-01' } });
    fireEvent.click(view.getByRole('button', { name: 'Search all dates' }));
    await waitFor(() => expect(view.getByText('wide')).toBeTruthy());
    expect(chats[1]).toEqual({ question: 'RMG last month', today: expect.any(String), infer_range: false, session: { summary: null, turns: [expect.objectContaining({ question: 'RMG last month' })] } });
    expect(view.getByText('Range: all dates')).toBeTruthy();
    // the typed question box was left alone, and the new answer carries no note
    expect(view.getAllByText(/Range from your question/)).toHaveLength(1);
  });

  it('disables Search all dates while a reply is streaming (AC-14)', async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const chats: unknown[] = [];
    global.fetch = vi.fn((input: RequestInfo | URL) => {
      const url = String(input);
      if (url === '/api/rag/chat') {
        chats.push(1);
        if (chats.length === 1) return Promise.resolve(new Response(sse(['sources', { sources: [source], question_range: applied }], ['token', { text: 'one' }], ['done', {}])));
        return gate.then(() => new Response(sse(['sources', { sources: [] }], ['token', { text: 'two' }], ['done', {}])));
      }
      if (url === '/api/rag/documents') return Promise.resolve(Response.json({ documents: [] }));
      return Promise.resolve(Response.json({ jiraBaseUrl: null }));
    }) as typeof fetch;
    const { view, ask, waitFor } = await setup();
    await ask('RMG last month');
    await waitFor(() => expect(view.getByRole('button', { name: 'Search all dates' })).toBeTruthy());
    await ask('slow one');
    await waitFor(() => expect((view.getByRole('button', { name: 'Search all dates' }) as HTMLButtonElement).disabled).toBe(true));
    release();
    await waitFor(() => expect((view.getByRole('button', { name: 'Search all dates' }) as HTMLButtonElement).disabled).toBe(false));
  });

  it('explains an ambiguous or invalid phrase and offers no button (AC-9, AC-14)', async () => {
    mockApi([
      sse(['sources', { sources: [source], question_range: { status: 'ambiguous', phrases: ['october', 'last week'], today: '2026-12-06' } }], ['token', { text: 'a' }], ['done', {}]),
      sse(['sources', { sources: [source], question_range: { status: 'invalid', phrase: 'between december and october', today: '2026-12-06' } }], ['token', { text: 'b' }], ['done', {}]),
    ]);
    const { view, ask, waitFor } = await setup();
    await ask('one');
    await waitFor(() => expect(view.getByText('I found more than one time phrase (october, last week), so no date range was applied. Set From / To to narrow it.')).toBeTruthy());
    await ask('two');
    await waitFor(() => expect(view.getByText('I couldn\'t use the date range "between december and october", so none was applied. Set From / To to narrow it.')).toBeTruthy());
    expect(view.queryByRole('button', { name: 'Search all dates' })).toBeNull();
  });

  it('shows no note and no extra field when the question holds no time phrase (AC-1)', async () => {
    const chats = mockApi([sse(['sources', { sources: [source] }], ['token', { text: 'plain' }], ['done', {}])]);
    const { view, ask, waitFor } = await setup();
    await ask('RMG tickets');
    await waitFor(() => expect(view.getByText('plain')).toBeTruthy());
    expect(view.queryByText(/Range from your question/)).toBeNull();
    expect(Object.keys(chats[0]).sort()).toEqual(['question', 'today']);
  });

  it('shows no note when the stream fails before sources (AC-14)', async () => {
    mockApi([sse(['error', { code: 'EMBEDDING_PROVIDER_ERROR', message: 'Unable to retrieve relevant documents. Please try again.' }])]);
    const { view, ask, waitFor } = await setup();
    await ask('RMG last month');
    await waitFor(() => expect(view.getAllByText(/Sorry, I could not answer/).length).toBeGreaterThan(0));
    expect(view.queryByText(/Range from your question/)).toBeNull();
  });

  it('keeps typed From / To ahead of the question (AC-8)', async () => {
    const chats = mockApi([sse(['sources', { sources: [source] }], ['token', { text: 'ok' }], ['done', {}])]);
    const { view, ask, waitFor, fireEvent } = await setup();
    fireEvent.change(view.getByLabelText('From date'), { target: { value: '2026-03-01' } });
    await ask('RMG last month');
    await waitFor(() => expect(view.getByText('ok')).toBeTruthy());
    expect(chats[0]).toEqual({ question: 'RMG last month', today: expect.any(String), date_from: '2026-03-01' });
  });

  it('asks again with the question of the answer whose button you pressed, not the latest one (AC-14)', async () => {
    const chats = mockApi([
      sse(['sources', { sources: [source], question_range: applied }], ['token', { text: 'first' }], ['done', {}]),
      sse(['sources', { sources: [source], question_range: { ...applied, phrase: 'this month', label: 'this month (2026-12-01 to 2026-12-31)' } }], ['token', { text: 'second' }], ['done', {}]),
      sse(['sources', { sources: [] }], ['token', { text: 'third' }], ['done', {}]),
    ]);
    const { view, ask, waitFor, fireEvent } = await setup();
    await ask('RMG last month');
    await waitFor(() => expect(view.getByText('first')).toBeTruthy());
    await ask('RMG this month');
    await waitFor(() => expect(view.getByText('second')).toBeTruthy());
    const buttons = view.getAllByRole('button', { name: 'Search all dates' });
    expect(buttons).toHaveLength(2);
    fireEvent.click(buttons[0]);
    await waitFor(() => expect(view.getByText('third')).toBeTruthy());
    expect(chats[2]).toMatchObject({ question: 'RMG last month', infer_range: false });
  });

  it('still searches all dates when From is after To, because that range is not sent (AC-14)', async () => {
    const chats = mockApi([
      sse(['sources', { sources: [source], question_range: applied }], ['token', { text: 'narrow' }], ['done', {}]),
      sse(['sources', { sources: [] }], ['token', { text: 'wide' }], ['done', {}]),
    ]);
    const { view, ask, waitFor, fireEvent } = await setup();
    await ask('RMG last month');
    await waitFor(() => expect(view.getByRole('button', { name: 'Search all dates' })).toBeTruthy());
    fireEvent.change(view.getByLabelText('From date'), { target: { value: '2026-04-01' } });
    fireEvent.change(view.getByLabelText('To date'), { target: { value: '2026-03-01' } });
    fireEvent.click(view.getByRole('button', { name: 'Search all dates' }));
    await waitFor(() => expect(view.getByText('wide')).toBeTruthy());
    expect(chats[1]).toEqual({ question: 'RMG last month', today: expect.any(String), infer_range: false, session: { summary: null, turns: [expect.objectContaining({ question: 'RMG last month' })] } });
  });

  it('leaves the question box as you typed it when you search all dates (AC-14)', async () => {
    mockApi([
      sse(['sources', { sources: [source], question_range: applied }], ['token', { text: 'narrow' }], ['done', {}]),
      sse(['sources', { sources: [] }], ['token', { text: 'wide' }], ['done', {}]),
    ]);
    const { view, ask, waitFor, fireEvent } = await setup();
    await ask('RMG last month');
    await waitFor(() => expect(view.getByRole('button', { name: 'Search all dates' })).toBeTruthy());
    const input = view.getByPlaceholderText('Ask a question about your documents...') as HTMLInputElement;
    fireEvent.change(input, { target: { value: 'half typed' } });
    fireEvent.click(view.getByRole('button', { name: 'Search all dates' }));
    await waitFor(() => expect(view.getByText('wide')).toBeTruthy());
    expect(input.value).toBe('half typed');
  });

  it('shows the question range note as readable text in the answer bubble (AC-14)', async () => {
    mockApi([sse(['sources', { sources: [source], question_range: applied }], ['token', { text: 'answer' }], ['done', {}])]);
    const { view, ask, waitFor } = await setup();
    await ask('RMG last month');
    await waitFor(() => expect(view.getByText('Range from your question: last month (2026-11-01 to 2026-11-30)')).toBeTruthy());
    const button = view.getByRole('button', { name: 'Search all dates' }) as HTMLButtonElement;
    expect(button.type).toBe('button');
    expect(button.closest('.question-range')).toBe(view.getByText(/Range from your question/).closest('.question-range'));
  });
});
