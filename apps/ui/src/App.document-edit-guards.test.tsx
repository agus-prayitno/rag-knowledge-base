import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { JSDOM } from 'jsdom';

// The DOM must exist before Testing Library loads, or its `act` wiring does not see it.
const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
Object.assign(globalThis, { window: dom.window, document: dom.window.document, Element: dom.window.Element, HTMLElement: dom.window.HTMLElement });
Object.defineProperty(globalThis, 'navigator', { value: dom.window.navigator, configurable: true });
const { cleanup, fireEvent, render, waitFor, within, act } = await import('@testing-library/react');
const { default: App } = await import('./App.js');
const { failureMessage, isEditable } = await import('./DocumentEditor.js');
const { sha256Hex } = await import('@rag/domain');
beforeEach(() => { window.history.replaceState(null, '', '/'); window.localStorage.clear(); Element.prototype.scrollIntoView = vi.fn(); });
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

const frame = (name: string, data: object) => `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`;
const row = (path: string, over: object = {}) => ({ file_id: path, source_path: path, source_name: path.split('/').pop(), chunk_count: 1, updated_at: '2026-01-01T00:00:00Z', tag: null, event_date: null, date_kind: null, has_text: true, ...over });

/** Two stored documents. `reread` lets a test change what the document read answers. */
function mockApi(opts: { reread?: (path: string) => Response | undefined; ingest?: () => Response | Promise<Response> } = {}) {
  const texts: Record<string, string> = { 'docs/a.md': 'Text of A.', 'docs/b.md': 'Text of B.' };
  global.fetch = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url === '/api/rag/documents') return Response.json({ documents: Object.keys(texts).map((p) => row(p)) });
    if (url === '/api/rag/health') return Response.json({ embeddingConfigured: true });
    if (url === '/api/rag/config') return Response.json({ jiraBaseUrl: null, chatSession: { maxBytes: 65536, maxTurns: 20, idleMinutes: 1440 } });
    if (url.startsWith('/api/rag/document?')) {
      const path = new URL(url, 'http://x').searchParams.get('source_path')!;
      const custom = opts.reread?.(path);
      if (custom) return custom;
      return Response.json({ ...row(path), size_bytes: 10, content: texts[path], chunks: [], text_hash: await sha256Hex(texts[path]) });
    }
    if (url === '/api/rag/ingest/stream') return opts.ingest ? opts.ingest() : new Response(frame('file_done', { chunk_count: 1 }) + frame('done', {}), { headers: { 'Content-Type': 'text/event-stream' } });
    return Response.json({});
  }) as typeof fetch;
}
const area = (v: ReturnType<typeof render>) => v.findByRole('textbox', { name: /^Text of / }) as Promise<HTMLTextAreaElement>;
const open = async (v: ReturnType<typeof render>, name = 'a.md') => {
  await waitFor(() => expect(v.container.textContent).toContain(name));
  fireEvent.click(v.getByRole('button', { name: `View ${name}` }));
  await v.findByRole('dialog');
  await waitFor(() => expect(v.queryByText(/Loading the document/)).toBeNull());
};
const startEditing = async (v: ReturnType<typeof render>, name = 'a.md') => { await open(v, name); fireEvent.click(v.getByRole('button', { name: /Edit/ })); return area(v); };
const saveButton = (v: ReturnType<typeof render>) => v.getByRole('button', { name: /^Save/ }) as HTMLButtonElement;
const change = async (v: ReturnType<typeof render>, box: HTMLTextAreaElement, value: string) => { fireEvent.change(box, { target: { value } }); await waitFor(() => expect(saveButton(v).disabled).toBe(false)); };

describe('failure messages (spec 0011, messages by failure)', () => {
  const f = (code: string, error = 'x', retryable = false, reason?: string) => failureMessage({ code: code as never, error, retryable, ...(reason ? { reason: reason as never } : {}) });
  it('maps every code to the one message the dialog shows', () => {
    expect(f('EDIT_CONFLICT')).toContain('Someone changed this document');
    expect(f('LIMIT_EXCEEDED', 'File is 2 MiB; the limit is 1 MiB per file.')).toBe('File is 2 MiB; the limit is 1 MiB per file.');
    expect(f('EMBEDDING_PROVIDER_ERROR', 'timed out', true)).toBe('Embedding failed, try Save again.');
    expect(f('EMBEDDING_PROVIDER_ERROR', 'Embedding provider daily quota is used up, try again later', false, 'daily_quota')).toContain('until tomorrow');
    expect(f('EMBEDDING_PROVIDER_ERROR', 'anything at all', false, 'daily_quota')).toContain('until tomorrow');
    expect(f('EMBEDDING_PROVIDER_ERROR', 'Embedding provider daily quota is used up')).toBe('Embedding provider daily quota is used up');
    expect(f('EMBEDDING_PROVIDER_ERROR', 'Embedding provider is not configured')).toBe('Embedding provider is not configured');
    expect(f('REPOSITORY_ERROR', 'pg', true)).toBe('The save could not be stored, try again.');
    expect(f('NOT_FOUND')).toBe('This document no longer exists.');
    expect(f('VALIDATION_ERROR', 'a reworded message', false, 'text_not_stored')).toContain('Ingest the file again');
    expect(f('VALIDATION_ERROR', 'The document has no stored text; ingest it again')).toBe('The document has no stored text; ingest it again');
    expect(f('VALIDATION_ERROR', 'expected_text_hash is bad')).toBe('expected_text_hash is bad');
    expect(f('INTERNAL_ERROR', 'Something odd')).toBe('Something odd');
  });

  it('a document is editable only with text and a fingerprint (AC-1)', () => {
    const doc = { ...row('a.md'), size_bytes: 1, content: 'x', chunks: [], text_hash: 'h' } as never;
    expect(isEditable(doc)).toBe(true);
    expect(isEditable({ ...(doc as object), text_hash: null } as never)).toBe(false);
    expect(isEditable({ ...(doc as object), content: null } as never)).toBe(false);
    expect(isEditable({ ...(doc as object), has_text: false } as never)).toBe(false);
  });
});

describe('Save waits for the counts to match the draft (AC-2)', () => {
  it('stays off right after a keystroke and turns on once the counts catch up', async () => {
    mockApi();
    const v = render(<App />);
    const box = await startEditing(v);
    fireEvent.change(box, { target: { value: 'Text of A, changed.' } });
    expect(saveButton(v).disabled).toBe(true);
    await waitFor(() => expect(saveButton(v).disabled).toBe(false));
  });
});

describe('history while editing (AC-7, AC-11)', () => {
  it('Back during a save is ignored: no panel, the address is put back, the request goes on', async () => {
    let close!: () => void;
    const body = new ReadableStream<Uint8Array>({ start(c) { close = () => c.close(); } });
    mockApi({ ingest: () => new Response(body, { headers: { 'Content-Type': 'text/event-stream' } }) });
    const v = render(<App />);
    const box = await startEditing(v);
    await change(v, box, 'Saving now.');
    fireEvent.click(saveButton(v));
    await waitFor(() => expect((v.getByRole('button', { name: 'Cancel' }) as HTMLButtonElement).disabled).toBe(true));
    window.history.back();
    await waitFor(() => expect(window.location.hash).toBe('#doc=docs%2Fa.md'));
    expect(v.queryByText(/unsaved changes/)).toBeNull();
    expect(v.getByRole('dialog')).toBeTruthy();
    expect(box.value).toBe('Saving now.');
    await act(async () => { close(); });
  });

  it('a link to another document while dirty asks first, and Discard opens the other one', async () => {
    mockApi();
    const v = render(<App />);
    const box = await startEditing(v);
    fireEvent.change(box, { target: { value: 'Unsaved work.' } });
    window.location.hash = documentLink('docs/b.md');
    const panel = await v.findByRole('alert');
    expect(panel.textContent).toContain('unsaved changes');
    expect(window.location.hash).toBe('#doc=docs%2Fa.md');
    expect(box.value).toBe('Unsaved work.');
    fireEvent.click(within(panel).getByRole('button', { name: 'Discard changes' }));
    await waitFor(() => expect(v.getByRole('heading', { name: 'b.md' })).toBeTruthy());
    await waitFor(() => expect(v.container.querySelector('pre.doc-text')?.textContent).toBe('Text of B.'));
    expect(v.queryByRole('textbox', { name: /^Text of / })).toBeNull();
    expect(window.location.hash).toBe('#doc=docs%2Fb.md');
  });

  it('Keep editing after Back leaves the draft and the dialog as they were', async () => {
    mockApi();
    const v = render(<App />);
    const box = await startEditing(v);
    fireEvent.change(box, { target: { value: 'Keep me.' } });
    window.history.back();
    fireEvent.click(within(await v.findByRole('alert')).getByRole('button', { name: 'Keep editing' }));
    expect(v.queryByRole('alert')).toBeNull();
    expect(box.value).toBe('Keep me.');
    expect(window.location.hash).toBe('#doc=docs%2Fa.md');
  });
});
const documentLink = (path: string) => `#doc=${encodeURIComponent(path)}`;

describe('Load latest failing (AC-5)', () => {
  const conflictThen = (reread: () => Response | Promise<Response>) => {
    let conflicted = false;
    mockApi({
      ingest: () => { conflicted = true; return new Response(frame('file_failed', { source_path: 'docs/a.md', stage: 'validate', retryable: false, code: 'EDIT_CONFLICT', error: 'x' }) + frame('done', {}), { headers: { 'Content-Type': 'text/event-stream' } }); },
      reread: () => (conflicted ? undefined : undefined),
    });
    const real = global.fetch;
    let afterConflict = 0;
    global.fetch = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      if (conflicted && String(input).startsWith('/api/rag/document?')) { afterConflict += 1; if (afterConflict >= 2) return Promise.resolve(reread()); }
      return real(input, init);
    }) as typeof fetch;
  };

  it('a 404 keeps the draft and says the document is gone', async () => {
    conflictThen(() => Response.json({ error: { code: 'NOT_FOUND', message: 'gone' } }, { status: 404 }));
    const v = render(<App />);
    const box = await startEditing(v);
    await change(v, box, 'My draft.');
    fireEvent.click(saveButton(v));
    const alert = await v.findByRole('alert');
    fireEvent.click(within(alert).getByRole('button', { name: 'Load latest' }));
    await waitFor(() => expect(v.getByRole('alert').textContent).toContain('no longer exists'));
    expect(box.value).toBe('My draft.');
  });

  it('a network failure keeps the draft and says the read failed', async () => {
    conflictThen(() => Promise.reject(new TypeError('offline')) as never);
    const v = render(<App />);
    const box = await startEditing(v);
    await change(v, box, 'My draft.');
    fireEvent.click(saveButton(v));
    const alert = await v.findByRole('alert');
    fireEvent.click(within(alert).getByRole('button', { name: 'Load latest' }));
    await waitFor(() => expect(v.getByRole('alert').textContent).toContain('Could not read the stored document'));
    expect(box.value).toBe('My draft.');
  });
});

describe('coming back from the back forward cache during a save (AC-11)', () => {
  it('returns to editing with a not saved message and the draft', async () => {
    const body = new ReadableStream<Uint8Array>({ start() {} });
    mockApi({ ingest: () => new Response(body, { headers: { 'Content-Type': 'text/event-stream' } }) });
    const v = render(<App />);
    const box = await startEditing(v);
    await change(v, box, 'Interrupted.');
    fireEvent.click(saveButton(v));
    await waitFor(() => expect((v.getByRole('button', { name: 'Cancel' }) as HTMLButtonElement).disabled).toBe(true));
    const event = new window.Event('pageshow') as Event & { persisted: boolean };
    Object.defineProperty(event, 'persisted', { value: true });
    await act(async () => { window.dispatchEvent(event); });
    expect((await v.findByRole('alert')).textContent).toContain('was not saved');
    expect(box.value).toBe('Interrupted.');
    await waitFor(() => expect(saveButton(v).disabled).toBe(false));
  });
});

describe('review fixes (spec 0011, review 2026-12-11)', () => {
  const settle = () => new Promise((r) => setTimeout(r, 300));

  it('after a pasted link and Keep editing, closing stays closed and does not open the declined document (AC-7)', async () => {
    mockApi();
    const v = render(<App />);
    const box = await startEditing(v);
    fireEvent.change(box, { target: { value: 'Unsaved work.' } });
    window.location.hash = documentLink('docs/b.md');
    fireEvent.click(within(await v.findByRole('alert')).getByRole('button', { name: 'Keep editing' }));
    await waitFor(() => expect(window.location.hash).toBe('#doc=docs%2Fa.md'));
    fireEvent.click(v.getByRole('button', { name: 'Cancel' }));
    fireEvent.click(within(await v.findByRole('alert')).getByRole('button', { name: 'Discard changes' }));
    await waitFor(() => expect(v.queryByRole('textbox', { name: /^Text of / })).toBeNull());
    fireEvent.click(v.getByRole('button', { name: 'Close' }));
    await waitFor(() => expect(v.queryByRole('dialog')).toBeNull());
    await act(settle);
    expect(v.queryByRole('dialog')).toBeNull();
    expect(window.location.hash).toBe('');
  });

  it('after a pasted link and Discard, the other document opens, and closing it stays closed (AC-7)', async () => {
    mockApi();
    const v = render(<App />);
    const box = await startEditing(v);
    fireEvent.change(box, { target: { value: 'Unsaved work.' } });
    window.location.hash = documentLink('docs/b.md');
    fireEvent.click(within(await v.findByRole('alert')).getByRole('button', { name: 'Discard changes' }));
    await waitFor(() => expect(v.container.querySelector('pre.doc-text')?.textContent).toBe('Text of B.'));
    fireEvent.click(v.getByRole('button', { name: 'Close' }));
    await waitFor(() => expect(v.queryByRole('dialog')).toBeNull());
    await act(settle);
    expect(v.queryByRole('dialog')).toBeNull();
    expect(window.location.hash).toBe('');
  });

  it('a failure while settling an unknown outcome still ends the save, keeps the draft and says so (AC-6, AC-11)', async () => {
    const hashOfA = await sha256Hex('Text of A.');
    const stored = () => Response.json({ ...row('docs/a.md'), size_bytes: 10, content: 'Text of A.', chunks: [], text_hash: hashOfA });
    mockApi({ reread: stored, ingest: () => new Response(frame('progress', { chunks_total: 1, chunks_ready: 0, chunks_reused: 0 }), { headers: { 'Content-Type': 'text/event-stream' } }) });
    const v = render(<App />);
    const box = await startEditing(v);
    await change(v, box, 'Draft that cannot be fingerprinted.');
    // As on a page served over plain HTTP, where `crypto.subtle` is missing: hashing the draft throws.
    vi.spyOn(globalThis.crypto.subtle, 'digest').mockRejectedValue(new TypeError('crypto.subtle is unavailable'));
    fireEvent.click(saveButton(v));
    await waitFor(() => expect((v.getByRole('button', { name: 'Cancel' }) as HTMLButtonElement).disabled).toBe(false));
    expect((v.getByRole('button', { name: 'Close' }) as HTMLButtonElement).disabled).toBe(false);
    expect((await v.findByRole('alert')).textContent).toContain('could not be confirmed');
    expect(box.value).toBe('Draft that cannot be fingerprinted.');
  });
});

describe('review fix: Load latest drops the old passage (spec 0011, review 2026-12-11)', () => {
  it('after Load latest the view marks no stale passage and the link loses its chunk (AC-5)', async () => {
    let text = 'Alpha passage. Beta passage.';
    let chunks = [{ chunk_index: 0, char_start: 0, char_end: 14 }, { chunk_index: 1, char_start: 15, char_end: 28 }];
    const read = async () => Response.json({ ...row('docs/a.md'), size_bytes: 10, content: text, chunks, text_hash: await sha256Hex(text) });
    mockApi({
      reread: (path) => (path === 'docs/a.md' ? (read() as unknown as Response) : undefined),
      ingest: () => new Response(frame('file_failed', { source_path: 'docs/a.md', stage: 'validate', retryable: false, code: 'EDIT_CONFLICT', error: 'x' }) + frame('done', {}), { headers: { 'Content-Type': 'text/event-stream' } }),
    });
    window.history.replaceState(null, '', '/#doc=docs%2Fa.md&chunk=1');
    const v = render(<App />);
    await waitFor(() => expect(v.container.querySelector('mark')?.textContent).toBe('Beta passage.'));
    fireEvent.click(v.getByRole('button', { name: /Edit/ }));
    const box = await area(v);
    await change(v, box, 'My edit.');
    // Someone else rewrites the document, so its chunk ranges change too.
    text = 'Completely different words now, nothing alike.';
    chunks = [{ chunk_index: 0, char_start: 0, char_end: 10 }, { chunk_index: 1, char_start: 10, char_end: 46 }];
    fireEvent.click(saveButton(v));
    fireEvent.click(within(await v.findByRole('alert')).getByRole('button', { name: 'Load latest' }));
    await waitFor(() => expect(box.value).toBe(text));
    fireEvent.click(v.getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(v.container.querySelector('pre.doc-text')?.textContent).toBe(text));
    expect(v.container.querySelector('mark')).toBeNull();
    expect(v.queryByText(/no longer in this document/)).toBeNull();
    expect(window.location.hash).toBe('#doc=docs%2Fa.md');
  });
});
