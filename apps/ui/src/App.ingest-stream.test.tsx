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
const encoder = new TextEncoder();
const pick = (name: string) => ({ name, text: async () => `content of ${name}` });

/** A stream the test feeds by hand, so it can look at the page between chunks. */
function liveStream() {
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const body = new ReadableStream<Uint8Array>({ start(c) { controller = c; } });
  return { body, push: (text: string) => controller.enqueue(encoder.encode(text)), close: () => controller.close() };
}

function mockApi(ingest: () => Response | Promise<Response>) {
  const urls: string[] = [];
  let documentCalls = 0;
  global.fetch = vi.fn((input: RequestInfo | URL) => {
    const url = String(input);
    urls.push(url);
    if (url === '/api/rag/ingest/stream') return Promise.resolve(ingest());
    if (url === '/api/rag/documents') { documentCalls += 1; return Promise.resolve(Response.json({ documents: [] })); }
    return Promise.resolve(Response.json({ embeddingConfigured: true }));
  }) as typeof fetch;
  return { urls, documentCalls: () => documentCalls };
}

async function start(names: string[]) {
  const { fireEvent, render, waitFor, within } = await import('@testing-library/react');
  const view = render(<App />);
  const upload = () => fireEvent.change(view.container.querySelector('input[type=file]')!, { target: { files: names.map(pick) } });
  return { view, upload, waitFor, within };
}

describe('streamed upload rows', () => {
  it('shows each file moving from Waiting to Preparing, Embedding x / n, Saving and Saved, with a progress bar', async () => {
    const stream = liveStream();
    const api = mockApi(() => new Response(stream.body));
    const { view, upload, waitFor } = await start(['big.md', 'next.md']);
    upload();

    await waitFor(() => expect(view.container.textContent).toContain('Waiting'));
    await waitFor(() => expect(api.urls).toContain('/api/rag/ingest/stream')); // same origin, relative URL
    stream.push(frame('file_start', { source_path: 'big.md', index: 0, total_files: 2 }));
    await waitFor(() => expect(view.container.textContent).toContain('Preparing'));
    stream.push(frame('progress', { source_path: 'big.md', chunks_total: 110, chunks_ready: 50, chunks_reused: 0 }));
    await waitFor(() => expect(view.container.textContent).toContain('Embedding 50 / 110'));
    const bar = view.getByLabelText('Embedding big.md') as HTMLProgressElement;
    expect([bar.value, bar.max]).toEqual([50, 110]);
    stream.push(frame('progress', { source_path: 'big.md', chunks_total: 110, chunks_ready: 110, chunks_reused: 0 }));
    await waitFor(() => expect(view.container.textContent).toContain('Saving'));
    stream.push(frame('file_done', { source_path: 'big.md', chunk_count: 110 }));
    await waitFor(() => expect(view.container.textContent).toContain('Saved (110 chunks)'));
    expect(view.container.textContent).toContain('Waiting'); // next.md has not started

    stream.push(frame('done', { succeeded: [], failed: [], has_failures: false }));
    stream.close();
    await waitFor(() => expect((view.container.querySelector('input[type=file]') as HTMLInputElement).disabled).toBe(false));
  });

  it('reads frames split across chunks and written with CRLF', async () => {
    const stream = liveStream();
    mockApi(() => new Response(stream.body));
    const { view, upload, waitFor } = await start(['a.md']);
    upload();
    await waitFor(() => expect(view.container.textContent).toContain('Waiting'));
    const text = frame('file_start', { source_path: 'a.md', index: 0, total_files: 1 }).replace(/\n/g, '\r\n');
    stream.push(text.slice(0, 10));
    stream.push(text.slice(10, text.length - 2)); // ends between "\r\n" and the final "\r\n"
    stream.push(text.slice(text.length - 2));
    await waitFor(() => expect(view.container.textContent).toContain('Preparing'));
    stream.push(frame('done', { succeeded: [], failed: [], has_failures: false }));
    stream.close();
  });

  it('shows the reason and "Retry may help" for a failed file, announces it, and refreshes the list at the end', async () => {
    const api = mockApi(() => new Response(
      frame('file_start', { source_path: 'a.md', index: 0, total_files: 1 })
      + frame('file_failed', { source_path: 'a.md', error: 'Embedding provider rate limited the request', code: 'EMBEDDING_PROVIDER_ERROR', stage: 'embed', retryable: true, attempts: 2 })
      + frame('done', { succeeded: [], failed: [{ source_path: 'a.md' }], has_failures: true }),
    ));
    const { view, upload, waitFor } = await start(['a.md']);
    await waitFor(() => expect(api.documentCalls()).toBe(1));
    upload();
    await waitFor(() => expect(view.container.textContent).toContain('Failed: Embedding provider rate limited the request'));
    expect(view.container.textContent).toContain('Retry may help');
    expect(view.container.querySelector('[role=status]')!.textContent).toContain('a.md: failed');
    await waitFor(() => expect(api.documentCalls()).toBe(2));
  });

  it('announces a saved file in the status region with its chunk count (AC-15)', async () => {
    mockApi(() => new Response(
      frame('file_start', { source_path: 'a.md', index: 0, total_files: 1 })
      + frame('file_done', { source_path: 'a.md', chunk_count: 3 })
      + frame('done', { succeeded: [{ source_path: 'a.md' }], failed: [], has_failures: false }),
    ));
    const { view, upload, waitFor } = await start(['a.md']);
    upload();
    await waitFor(() => expect(view.container.querySelector('[role=status]')!.textContent).toContain('a.md: saved, 3 chunks'));
  });

  it('does not offer "Retry may help" for a failure that is not retryable', async () => {
    mockApi(() => new Response(
      frame('file_start', { source_path: 'a.md', index: 0, total_files: 1 })
      + frame('file_failed', { source_path: 'a.md', error: 'content must be non-empty string', code: 'VALIDATION_ERROR', stage: 'validate', retryable: false })
      + frame('done', { succeeded: [], failed: [], has_failures: true }),
    ));
    const { view, upload, waitFor } = await start(['a.md']);
    upload();
    await waitFor(() => expect(view.container.textContent).toContain('Failed: content must be non-empty string'));
    expect(view.container.textContent).not.toContain('Retry may help');
  });

  it('marks unfinished rows "connection lost" when the stream ends before done, keeps finished ones, and still refreshes', async () => {
    const api = mockApi(() => new Response(
      frame('file_start', { source_path: 'a.md', index: 0, total_files: 2 })
      + frame('file_done', { source_path: 'a.md', chunk_count: 3 })
      + frame('file_start', { source_path: 'b.md', index: 1, total_files: 2 }),
    ));
    const { view, upload, waitFor } = await start(['a.md', 'b.md']);
    await waitFor(() => expect(api.documentCalls()).toBe(1));
    upload();
    await waitFor(() => expect(view.container.textContent).toContain('Failed: connection lost'));
    expect(view.container.textContent).toContain('Saved (3 chunks)');
    expect(view.container.textContent).toContain('Retry may help');
    await waitFor(() => expect(api.documentCalls()).toBe(2));
  });

  it('shows "connection lost" when reading the stream throws, and keeps finished rows', async () => {
    const encoder = new TextEncoder();
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode(frame('file_start', { source_path: 'a.md', index: 0, total_files: 2 }) + frame('file_done', { source_path: 'a.md', chunk_count: 3 })));
      },
      pull(controller) { controller.error(new TypeError('network error')); },
    });
    mockApi(() => new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } }));
    const { view, upload, waitFor } = await start(['a.md', 'b.md']);
    upload();
    await waitFor(() => expect(view.container.textContent).toContain('Failed: connection lost'));
    expect(view.container.textContent).not.toContain('network error');
    expect(view.container.textContent).toContain('Saved (3 chunks)');
    expect(view.container.textContent).toContain('Retry may help');
  });

  it('keeps the message of a server error event and does not call it a lost connection', async () => {
    mockApi(() => new Response(
      frame('file_start', { source_path: 'a.md', index: 0, total_files: 2 })
      + frame('error', { code: 'INTERNAL_ERROR', message: 'Ingest failed unexpectedly' }),
    ));
    const { view, upload, waitFor } = await start(['a.md', 'b.md']);
    upload();
    await waitFor(() => expect(view.container.textContent).toContain('Failed: Ingest failed unexpectedly'));
    expect(view.container.textContent).not.toContain('connection lost');
  });

  it('shows a request error (HTTP 400) without offering a retry', async () => {
    mockApi(() => Response.json({ error: { code: 'VALIDATION_ERROR', message: 'body must NOT have fewer than 1 items' } }, { status: 400 }));
    const { view, upload, waitFor } = await start(['a.md']);
    upload();
    await waitFor(() => expect(view.container.textContent).toContain('Failed: body must NOT have fewer than 1 items'));
    expect(view.container.textContent).not.toContain('Retry may help');
  });

  it('aborts the running upload when the page is left, and does not refresh the list afterwards', async () => {
    const stream = liveStream();
    let signal: AbortSignal | undefined;
    let documentCalls = 0;
    global.fetch = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === '/api/rag/ingest/stream') { signal = init?.signal ?? undefined; return Promise.resolve(new Response(stream.body)); }
      if (url === '/api/rag/documents') documentCalls += 1;
      return Promise.resolve(Response.json(url === '/api/rag/documents' ? { documents: [] } : { embeddingConfigured: true }));
    }) as typeof fetch;
    const { view, upload, waitFor } = await start(['a.md']);
    await waitFor(() => expect(documentCalls).toBe(1));
    upload();
    await waitFor(() => expect(signal).toBeDefined());
    view.unmount();
    expect(signal!.aborted).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(documentCalls).toBe(1);
  });
});

describe('streamed upload waits', () => {
  const progress = (ready: number) => frame('progress', { source_path: 'big.md', chunks_total: 110, chunks_ready: ready, chunks_reused: 0 });

  it('shows the retry wait with the highest attempt seen, and the next progress brings the count back', async () => {
    const stream = liveStream();
    mockApi(() => new Response(stream.body));
    const { view, upload, waitFor } = await start(['big.md']);
    upload();
    await waitFor(() => expect(view.container.textContent).toContain('Waiting'));
    stream.push(frame('file_start', { source_path: 'big.md', index: 0, total_files: 1 }) + progress(0));
    await waitFor(() => expect(view.container.textContent).toContain('Embedding 0 / 110'));

    stream.push(frame('retry', { source_path: 'big.md', group: 0, attempt: 2, max_attempts: 4, wait_ms: 3200, cause: 'rate_limited' }));
    await waitFor(() => expect(view.container.textContent).toContain('Retrying, waiting 4s (attempt 2 of 4)'));
    // A different group on its first retry does not lower the attempt shown.
    stream.push(frame('retry', { source_path: 'big.md', group: 1, attempt: 1, max_attempts: 4, wait_ms: 1000, cause: 'server' }));
    await waitFor(() => expect(view.container.textContent).toContain('Retrying, waiting 1s (attempt 2 of 4)'));
    expect(view.getByLabelText('Embedding big.md')).toBeTruthy(); // the bar stays while waiting

    stream.push(progress(30));
    await waitFor(() => expect(view.container.textContent).toContain('Embedding 30 / 110'));
    expect(view.container.textContent).not.toContain('Retrying');
    stream.push(frame('retry', { source_path: 'big.md', group: 0, attempt: 1, max_attempts: 4, wait_ms: 1000, cause: 'timeout' }));
    await waitFor(() => expect(view.container.textContent).toContain('(attempt 1 of 4)'));
    stream.close();
  });

  it('shows the quota wait in whole seconds, and the later of a retry and a quota wait wins', async () => {
    const stream = liveStream();
    mockApi(() => new Response(stream.body));
    const { view, upload, waitFor } = await start(['big.md']);
    upload();
    await waitFor(() => expect(view.container.textContent).toContain('Waiting'));
    stream.push(frame('file_start', { source_path: 'big.md', index: 0, total_files: 1 }) + progress(0));
    stream.push(frame('quota_wait', { source_path: 'big.md', group: 3, wait_ms: 40100 }));
    await waitFor(() => expect(view.container.textContent).toContain('Waiting for quota, about 41s'));
    stream.push(frame('retry', { source_path: 'big.md', group: 0, attempt: 1, max_attempts: 4, wait_ms: 2000, cause: 'rate_limited' }));
    await waitFor(() => expect(view.container.textContent).toContain('Retrying, waiting 2s (attempt 1 of 4)'));
    stream.push(frame('quota_wait', { source_path: 'big.md', group: 3, wait_ms: 9000 }));
    await waitFor(() => expect(view.container.textContent).toContain('Waiting for quota, about 9s'));
    stream.push(progress(30));
    await waitFor(() => expect((view.getByLabelText('Embedding big.md') as HTMLProgressElement).value).toBe(30));
    expect(view.container.textContent).toContain('Waiting for quota, about');
    stream.close();
  });

  // The real stream sends `quota_wait` for a late group before the earlier groups report progress.
  it('keeps the quota wait after a progress event while the wait has not passed', async () => {
    const stream = liveStream();
    mockApi(() => new Response(stream.body));
    const { view, upload, waitFor } = await start(['big.md']);
    upload();
    await waitFor(() => expect(view.container.textContent).toContain('Waiting'));
    stream.push(frame('file_start', { source_path: 'big.md', index: 0, total_files: 1 }) + progress(0));
    stream.push(frame('quota_wait', { source_path: 'big.md', group: 3, wait_ms: 60000 }));
    stream.push(progress(30) + progress(90));
    await waitFor(() => expect(view.container.textContent).toMatch(/Waiting for quota, about (60|59)s/));
    expect((view.getByLabelText('Embedding big.md') as HTMLProgressElement).value).toBe(90);
    stream.close();
  });

  it('goes back to Embedding x / n once the quota wait has passed, and a retry wait still ends at the next progress', async () => {
    const stream = liveStream();
    mockApi(() => new Response(stream.body));
    const { view, upload, waitFor } = await start(['big.md']);
    upload();
    await waitFor(() => expect(view.container.textContent).toContain('Waiting'));
    stream.push(frame('file_start', { source_path: 'big.md', index: 0, total_files: 1 }) + progress(0));
    stream.push(frame('quota_wait', { source_path: 'big.md', group: 3, wait_ms: 1200 }));
    await waitFor(() => expect(view.container.textContent).toContain('Waiting for quota'));
    await waitFor(() => expect(view.container.textContent).toContain('Embedding 0 / 110'), { timeout: 4000 });
    stream.push(frame('retry', { source_path: 'big.md', group: 0, attempt: 1, max_attempts: 4, wait_ms: 30000, cause: 'rate_limited' }));
    await waitFor(() => expect(view.container.textContent).toContain('Retrying, waiting 30s'));
    stream.push(progress(30));
    await waitFor(() => expect(view.container.textContent).toContain('Embedding 30 / 110'));
    stream.close();
  });
});
