import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { JSDOM } from 'jsdom';
import { documentHash, parseDocumentHash } from './document-link.js';

// The DOM must exist before Testing Library loads, or its `act` wiring does not see it.
const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
Object.assign(globalThis, { window: dom.window, document: dom.window.document, Element: dom.window.Element, HTMLElement: dom.window.HTMLElement });
Object.defineProperty(globalThis, 'navigator', { value: dom.window.navigator, configurable: true });
const { cleanup, fireEvent, render, waitFor, within } = await import('@testing-library/react');
const { default: App } = await import('./App.js');
beforeEach(() => { window.history.replaceState(null, '', '/'); window.localStorage.clear(); Element.prototype.scrollIntoView = vi.fn(); });
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

const TEXT = 'Intro line.\nSecond chunk lives here.\nTail.';
const range = { chunk_index: 1, char_start: 12, char_end: 36 };
const row = (over: object = {}) => ({ file_id: 'a', source_path: 'docs/a.md', source_name: 'a.md', chunk_count: 2, updated_at: '2026-01-01T00:00:00Z', tag: 'docs', event_date: '2026-02-03', date_kind: 'closed', has_text: true, ...over });
const full = (over: object = {}) => ({ ...row(), size_bytes: 2048, content: TEXT, chunks: [{ chunk_index: 0, char_start: 0, char_end: 11 }, range], ...over });
const sse = (...events: Array<[string, object]>) => events.map(([name, data]) => `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`).join('');

function mockApi(documentReply: (path: string) => Response | Promise<Response>, documents: object[] = [row()], chatSources?: object[]) {
  const reads: string[] = [];
  global.fetch = vi.fn((input: RequestInfo | URL) => {
    const url = String(input);
    if (url === '/api/rag/documents') return Promise.resolve(Response.json({ documents }));
    if (url === '/api/rag/health') return Promise.resolve(Response.json({ embeddingConfigured: true }));
    if (url === '/api/rag/config') return Promise.resolve(Response.json({ jiraBaseUrl: null, chatSession: { maxBytes: 65536, maxTurns: 20, idleMinutes: 1440 } }));
    if (url.startsWith('/api/rag/document?')) { const path = new URL(url, 'http://x').searchParams.get('source_path')!; reads.push(path); return Promise.resolve(documentReply(path)); }
    if (url === '/api/rag/chat') return Promise.resolve(new Response(sse(['sources', { sources: chatSources ?? [{ file_id: 'a', source_path: 'docs/a.md', chunk_index: 1, similarity: 0.8, snippet: 's', event_date: null, date_kind: null }, { file_id: 'a', source_path: 'docs/a.md', chunk_index: 9, similarity: 0.5, snippet: 's', event_date: null, date_kind: null }] }], ['token', { text: 'Answer' }], ['done', { finish_reason: 'stop' }]), { headers: { 'content-type': 'text/event-stream' } }));
    return Promise.resolve(Response.json({}));
  }) as typeof fetch;
  return reads;
}
const ready = async (v: ReturnType<typeof render>) => { await waitFor(() => expect(v.container.textContent).toContain('a.md')); };
const ask = async (v: ReturnType<typeof render>) => { fireEvent.change(v.getByPlaceholderText(/Ask a question/), { target: { value: 'what?' } }); fireEvent.submit(v.getByPlaceholderText(/Ask a question/).closest('form')!); await waitFor(() => expect(v.getAllByRole('button', { name: 'a.md' }).length).toBeGreaterThan(0), { timeout: 800 }).catch((e) => { console.log('DBG', (v.getByPlaceholderText(/Ask a question/) as HTMLInputElement).value, (global.fetch as any).mock.calls.map((c: any[]) => String(c[0])).join(',')); throw e; }); };

describe('document link helpers', () => {
  it('round trips awkward paths and only accepts whole chunk numbers (AC-9)', () => {
    for (const path of ['a & b/c#d+e%f g.md', 'plain.md', 'ü/日本.md']) expect(parseDocumentHash(documentHash(path, 3))).toEqual({ path, chunk: 3, badChunk: false });
    expect(documentHash('a.md')).toBe('#doc=a.md');
    expect(documentHash('a.md', -1)).toBe('#doc=a.md');
    expect(documentHash('a.md', 1.5)).toBe('#doc=a.md');
    expect(parseDocumentHash('#doc=a.md&chunk=0')).toMatchObject({ chunk: 0, badChunk: false });
    for (const bad of ['-1', '1.5', 'x', '', '1e3', '99999999999999999999']) expect(parseDocumentHash(`#doc=a.md&chunk=${bad}`)).toEqual({ path: 'a.md', badChunk: true });
    expect(parseDocumentHash('')).toBeNull();
    expect(parseDocumentHash('#doc=')).toBeNull();
    expect(parseDocumentHash('#other=1')).toBeNull();
    expect(parseDocumentHash('#x=1&doc=a.md')).toEqual({ path: 'a.md', badChunk: false });
  });
});

describe('document dialog', () => {
  it('opens from the library with the exact text, header line and a hash, then closes with Escape (AC-7, AC-9, AC-10)', async () => {
    mockApi(() => Response.json(full()));
    const v = render(<App />); await ready(v);
    const opener = v.getByRole('button', { name: 'View a.md' });
    opener.focus(); fireEvent.click(opener);
    const dialog = await v.findByRole('dialog');
    expect(dialog.getAttribute('aria-modal')).toBe('true');
    expect(within(dialog).getByRole('heading', { name: 'a.md' })).toBeTruthy();
    await waitFor(() => expect(dialog.querySelector('pre')?.textContent).toBe(TEXT));
    expect(dialog.querySelector('mark')).toBeNull();
    expect(dialog.textContent).toContain('Tag docs');
    expect(dialog.textContent).toContain('closed 2026-02-03');
    expect(dialog.textContent).toContain('2.0 KB');
    expect(dialog.textContent).toContain('Last changed');
    expect(window.location.hash).toBe('#doc=docs%2Fa.md');
    fireEvent.keyDown(dialog, { key: 'Escape' });
    await waitFor(() => expect(v.queryByRole('dialog')).toBeNull());
    await waitFor(() => expect(window.location.hash).toBe(''));
    expect(document.activeElement).toBe(opener);
  });

  it('renders markup as text, never as HTML (AC-7)', async () => {
    mockApi(() => Response.json(full({ content: '<img src=x onerror=alert(1)><b>hi</b>', chunks: [] })));
    const v = render(<App />); await ready(v);
    fireEvent.click(v.getByRole('button', { name: 'View a.md' }));
    await waitFor(() => expect(document.querySelector('.doc-text')?.textContent).toBe('<img src=x onerror=alert(1)><b>hi</b>'));
    expect(document.querySelector('.doc-text img, .doc-text b')).toBeNull();
  });

  it('a chat source opens its passage with a mark, scrolls to it, and Back closes it (AC-8, AC-10)', async () => {
    const scroll = vi.fn(); Element.prototype.scrollIntoView = scroll;
    mockApi(() => Response.json(full()));
    const v = render(<App />); await ready(v); await ask(v);
    const source = v.getAllByRole('button', { name: 'a.md' })[0];
    expect(source.getAttribute('title')).toBe('docs/a.md');
    expect(source.parentElement!.textContent).toContain('chunk #1');
    source.focus(); fireEvent.click(source);
    const dialog = await v.findByRole('dialog');
    await waitFor(() => expect(dialog.querySelector('mark')?.textContent).toBe(TEXT.slice(12, 36)));
    expect(dialog.querySelector('.doc-text')?.textContent).toBe(TEXT);
    expect(scroll).toHaveBeenCalledWith({ block: 'center' });
    expect(window.location.hash).toBe('#doc=docs%2Fa.md&chunk=1');
    expect(dialog.textContent).not.toContain('no longer in this document');
    window.history.back();
    await waitFor(() => expect(v.queryByRole('dialog')).toBeNull());
    expect(document.activeElement).toBe(source);
  });

  it('opening a second document from the dialog keeps one history entry, so one Back closes it (AC-10)', async () => {
    mockApi(() => Response.json(full()));
    const v = render(<App />); await ready(v); await ask(v);
    fireEvent.click(v.getByRole('button', { name: 'View a.md' }));
    await v.findByRole('dialog');
    fireEvent.click(v.getAllByRole('button', { name: 'a.md' })[0]); // a second open while the dialog is already up
    await waitFor(() => expect(window.location.hash).toBe('#doc=docs%2Fa.md&chunk=1'));
    window.history.back();
    await waitFor(() => expect(v.queryByRole('dialog')).toBeNull());
    expect(window.location.hash).toBe('');
  });

  it('a loaded link opens the dialog on the passage and closes without leaving the app (AC-9, AC-10)', async () => {
    window.history.replaceState(null, '', '/#doc=docs%2Fa.md&chunk=1');
    mockApi(() => Response.json(full()));
    const v = render(<App />);
    const dialog = await v.findByRole('dialog');
    await waitFor(() => expect(dialog.querySelector('mark')).not.toBeNull());
    const length = window.history.length;
    fireEvent.click(within(dialog).getByRole('button', { name: 'Close' }));
    await waitFor(() => expect(v.queryByRole('dialog')).toBeNull());
    expect(window.location.hash).toBe('');
    expect(window.history.length).toBe(length);
    expect(document.activeElement).toBe(v.getByRole('heading', { level: 1 }));
  });

  it('a pasted link in an open tab opens and closes it through hashchange (AC-9)', async () => {
    mockApi(() => Response.json(full()));
    const v = render(<App />); await ready(v);
    window.location.hash = '#doc=docs%2Fa.md';
    await v.findByRole('dialog');
    window.location.hash = '';
    await waitFor(() => expect(v.queryByRole('dialog')).toBeNull());
  });

  it.each(['chunk=9', 'chunk=-1', 'chunk=abc'])('a link with %s opens at the top with the note (AC-9)', async (chunk) => {
    window.history.replaceState(null, '', `/#doc=docs%2Fa.md&${chunk}`);
    mockApi(() => Response.json(full()));
    const v = render(<App />);
    const dialog = await v.findByRole('dialog');
    await waitFor(() => expect(dialog.textContent).toContain('That passage is no longer in this document'));
    expect(dialog.querySelector('mark')).toBeNull();
    expect(dialog.querySelector('.doc-text')?.textContent).toBe(TEXT);
  });

  it('changing a bad chunk link to one with no chunk in an open dialog clears the note (AC-9)', async () => {
    mockApi(() => Response.json(full()));
    const v = render(<App />); await ready(v);
    window.location.hash = '#doc=docs%2Fa.md&chunk=abc';
    const dialog = await v.findByRole('dialog');
    await waitFor(() => expect(dialog.textContent).toContain('That passage is no longer in this document'));
    window.location.hash = '#doc=docs%2Fa.md';
    await waitFor(() => expect(document.querySelector('.doc-note')).toBeNull());
    expect(document.querySelector('.doc-text')?.textContent).toBe(TEXT);
  });

  it('a link without a chunk shows no note (AC-9)', async () => {
    window.history.replaceState(null, '', '/#doc=docs%2Fa.md');
    mockApi(() => Response.json(full()));
    const v = render(<App />);
    await waitFor(() => expect(document.querySelector('.doc-text')).not.toBeNull());
    expect(v.container.ownerDocument.body.textContent).not.toContain('no longer in this document');
  });

  it('a document without text says so, disables Copy text and Download, and the library row says re ingest (AC-4, AC-6, AC-12)', async () => {
    mockApi(() => Response.json({ ...row({ has_text: false }), size_bytes: 10, content: null, chunks: [] }), [row({ has_text: false })]);
    const v = render(<App />); await ready(v);
    expect(v.getByText('Re ingest to view')).toBeTruthy();
    fireEvent.click(v.getByRole('button', { name: 'View a.md' }));
    const dialog = await v.findByRole('dialog');
    await waitFor(() => expect(dialog.textContent).toContain('The text of this document is not stored yet. Re ingest the file to view it.'));
    expect((within(dialog).getByRole('button', { name: /Copy text/ }) as HTMLButtonElement).disabled).toBe(true);
    expect((within(dialog).getByRole('button', { name: /Download/ }) as HTMLButtonElement).disabled).toBe(true);
    expect(dialog.textContent).toContain('Tag docs');
  });

  it('a stored document shows no re ingest note (AC-6)', async () => {
    mockApi(() => Response.json(full()));
    const v = render(<App />); await ready(v);
    expect(v.queryByText('Re ingest to view')).toBeNull();
  });

  it('shows "no longer exists" for a 404 (AC-12)', async () => {
    mockApi(() => Response.json({ error: { code: 'NOT_FOUND', message: 'No document found for path' } }, { status: 404 }));
    const v = render(<App />); await ready(v);
    fireEvent.click(v.getByRole('button', { name: 'View a.md' }));
    expect(await v.findByText('This document no longer exists.')).toBeTruthy();
  });

  it('shows the error with Retry that reads again (AC-12)', async () => {
    let fail = true;
    const reads = mockApi(() => fail ? Response.json({ error: { code: 'REPOSITORY_ERROR', message: 'Database is down' } }, { status: 500 }) : Response.json(full()));
    const v = render(<App />); await ready(v);
    fireEvent.click(v.getByRole('button', { name: 'View a.md' }));
    expect(await v.findByText(/Database is down/)).toBeTruthy();
    fail = false;
    fireEvent.click(v.getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(document.querySelector('.doc-text')?.textContent).toBe(TEXT));
    expect(reads).toHaveLength(2);
  });

  it('shows a loading state, and only the latest open wins (AC-12)', async () => {
    const gates = new Map<string, (r: Response) => void>();
    mockApi((path) => new Promise<Response>((resolve) => gates.set(path, resolve)), [row(), row({ file_id: 'b', source_path: 'b.md', source_name: 'b.md' })]);
    const v = render(<App />); await waitFor(() => expect(v.container.textContent).toContain('b.md'));
    fireEvent.click(v.getByRole('button', { name: 'View a.md' }));
    expect((await v.findByRole('dialog')).textContent).toContain('Loading');
    fireEvent.click(within(v.getByRole('dialog')).getByRole('button', { name: 'Close' }));
    await waitFor(() => expect(v.queryByRole('dialog')).toBeNull());
    await waitFor(() => expect(window.location.hash).toBe('')); // the Back that Close started has finished
    fireEvent.click(v.getByRole('button', { name: 'View b.md' }));
    await v.findByRole('dialog');
    gates.get('b.md')!(Response.json(full({ source_path: 'b.md', source_name: 'b.md', content: 'B text', chunks: [] })));
    await waitFor(() => expect(document.querySelector('.doc-text')?.textContent).toBe('B text'));
    gates.get('docs/a.md')!(Response.json(full({ content: 'A text', chunks: [] })));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(document.querySelector('.doc-text')?.textContent).toBe('B text');
  });

  it('copies the text and the link, downloads the file, and reports a clipboard failure (AC-9, AC-11)', async () => {
    mockApi(() => Response.json(full()));
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    const createObjectURL = vi.fn(() => 'blob:x'); const revoke = vi.fn();
    Object.assign(URL, { createObjectURL, revokeObjectURL: revoke });
    const clicked: string[] = [];
    vi.spyOn(window.HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) { clicked.push(this.download); });
    const v = render(<App />); await ready(v);
    fireEvent.click(v.getByRole('button', { name: 'View a.md' }));
    const dialog = await v.findByRole('dialog');
    await waitFor(() => expect(within(dialog).getByRole('button', { name: /Copy text/ })).toHaveProperty('disabled', false));
    fireEvent.click(within(dialog).getByRole('button', { name: /Copy text/ }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(TEXT));
    fireEvent.click(within(dialog).getByRole('button', { name: /Copy link/ }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith('http://localhost/#doc=docs%2Fa.md'));
    fireEvent.click(within(dialog).getByRole('button', { name: /Download/ }));
    expect(clicked).toEqual(['a.md']);
    expect((createObjectURL.mock.calls[0] as unknown as [Blob])[0].type).toBe('text/plain');
    writeText.mockRejectedValue(new Error('denied'));
    fireEvent.click(within(dialog).getByRole('button', { name: /Copy text/ }));
    await waitFor(() => expect(within(dialog).getByRole('status').textContent).toContain('Could not copy'));
    expect(dialog.querySelector('.doc-text')?.textContent).toBe(TEXT);
  });

  it('closes when the dark backdrop is pressed, but not when the dialog itself is (AC-10)', async () => {
    mockApi(() => Response.json(full()));
    const v = render(<App />); await ready(v);
    fireEvent.click(v.getByRole('button', { name: 'View a.md' }));
    const dialog = await v.findByRole('dialog');
    fireEvent.mouseDown(dialog);
    expect(v.queryByRole('dialog')).not.toBeNull();
    fireEvent.mouseDown(dialog.parentElement!);
    await waitFor(() => expect(v.queryByRole('dialog')).toBeNull());
  });

  it('shows a size under 1 KB in bytes and the no date, no tag wording (AC-7)', async () => {
    mockApi(() => Response.json(full({ size_bytes: 512, tag: null, event_date: null, date_kind: null })));
    const v = render(<App />); await ready(v);
    fireEvent.click(v.getByRole('button', { name: 'View a.md' }));
    const dialog = await v.findByRole('dialog');
    await waitFor(() => expect(dialog.textContent).toContain('No tag · no date · 512 bytes'));
  });

  it('a source with no usable chunk number opens the document with no chunk and no note (AC-8)', async () => {
    mockApi(() => Response.json(full()), [row()], [{ file_id: 'a', source_path: 'docs/a.md', similarity: 0.5, snippet: 's' }, { file_id: 'a', source_path: 'docs/a.md', chunk_index: -1, similarity: 0.4, snippet: 's' }]);
    const v = render(<App />); await ready(v); await ask(v);
    for (const index of [0, 1]) {
      fireEvent.click(v.getAllByRole('button', { name: 'a.md' })[index]);
      const dialog = await v.findByRole('dialog');
      await waitFor(() => expect(dialog.querySelector('.doc-text')).not.toBeNull());
      expect(dialog.querySelector('.doc-note')).toBeNull();
      expect(window.location.hash).toBe('#doc=docs%2Fa.md');
      fireEvent.click(within(dialog).getByRole('button', { name: 'Close' }));
      await waitFor(() => expect(window.location.hash).toBe(''));
    }
  });

  it('keeps Tab inside the dialog (AC-10)', async () => {
    mockApi(() => Response.json(full()));
    const v = render(<App />); await ready(v);
    fireEvent.click(v.getByRole('button', { name: 'View a.md' }));
    const dialog = await v.findByRole('dialog');
    await waitFor(() => expect(dialog.querySelector('.doc-text')).not.toBeNull());
    expect(dialog.contains(document.activeElement)).toBe(true);
    const buttons = within(dialog).getAllByRole('button').filter((b) => !(b as HTMLButtonElement).disabled);
    buttons[buttons.length - 1].focus();
    fireEvent.keyDown(dialog, { key: 'Tab' });
    expect(document.activeElement).toBe(buttons[0]);
    fireEvent.keyDown(dialog, { key: 'Tab', shiftKey: true });
    expect(document.activeElement).toBe(buttons[buttons.length - 1]);
  });
});
