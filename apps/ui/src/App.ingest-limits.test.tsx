import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { JSDOM } from 'jsdom';
import App from './App.js';

beforeAll(() => {
  const dom = new JSDOM('<!doctype html><html><body></body></html>');
  Object.assign(globalThis, { window: dom.window, document: dom.window.document, Element: dom.window.Element, HTMLElement: dom.window.HTMLElement });
  Object.defineProperty(globalThis, 'navigator', { value: dom.window.navigator, configurable: true });
  Element.prototype.scrollIntoView = vi.fn();
});

afterEach(async () => {
  const { cleanup } = await import('@testing-library/react');
  cleanup();
  vi.restoreAllMocks();
  document.body.innerHTML = '';
});

const frame = (event: string, data: object) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
const pick = (name: string, content = `content of ${name}`) => ({ name, text: async () => content });
const okStream = (names: string[]) => new Response(
  names.map((name, index) => frame('file_start', { source_path: name, index, total_files: names.length }) + frame('file_done', { source_path: name, chunk_count: 1 })).join('')
  + frame('done', { succeeded: [], failed: [], has_failures: false }),
);

/** Each ingest request is answered by the next handler; the bodies sent are kept for the assertions. */
function mockApi(handlers: (() => Response | Promise<Response>)[]) {
  const bodies: { files: { source_path: string }[] }[] = [];
  let call = 0;
  global.fetch = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url === '/api/rag/ingest/stream') { bodies.push(JSON.parse(String(init?.body))); return Promise.resolve(handlers[call++]!()); }
    if (url === '/api/rag/documents') return Promise.resolve(Response.json({ documents: [] }));
    return Promise.resolve(Response.json({ embeddingConfigured: true }));
  }) as typeof fetch;
  return { bodies };
}

async function start(files: ReturnType<typeof pick>[]) {
  const { fireEvent, render, waitFor } = await import('@testing-library/react');
  const view = render(<App />);
  const upload = () => fireEvent.change(view.container.querySelector('input[type=file]')!, { target: { files } });
  const status = () => view.container.querySelector('[role=status]')!.textContent ?? '';
  const done = () => waitFor(() => expect((view.container.querySelector('input[type=file]') as HTMLInputElement).disabled).toBe(false));
  return { view, upload, waitFor, status, done };
}

describe('ingest size limits in the UI', () => {
  it('shows the limits hint', async () => {
    mockApi([]);
    const { view } = await start([]);
    expect(view.container.textContent).toContain('Up to 1 MiB and 2,000 chunks per file. Large selections are sent in parts.');
  });

  it('fails an oversized file without sending it, keeps it out of Retry failed, and sends the rest', async () => {
    const api = mockApi([() => okStream(['ok.md'])]);
    const { view, upload, waitFor, status, done } = await start([pick('big.md', 'a'.repeat(1_048_577)), pick('ok.md')]);
    upload();
    await waitFor(() => expect(view.container.textContent).toContain('File is 1.1 MiB; the limit is 1 MiB per file.'));
    await done();
    expect(api.bodies).toHaveLength(1);
    expect(api.bodies[0]!.files.map((f) => f.source_path)).toEqual(['ok.md']);
    expect(view.container.textContent).not.toContain('Retry failed');
    expect(status()).toContain('1 saved, 1 failed');
  });

  it('joins every check failure in one announcement and sends nothing when all fail', async () => {
    const api = mockApi([]);
    const { upload, waitFor, status, done } = await start([pick('a.md', 'a'.repeat(1_048_577)), pick('b.md', 'b'.repeat(1_048_577))]);
    upload();
    await waitFor(() => expect(status()).toContain('0 saved, 2 failed'));
    expect(status()).toContain('a.md: failed.');
    expect(status()).toContain('b.md: failed.');
    await done();
    expect(api.bodies).toHaveLength(0);
  });

  it('sends 60 small files as two requests in order and announces one summary', async () => {
    const names = Array.from({ length: 60 }, (_, i) => `f${String(i).padStart(2, '0')}.md`);
    const api = mockApi([() => okStream(names.slice(0, 50)), () => okStream(names.slice(50))]);
    const { view, upload, waitFor, status, done } = await start(names.map((n) => pick(n)));
    upload();
    await waitFor(() => expect(status()).toContain('60 saved, 0 failed'));
    await done();
    expect(api.bodies.map((b) => b.files.length)).toEqual([50, 10]);
    expect(api.bodies[1]!.files[0]!.source_path).toBe('f50.md');
    expect(view.container.querySelectorAll('[data-status=saved]')).toHaveLength(60);
  });

  it('stops after a 503 on the first part: that part is retryable, unsent files say so and are retryable', async () => {
    const names = Array.from({ length: 51 }, (_, i) => `f${i}.md`);
    const api = mockApi([() => Response.json({ error: { code: 'INTERNAL_ERROR', message: 'Busy' } }, { status: 503 }), () => okStream(['f50.md'])]);
    const { view, upload, waitFor, status, done } = await start(names.map((n) => pick(n)));
    upload();
    await waitFor(() => expect(status()).toContain('0 saved, 51 failed'));
    await done();
    expect(api.bodies).toHaveLength(1);
    const rows = [...view.container.querySelectorAll('.upload-row')];
    expect(rows[0]!.textContent).toContain('Busy');
    expect(rows[50]!.textContent).toContain('Not sent: an earlier part failed.');
    expect(rows.every((row) => row.textContent!.includes('Retry may help'))).toBe(true);
  });

  it('shows "Request too large for the server." for a 413 with no JSON body, not retryable, with unsent rows retryable', async () => {
    const names = Array.from({ length: 51 }, (_, i) => `f${i}.md`);
    mockApi([() => new Response('<html>413</html>', { status: 413 })]);
    const { view, upload, waitFor, done } = await start(names.map((n) => pick(n)));
    upload();
    await waitFor(() => expect(view.container.textContent).toContain('Request too large for the server.'));
    await done();
    const rows = [...view.container.querySelectorAll('.upload-row')];
    expect(rows[0]!.textContent).not.toContain('Retry may help');
    expect(rows[50]!.textContent).toContain('Retry may help');
  });

  it('treats a lost connection as retryable', async () => {
    mockApi([() => { throw new TypeError('network'); }]);
    const { view, upload, waitFor, done } = await start([pick('a.md')]);
    upload();
    await waitFor(() => expect(view.container.textContent).toContain('connection lost'));
    await done();
    expect(view.container.textContent).toContain('Retry may help');
  });

  it('sends no further part and announces no summary after leaving the page', async () => {
    const names = Array.from({ length: 51 }, (_, i) => `f${i}.md`);
    let release!: () => void;
    const api = mockApi([() => new Promise<Response>((resolve) => { release = () => resolve(okStream(names.slice(0, 50))); }), () => okStream(['f50.md'])]);
    const { view, upload, waitFor } = await start(names.map((n) => pick(n)));
    upload();
    await waitFor(() => expect(api.bodies).toHaveLength(1));
    view.unmount();
    release();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(api.bodies).toHaveLength(1);
  });

  it('treats a server error event as retryable', async () => {
    mockApi([() => new Response(frame('file_start', { source_path: 'a.md', index: 0, total_files: 1 }) + frame('error', { code: 'INTERNAL_ERROR', message: 'Server stopped' }))]);
    const { view, upload, waitFor, done } = await start([pick('a.md')]);
    upload();
    await waitFor(() => expect(view.container.textContent).toContain('Server stopped'));
    await done();
    expect(view.container.textContent).toContain('Retry may help');
  });

  it('Retry failed sends only the retryable files and counts only those in the summary', async () => {
    const api = mockApi([
      () => new Response(frame('file_start', { source_path: 'a.md', index: 0, total_files: 2 }) + frame('file_done', { source_path: 'a.md', chunk_count: 1 })
        + frame('file_start', { source_path: 'b.md', index: 1, total_files: 2 }) + frame('file_failed', { source_path: 'b.md', error: 'Rate limited', code: 'EMBEDDING_PROVIDER_ERROR', stage: 'embed', retryable: true })
        + frame('done', { succeeded: [], failed: [], has_failures: true })),
      () => okStream(['b.md']),
    ]);
    const { view, upload, waitFor, status, done } = await start([pick('a.md'), pick('b.md'), pick('big.md', 'a'.repeat(1_048_577))]);
    upload();
    await waitFor(() => expect(status()).toContain('1 saved, 2 failed'));
    await done();
    const retry = [...view.container.querySelectorAll('button')].find((b) => b.textContent === 'Retry failed')!;
    (await import('@testing-library/react')).fireEvent.click(retry);
    await waitFor(() => expect(status()).toContain('1 saved, 0 failed'));
    expect(api.bodies[1]!.files.map((f) => f.source_path)).toEqual(['b.md']);
  });
});
