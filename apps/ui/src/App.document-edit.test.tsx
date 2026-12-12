import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { JSDOM } from 'jsdom';

// The DOM must exist before Testing Library loads, or its `act` wiring does not see it.
const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
Object.assign(globalThis, { window: dom.window, document: dom.window.document, Element: dom.window.Element, HTMLElement: dom.window.HTMLElement });
Object.defineProperty(globalThis, 'navigator', { value: dom.window.navigator, configurable: true });
const { cleanup, fireEvent, render, waitFor, within, act } = await import('@testing-library/react');
const { default: App } = await import('./App.js');
const { sha256Hex } = await import('@rag/domain');
beforeEach(() => { window.history.replaceState(null, '', '/'); window.localStorage.clear(); Element.prototype.scrollIntoView = vi.fn(); });
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.useRealTimers(); });

const TEXT = 'Intro line.\nSecond chunk lives here.\nTail.';
const frame = (name: string, data: object) => `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`;
const row = (over: object = {}) => ({ file_id: 'a', source_path: 'docs/a.md', source_name: 'a.md', chunk_count: 2, updated_at: '2026-01-01T00:00:00Z', tag: 'docs', event_date: '2026-02-03', date_kind: 'closed', has_text: true, ...over });

/** A stored document the mock API serves, changed by `ingest` replies. */
function mockApi(opts: { ingest?: (body: { files: Array<Record<string, unknown>> }) => Response | Promise<Response>; hasText?: boolean } = {}) {
  const store = { content: TEXT, hash: '' };
  const state = { saves: [] as Array<Record<string, unknown>>, listCalls: 0, reads: 0 };
  const hashReady = sha256Hex(TEXT).then((h) => { store.hash = h; });
  global.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    await hashReady;
    const url = String(input);
    if (url === '/api/rag/documents') { state.listCalls += 1; return Response.json({ documents: [row({ has_text: opts.hasText ?? true })] }); }
    if (url === '/api/rag/health') return Response.json({ embeddingConfigured: true });
    if (url === '/api/rag/config') return Response.json({ jiraBaseUrl: null, chatSession: { maxBytes: 65536, maxTurns: 20, idleMinutes: 1440 } });
    if (url.startsWith('/api/rag/document?')) {
      state.reads += 1;
      if (opts.hasText === false) return Response.json({ ...row({ has_text: false }), size_bytes: 10, content: null, chunks: [], text_hash: null });
      return Response.json({ ...row(), size_bytes: 40, content: store.content, chunks: [], text_hash: store.hash });
    }
    if (url === '/api/rag/ingest/stream') {
      const body = JSON.parse(String(init?.body));
      state.saves.push(body.files[0]);
      return opts.ingest ? opts.ingest(body) : new Response(frame('file_done', { chunk_count: 1 }) + frame('done', {}), { headers: { 'Content-Type': 'text/event-stream' } });
    }
    return Response.json({});
  }) as typeof fetch;
  return { store, state };
}
const open = async (v: ReturnType<typeof render>) => {
  await waitFor(() => expect(v.container.textContent).toContain('a.md'));
  fireEvent.click(v.getByRole('button', { name: 'View a.md' }));
  await v.findByRole('dialog');
  await waitFor(() => expect(v.queryByText(/Loading the document/)).toBeNull());
};
const startEditing = async (v: ReturnType<typeof render>) => {
  await open(v);
  fireEvent.click(v.getByRole('button', { name: /Edit/ }));
  return v.findByRole('textbox', { name: /Text of a\.md/ }) as Promise<HTMLTextAreaElement>;
};
const type = (box: HTMLTextAreaElement, value: string) => fireEvent.change(box, { target: { value } });
const saveButton = (v: ReturnType<typeof render>) => v.getByRole('button', { name: /^Save/ }) as HTMLButtonElement;
const doneStream = () => new Response(frame('file_start', { index: 0, total_files: 1 }) + frame('file_done', { chunk_count: 1 }) + frame('done', {}), { headers: { 'Content-Type': 'text/event-stream' } });
const failedStream = (over: object) => new Response(frame('file_failed', { source_path: 'docs/a.md', stage: 'validate', retryable: false, error: 'x', ...over }) + frame('done', {}), { headers: { 'Content-Type': 'text/event-stream' } });

describe('edit button (AC-1)', () => {
  it('shows Edit for a document with stored text and not for one without', async () => {
    mockApi();
    const a = render(<App />); await open(a);
    expect(a.getByRole('button', { name: /Edit/ })).toBeTruthy();
    cleanup();
    mockApi({ hasText: false });
    const b = render(<App />); await open(b);
    expect(b.queryByRole('button', { name: /Edit/ })).toBeNull();
    expect(b.container.textContent).toContain('not stored yet');
  });
});

describe('edit and save (AC-2, AC-3, AC-12)', () => {
  it('opens a labelled text area focused with the stored text, counts, and Save off until something changes', async () => {
    mockApi();
    const v = render(<App />);
    const box = await startEditing(v);
    expect(box.value).toBe(TEXT);
    expect(document.activeElement).toBe(box);
    expect(v.container.textContent).toContain('of 1,048,576 bytes');
    expect(v.container.textContent).toContain('of 2,000 chunks');
    expect(saveButton(v).disabled).toBe(true);
    type(box, `${TEXT}\nMore.`);
    await waitFor(() => expect(saveButton(v).disabled).toBe(false));
  });

  it('keeps Save off for a blank draft, an over 1 MiB draft, and a CRLF only change', async () => {
    mockApi();
    const v = render(<App />);
    const box = await startEditing(v);
    type(box, '   \n ');
    await waitFor(() => expect(v.container.textContent).toContain('cannot be empty'));
    expect(saveButton(v).disabled).toBe(true);
    type(box, 'x'.repeat(1_048_577));
    await waitFor(() => expect(v.container.textContent).toContain('the limit is 1 MiB'));
    expect(saveButton(v).disabled).toBe(true);
    type(box, TEXT.replace(/\n/g, '\r\n'));
    await waitFor(() => expect(v.container.textContent).toContain('of 1,048,576 bytes'));
    expect(saveButton(v).disabled).toBe(true);
  });

  it('saves one file with the base hash and no tag or date, then shows the stored text and refreshes the library', async () => {
    const api = mockApi({ ingest: (body) => { api.store.content = String(body.files[0].content); return doneStream(); } });
    const v = render(<App />);
    const box = await startEditing(v);
    const hash = await sha256Hex(TEXT);
    const listBefore = api.state.listCalls;
    type(box, 'New text.');
    await waitFor(() => expect(saveButton(v).disabled).toBe(false));
    api.store.hash = await sha256Hex('New text.');
    fireEvent.click(saveButton(v));
    await waitFor(() => expect(v.container.querySelector('pre.doc-text')?.textContent).toBe('New text.'));
    expect(api.state.saves).toEqual([{ source_path: 'docs/a.md', source_name: 'a.md', content: 'New text.', expected_text_hash: hash }]);
    expect(api.state.listCalls).toBeGreaterThan(listBefore);
    expect(v.queryByRole('textbox', { name: /Text of a\.md/ })).toBeNull();
    await waitFor(() => expect(document.activeElement).toBe(v.getByRole('button', { name: /Edit/ })));
    expect(window.location.hash).toBe('#doc=docs%2Fa.md');
  });

  it('shows progress and disables Save, Cancel and Close while saving (AC-11)', async () => {
    let push!: (text: string) => void; let close!: () => void;
    const body = new ReadableStream<Uint8Array>({ start(c) { push = (t) => c.enqueue(new TextEncoder().encode(t)); close = () => c.close(); } });
    mockApi({ ingest: () => new Response(body, { headers: { 'Content-Type': 'text/event-stream' } }) });
    const v = render(<App />);
    const box = await startEditing(v);
    type(box, 'Changed.');
    await waitFor(() => expect(saveButton(v).disabled).toBe(false));
    fireEvent.click(saveButton(v));
    await waitFor(() => expect((v.getByRole('button', { name: 'Cancel' }) as HTMLButtonElement).disabled).toBe(true));
    expect((v.getByRole('button', { name: 'Close' }) as HTMLButtonElement).disabled).toBe(true);
    await act(async () => { push(frame('progress', { chunks_total: 4, chunks_ready: 1, chunks_reused: 1 })); });
    await waitFor(() => expect(within(v.getByRole('dialog')).getByRole('status').textContent).toContain('Embedding 1 / 4'));
    await act(async () => { push(frame('retry', { attempt: 2, max_attempts: 4, wait_ms: 3000 })); });
    await waitFor(() => expect(within(v.getByRole('dialog')).getByRole('status').textContent).toContain('Retrying'));
    await act(async () => { push(frame('quota_wait', { group: 1, wait_ms: 9000 })); });
    await waitFor(() => expect(within(v.getByRole('dialog')).getByRole('status').textContent).toContain('Waiting for quota'));
    fireEvent.keyDown(v.getByRole('dialog'), { key: 'Escape' });
    expect(v.getByRole('dialog')).toBeTruthy();
    expect(v.queryByText(/unsaved changes/)).toBeNull();
    await act(async () => { close(); });
  });
});

describe('failures keep the draft (AC-5, AC-6)', () => {
  it('a conflict shows an alert with Copy my text and Load latest, moves focus, and has no overwrite', async () => {
    const api = mockApi({ ingest: () => failedStream({ code: 'EDIT_CONFLICT' }) });
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    const v = render(<App />);
    const box = await startEditing(v);
    type(box, 'My edit.');
    await waitFor(() => expect(saveButton(v).disabled).toBe(false));
    // Someone else saved meanwhile.
    api.store.content = 'Their edit.'; api.store.hash = await sha256Hex('Their edit.');
    fireEvent.click(saveButton(v));
    const alert = await v.findByRole('alert');
    expect(alert.textContent).toContain('Someone changed this document');
    expect(alert.textContent).toContain('your edit was not saved');
    expect(box.value).toBe('My edit.');
    expect(v.queryByRole('button', { name: /overwrite/i })).toBeNull();
    await waitFor(() => expect(document.activeElement).toBe(within(alert).getByRole('button', { name: 'Copy my text' })));
    fireEvent.click(within(alert).getByRole('button', { name: 'Copy my text' }));
    expect(writeText).toHaveBeenCalledWith('My edit.');
    fireEvent.click(within(alert).getByRole('button', { name: 'Load latest' }));
    await waitFor(() => expect(box.value).toBe('Their edit.'));
    expect(v.queryByText(/Someone changed/)).toBeNull();
    // The base is now the newest hash, so the next save carries it.
    api.state.saves.length = 0;
    api.store.hash = await sha256Hex('Their edit.');
    type(box, 'Their edit. Plus mine.');
    await waitFor(() => expect(saveButton(v).disabled).toBe(false));
    fireEvent.click(saveButton(v));
    await waitFor(() => expect(api.state.saves).toHaveLength(1));
    expect(api.state.saves[0].expected_text_hash).toBe(await sha256Hex('Their edit.'));
  });

  it('a conflict whose stored text already is my draft counts as saved (unknown outcome, AC-4)', async () => {
    const api = mockApi({ ingest: () => failedStream({ code: 'EDIT_CONFLICT' }) });
    const v = render(<App />);
    const box = await startEditing(v);
    type(box, 'Same.');
    await waitFor(() => expect(saveButton(v).disabled).toBe(false));
    api.store.content = 'Same.'; api.store.hash = await sha256Hex('Same.');
    fireEvent.click(saveButton(v));
    await waitFor(() => expect(v.queryByRole('textbox', { name: /Text of a\.md/ })).toBeNull());
    expect(v.container.querySelector('pre.doc-text')?.textContent).toBe('Same.');
  });

  it('a lost stream after the commit is recognized by the re read', async () => {
    const api = mockApi({ ingest: () => new Response(frame('progress', { chunks_total: 1, chunks_ready: 0, chunks_reused: 0 }), { headers: { 'Content-Type': 'text/event-stream' } }) });
    const v = render(<App />);
    const box = await startEditing(v);
    type(box, 'Committed.');
    await waitFor(() => expect(saveButton(v).disabled).toBe(false));
    api.store.content = 'Committed.'; api.store.hash = await sha256Hex('Committed.');
    fireEvent.click(saveButton(v));
    await waitFor(() => expect(v.queryByRole('textbox', { name: /Text of a\.md/ })).toBeNull());
    expect(v.container.querySelector('pre.doc-text')?.textContent).toBe('Committed.');
  });

  it('a lost stream with nothing stored says so and keeps the draft', async () => {
    mockApi({ ingest: () => new Response(frame('progress', { chunks_total: 1, chunks_ready: 0, chunks_reused: 0 }), { headers: { 'Content-Type': 'text/event-stream' } }) });
    const v = render(<App />);
    const box = await startEditing(v);
    type(box, 'Not stored.');
    await waitFor(() => expect(saveButton(v).disabled).toBe(false));
    fireEvent.click(saveButton(v));
    expect((await v.findByRole('alert')).textContent).toContain('could not be confirmed');
    expect(box.value).toBe('Not stored.');
  });

  it.each([
    ['EMBEDDING_PROVIDER_ERROR', true, 'Embedding provider request failed', 'Embedding failed, try Save again.', undefined],
    ['EMBEDDING_PROVIDER_ERROR', false, 'Embedding provider daily quota is used up, try again later', 'until tomorrow', 'daily_quota'],
    ['REPOSITORY_ERROR', true, 'pg down', 'The save could not be stored, try again.', undefined],
    ['NOT_FOUND', false, 'No document found for path', 'no longer exists', undefined],
    ['LIMIT_EXCEEDED', false, 'File makes 2,001 chunks; the limit is 2,000 per file.', '2,001 chunks', undefined],
    ['VALIDATION_ERROR', false, 'The document has no stored text; ingest it again before editing', 'no stored text', 'text_not_stored'],
  ])('%s (retryable %s) shows its message, keeps the draft and Save works again', async (code, retryable, error, expected, reason?: string) => {
    let fail = true;
    const api = mockApi({ ingest: (body) => { if (fail) return failedStream({ code, retryable, error, ...(reason ? { reason } : {}) }); api.store.content = String(body.files[0].content); return doneStream(); } });
    const v = render(<App />);
    const box = await startEditing(v);
    type(box, 'Draft.');
    await waitFor(() => expect(saveButton(v).disabled).toBe(false));
    fireEvent.click(saveButton(v));
    expect((await v.findByRole('alert')).textContent).toContain(expected);
    expect(box.value).toBe('Draft.');
    await waitFor(() => expect(saveButton(v).disabled).toBe(false));
    fail = false;
    api.store.hash = await sha256Hex('Draft.');
    fireEvent.click(saveButton(v));
    await waitFor(() => expect(v.queryByRole('textbox', { name: /Text of a\.md/ })).toBeNull());
  });

  it('a 429 shows the seconds, keeps the draft, does not retry by itself and re enables Save at zero (AC-6, AC-10)', async () => {
    mockApi({ ingest: () => Response.json({ error: { code: 'TOO_MANY_STREAMS', message: 'busy', retry_after_seconds: 2 } }, { status: 429 }) });
    const v = render(<App />);
    const box = await startEditing(v);
    type(box, 'Busy draft.');
    await waitFor(() => expect(saveButton(v).disabled).toBe(false));
    vi.useFakeTimers({ shouldAdvanceTime: true });
    fireEvent.click(saveButton(v));
    const alert = await v.findByRole('alert');
    expect(alert.textContent).toContain('The server is busy. Try again in 2 seconds.');
    expect(saveButton(v).disabled).toBe(true);
    expect(box.value).toBe('Busy draft.');
    await act(async () => { await vi.advanceTimersByTimeAsync(2500); });
    await waitFor(() => expect(v.queryByRole('alert')).toBeNull());
    expect(saveButton(v).disabled).toBe(false);
    expect((global.fetch as ReturnType<typeof vi.fn>).mock.calls.filter(([url]) => url === '/api/rag/ingest/stream')).toHaveLength(1);
  });

  it('a 400 with a server message shows it', async () => {
    mockApi({ ingest: () => Response.json({ error: { code: 'VALIDATION_ERROR', message: 'expected_text_hash is bad' } }, { status: 400 }) });
    const v = render(<App />);
    const box = await startEditing(v);
    type(box, 'x');
    await waitFor(() => expect(saveButton(v).disabled).toBe(false));
    fireEvent.click(saveButton(v));
    expect((await v.findByRole('alert')).textContent).toContain('expected_text_hash is bad');
  });
});

describe('unsaved changes (AC-7, AC-11)', () => {
  it('closing with no change is immediate and sets no page warning', async () => {
    mockApi();
    const add = vi.spyOn(window, 'addEventListener');
    const v = render(<App />);
    await startEditing(v);
    expect(add.mock.calls.some(([name]) => name === 'beforeunload')).toBe(false);
    fireEvent.keyDown(v.getByRole('dialog'), { key: 'Escape' });
    await waitFor(() => expect(v.queryByRole('dialog')).toBeNull());
  });

  it.each(['Escape', 'Close', 'backdrop'])('closing by %s with edits asks first, Keep editing returns, Discard closes', async (route) => {
    mockApi();
    const add = vi.spyOn(window, 'addEventListener');
    const v = render(<App />);
    const box = await startEditing(v);
    type(box, 'Changed.');
    await waitFor(() => expect(add.mock.calls.some(([name]) => name === 'beforeunload')).toBe(true));
    const close = () => {
      if (route === 'Escape') fireEvent.keyDown(v.getByRole('dialog'), { key: 'Escape' });
      else if (route === 'Close') fireEvent.click(v.getByRole('button', { name: 'Close' }));
      else fireEvent.mouseDown(v.getByRole('dialog').parentElement!);
    };
    close();
    const panel = await v.findByRole('alert');
    expect(panel.textContent).toContain('unsaved changes');
    expect(v.getByRole('dialog')).toBeTruthy();
    await waitFor(() => expect(document.activeElement).toBe(within(panel).getByRole('button', { name: 'Keep editing' })));
    fireEvent.click(within(panel).getByRole('button', { name: 'Keep editing' }));
    expect(v.queryByRole('alert')).toBeNull();
    expect(box.value).toBe('Changed.');
    close();
    fireEvent.click(within(await v.findByRole('alert')).getByRole('button', { name: 'Discard changes' }));
    await waitFor(() => expect(v.queryByRole('dialog')).toBeNull());
  });

  it('Cancel with edits asks, and Discard returns to the stored text', async () => {
    mockApi();
    const v = render(<App />);
    const box = await startEditing(v);
    type(box, 'Changed.');
    fireEvent.click(v.getByRole('button', { name: 'Cancel' }));
    fireEvent.click(within(await v.findByRole('alert')).getByRole('button', { name: 'Discard changes' }));
    await waitFor(() => expect(v.queryByRole('textbox', { name: /Text of a\.md/ })).toBeNull());
    expect(v.container.querySelector('pre.doc-text')?.textContent).toBe(TEXT);
    await waitFor(() => expect(document.activeElement).toBe(v.getByRole('button', { name: /Edit/ })));
  });

  it('Back with edits keeps the dialog and its address, and asks', async () => {
    mockApi();
    const v = render(<App />);
    const box = await startEditing(v);
    type(box, 'Changed.');
    window.history.back();
    await waitFor(() => expect(v.queryByRole('alert')).not.toBeNull());
    expect(v.getByRole('dialog')).toBeTruthy();
    expect(window.location.hash).toBe('#doc=docs%2Fa.md');
    expect(box.value).toBe('Changed.');
  });
});

describe('leaving the page during a save (AC-11)', () => {
  it('aborts the request when the page goes away', async () => {
    let signal: AbortSignal | undefined;
    const body = new ReadableStream<Uint8Array>({ start() {} });
    const api = mockApi({ ingest: () => new Response(body, { headers: { 'Content-Type': 'text/event-stream' } }) });
    const original = global.fetch;
    global.fetch = vi.fn((input: RequestInfo | URL, init?: RequestInit) => { if (String(input) === '/api/rag/ingest/stream') signal = init?.signal ?? undefined; return original(input, init); }) as typeof fetch;
    const v = render(<App />);
    const box = await startEditing(v);
    type(box, 'Leaving.');
    await waitFor(() => expect(saveButton(v).disabled).toBe(false));
    fireEvent.click(saveButton(v));
    await waitFor(() => expect(signal).toBeDefined());
    v.unmount();
    expect(signal?.aborted).toBe(true);
    expect(api.state.saves).toHaveLength(1);
  });
});
