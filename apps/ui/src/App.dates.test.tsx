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
  vi.restoreAllMocks();
  document.body.innerHTML = '';
});

const sse = (...events: Array<[string, object]>) => events.map(([name, data]) => `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`).join('');
const docRow = { file_id: 'f1', source_path: 'jira/RAG-1.md', source_name: 'RAG-1.md', chunk_count: 2, updated_at: '2026-03-20T10:00:00Z', tag: 'jira', event_date: '2026-03-14', date_kind: 'closed' };

function mockApi(documents: object[] = [], extra: (url: string, init?: RequestInit) => Response | undefined = () => undefined) {
  const calls: Array<{ url: string; body: Record<string, unknown> | null }> = [];
  global.fetch = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, body: typeof init?.body === 'string' ? JSON.parse(init.body) : null });
    const custom = extra(url, init);
    if (custom) return Promise.resolve(custom);
    if (url === '/api/rag/documents') return Promise.resolve(Response.json({ documents }));
    if (url === '/api/rag/config') return Promise.resolve(Response.json({ jiraBaseUrl: null }));
    return Promise.resolve(Response.json({ embeddingConfigured: true, succeeded: [], failed: [], has_failures: false }));
  }) as typeof fetch;
  return calls;
}

describe('chat time range', () => {
  const chatResponse = () => new Response(sse(
    ['sources', { sources: [{ file_id: 'f1', chunk_index: 0, similarity: 0.9, snippet: 's', event_date: '2026-03-14', date_kind: 'closed' }, { file_id: 'f2', chunk_index: 1, similarity: 0.5, snippet: 's', event_date: '2026-03-15', date_kind: null }, { file_id: 'f3', chunk_index: 2, similarity: 0.4, snippet: 's', event_date: null, date_kind: null }] }],
    ['token', { text: 'answer' }], ['done', { finish_reason: 'stop' }],
  ));

  it('sends the range with every question until cleared, and shows it and source dates (AC-10)', async () => {
    const calls = mockApi([], (url) => url === '/api/rag/chat' ? chatResponse() : undefined);
    const { fireEvent, render, waitFor } = await import('@testing-library/react');
    const view = render(<App />);
    const ask = async (text: string) => {
      const input = view.getByPlaceholderText('Ask a question about your documents...');
      fireEvent.change(input, { target: { value: text } });
      fireEvent.submit(input.closest('form')!);
      await waitFor(() => expect(view.getAllByText('answer').length).toBeGreaterThan(0));
    };
    fireEvent.change(view.getByLabelText('From date'), { target: { value: '2026-03-01' } });
    fireEvent.change(view.getByLabelText('To date'), { target: { value: '2026-03-31' } });
    await ask('first');
    await waitFor(() => expect(view.queryByRole('button', { name: 'Clear range' })).not.toBeNull());
    await waitFor(() => expect((view.getByPlaceholderText('Ask a question about your documents...') as HTMLInputElement).value).toBe(''));
    await ask('second');
    const chats = calls.filter((call) => call.url === '/api/rag/chat');
    expect(chats.map((call) => call.body)).toEqual([
      { question: 'first', date_from: '2026-03-01', date_to: '2026-03-31' },
      { question: 'second', date_from: '2026-03-01', date_to: '2026-03-31' },
    ]);
    expect(view.getAllByText('Range: 2026-03-01 to 2026-03-31')).toHaveLength(2);
    expect(view.getAllByText(/source chunk #0 · 90% match · closed 2026-03-14/).length).toBeGreaterThan(0);
    expect(view.getAllByText(/source chunk #1 · 50% match · 2026-03-15$/).length).toBeGreaterThan(0);
    expect(view.getAllByText(/source chunk #2 · 40% match$/).length).toBeGreaterThan(0);

    fireEvent.click(view.getByRole('button', { name: 'Clear range' }));
    await ask('third');
    expect(calls.filter((call) => call.url === '/api/rag/chat').at(-1)!.body).toEqual({ question: 'third' });
    expect(view.getAllByText(/^Range:/)).toHaveLength(2);
  });

  it('sends only the ends that are set and words them clearly', async () => {
    const calls = mockApi([], (url) => url === '/api/rag/chat' ? chatResponse() : undefined);
    const { fireEvent, render, waitFor } = await import('@testing-library/react');
    const view = render(<App />);
    fireEvent.change(view.getByLabelText('From date'), { target: { value: '2026-03-01' } });
    const input = view.getByPlaceholderText('Ask a question about your documents...');
    fireEvent.change(input, { target: { value: 'q' } });
    fireEvent.submit(input.closest('form')!);
    await waitFor(() => expect(view.getAllByText('answer').length).toBeGreaterThan(0));
    expect(calls.find((call) => call.url === '/api/rag/chat')!.body).toEqual({ question: 'q', date_from: '2026-03-01' });
    expect(view.getByText('Range: since 2026-03-01')).toBeTruthy();
  });

  it('blocks sending when From is after To (AC-10)', async () => {
    const calls = mockApi();
    const { fireEvent, render } = await import('@testing-library/react');
    const view = render(<App />);
    fireEvent.change(view.getByLabelText('From date'), { target: { value: '2026-04-01' } });
    fireEvent.change(view.getByLabelText('To date'), { target: { value: '2026-03-01' } });
    const input = view.getByPlaceholderText('Ask a question about your documents...');
    fireEvent.change(input, { target: { value: 'q' } });
    expect(view.getByRole('alert').textContent).toContain('From must not be after To');
    expect((input.closest('form')!.querySelector('button[type=submit]') as HTMLButtonElement).disabled).toBe(true);
    fireEvent.submit(input.closest('form')!);
    expect(calls.some((call) => call.url === '/api/rag/chat')).toBe(false);
  });
});

describe('document dates', () => {
  it('sends the upload date and kind with every file, and nothing when the date is empty (AC-11)', async () => {
    const calls = mockApi();
    const { fireEvent, render, waitFor } = await import('@testing-library/react');
    const view = render(<App />);
    const kind = view.getByLabelText('Upload date kind') as HTMLSelectElement;
    expect(kind.disabled).toBe(true);
    const upload = async (names: string[]) => {
      const files = names.map((name) => ({ name, text: async () => `content ${name}` }));
      fireEvent.change(view.container.querySelector('input[type=file]')!, { target: { files } });
      await waitFor(() => expect(calls.filter((call) => call.url === '/api/rag/ingest').length).toBeGreaterThan(0));
    };
    await upload(['plain.md']);
    expect(calls.find((call) => call.url === '/api/rag/ingest')!.body!.files).toEqual([{ content: 'content plain.md', source_path: 'plain.md', source_name: 'plain.md' }]);

    calls.length = 0;
    fireEvent.change(view.getByLabelText('Upload date'), { target: { value: '2026-03-14' } });
    expect(kind.disabled).toBe(false);
    fireEvent.change(kind, { target: { value: 'closed' } });
    await waitFor(() => expect(view.container.querySelector('input[type=file]')).not.toBeNull());
    await upload(['a.md', 'b.md']);
    expect(calls.find((call) => call.url === '/api/rag/ingest')!.body!.files).toEqual([
      { content: 'content a.md', source_path: 'a.md', source_name: 'a.md', event_date: '2026-03-14', date_kind: 'closed' },
      { content: 'content b.md', source_path: 'b.md', source_name: 'b.md', event_date: '2026-03-14', date_kind: 'closed' },
    ]);

    calls.length = 0;
    fireEvent.change(kind, { target: { value: '' } });
    await waitFor(() => expect(view.container.querySelector('input[type=file]')).not.toBeNull());
    await upload(['c.md']);
    expect(calls.find((call) => call.url === '/api/rag/ingest')!.body!.files).toEqual([{ content: 'content c.md', source_path: 'c.md', source_name: 'c.md', event_date: '2026-03-14', date_kind: null }]);
  });

  it('shows the date label on rows and edits, changes, and clears it through /api/rag/date (AC-11)', async () => {
    const calls = mockApi([docRow, { ...docRow, file_id: 'f2', source_path: 'inc/a.md', source_name: 'a.md', event_date: null, date_kind: null }]);
    const { fireEvent, render, waitFor } = await import('@testing-library/react');
    const view = render(<App />);
    await waitFor(() => expect(view.getByText('closed 2026-03-14')).toBeTruthy());
    expect(view.getByText('no date')).toBeTruthy();
    const dateCalls = () => calls.filter((call) => call.url === '/api/rag/date').map((call) => call.body);

    fireEvent.click(view.getByTitle('Change date'));
    fireEvent.change(view.getByLabelText('Date kind for RAG-1.md'), { target: { value: '' } });
    fireEvent.click(view.getByText('Save'));
    await waitFor(() => expect(dateCalls()).toHaveLength(1));
    expect(dateCalls()[0]).toEqual({ source_path: 'jira/RAG-1.md', event_date: '2026-03-14', date_kind: null });

    await waitFor(() => expect(view.queryByLabelText('Date for RAG-1.md')).toBeNull());
    fireEvent.click(view.getByTitle('Change date'));
    fireEvent.change(view.getByLabelText('Date for RAG-1.md'), { target: { value: '2026-05-02' } });
    fireEvent.change(view.getByLabelText('Date kind for RAG-1.md'), { target: { value: 'occurred' } });
    fireEvent.click(view.getByText('Save'));
    await waitFor(() => expect(dateCalls()).toHaveLength(2));
    expect(dateCalls()[1]).toEqual({ source_path: 'jira/RAG-1.md', event_date: '2026-05-02', date_kind: 'occurred' });

    await waitFor(() => expect(view.queryByLabelText('Date for RAG-1.md')).toBeNull());
    fireEvent.click(view.getByTitle('Change date'));
    fireEvent.change(view.getByLabelText('Date for RAG-1.md'), { target: { value: '' } });
    expect((view.getByLabelText('Date kind for RAG-1.md') as HTMLSelectElement).disabled).toBe(true);
    fireEvent.click(view.getByText('Save'));
    await waitFor(() => expect(dateCalls()).toHaveLength(3));
    expect(dateCalls()[2]).toEqual({ source_path: 'jira/RAG-1.md', event_date: null, date_kind: null });

    await waitFor(() => expect(view.queryByLabelText('Date for RAG-1.md')).toBeNull());
    fireEvent.click(view.getByTitle('Set a date'));
    fireEvent.keyDown(view.getByLabelText('Date for a.md'), { key: 'Escape' });
    expect(view.queryByLabelText('Date for a.md')).toBeNull();
  });

  it('shows an error when saving a date fails', async () => {
    mockApi([docRow], (url) => url === '/api/rag/date' ? Response.json({ error: { code: 'NOT_FOUND', message: 'No document found' } }, { status: 404 }) : undefined);
    const { fireEvent, render, waitFor } = await import('@testing-library/react');
    const view = render(<App />);
    await waitFor(() => expect(view.getByTitle('Change date')).toBeTruthy());
    fireEvent.click(view.getByTitle('Change date'));
    fireEvent.click(view.getByText('Save'));
    await waitFor(() => expect(view.getByText('No document found')).toBeTruthy());
    expect(view.getByLabelText('Date for RAG-1.md')).toBeTruthy();
  });
});

describe('date controls: states and accessibility', () => {
  it('closes the row editor with Cancel and sends nothing', async () => {
    const calls = mockApi([docRow]);
    const { fireEvent, render, waitFor } = await import('@testing-library/react');
    const view = render(<App />);
    await waitFor(() => expect(view.getByTitle('Change date')).toBeTruthy());
    fireEvent.click(view.getByTitle('Change date'));
    fireEvent.change(view.getByLabelText('Date for RAG-1.md'), { target: { value: '2027-01-01' } });
    fireEvent.click(view.getByRole('button', { name: 'Cancel' }));
    expect(view.queryByLabelText('Date for RAG-1.md')).toBeNull();
    expect(view.getByText('closed 2026-03-14')).toBeTruthy();
    expect(calls.some((call) => call.url === '/api/rag/date')).toBe(false);
  });

  it('keeps Clear range disabled until a date is set, and empties both inputs when pressed', async () => {
    mockApi();
    const { fireEvent, render } = await import('@testing-library/react');
    const view = render(<App />);
    const clear = view.getByRole('button', { name: 'Clear range' }) as HTMLButtonElement;
    expect(clear.disabled).toBe(true);
    fireEvent.change(view.getByLabelText('To date'), { target: { value: '2026-03-31' } });
    expect(clear.disabled).toBe(false);
    fireEvent.click(clear);
    expect((view.getByLabelText('To date') as HTMLInputElement).value).toBe('');
    expect(clear.disabled).toBe(true);
  });

  it('gives every new control an accessible name and a button role for the date label', async () => {
    mockApi([docRow]);
    const { render, waitFor } = await import('@testing-library/react');
    const view = render(<App />);
    await waitFor(() => expect(view.getByRole('button', { name: 'closed 2026-03-14' })).toBeTruthy());
    for (const name of ['Upload date', 'Upload date kind', 'From date', 'To date']) expect(view.getByLabelText(name)).toBeTruthy();
    expect(view.getByRole('button', { name: 'Clear range' })).toBeTruthy();
  });

  it('announces the From after To problem as an alert that goes away once fixed', async () => {
    mockApi();
    const { fireEvent, render } = await import('@testing-library/react');
    const view = render(<App />);
    fireEvent.change(view.getByLabelText('From date'), { target: { value: '2026-04-01' } });
    fireEvent.change(view.getByLabelText('To date'), { target: { value: '2026-03-01' } });
    expect(view.getByRole('alert').textContent).toBe('From must not be after To.');
    fireEvent.change(view.getByLabelText('To date'), { target: { value: '2026-04-01' } });
    expect(view.queryByRole('alert')).toBeNull();
  });

  it('shows the upload failure for a rejected date and keeps the date for the next try', async () => {
    mockApi([], (url) => url === '/api/rag/ingest' ? Response.json({ succeeded: [], failed: [{ source_path: 'a.md', error: 'event_date must be a real calendar day between years 1000 and 9999' }], has_failures: true }, { status: 207 }) : undefined);
    const { fireEvent, render, waitFor } = await import('@testing-library/react');
    const view = render(<App />);
    fireEvent.change(view.getByLabelText('Upload date'), { target: { value: '2026-03-14' } });
    fireEvent.change(view.container.querySelector('input[type=file]')!, { target: { files: [{ name: 'a.md', text: async () => 'x' }] } });
    await waitFor(() => expect(view.getByText(/1 of 1 document\(s\) failed/)).toBeTruthy());
    expect((view.getByLabelText('Upload date') as HTMLInputElement).value).toBe('2026-03-14');
  });
});
