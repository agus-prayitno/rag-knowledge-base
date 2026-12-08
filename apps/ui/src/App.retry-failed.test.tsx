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
const pick = (name: string) => ({ name, text: async () => `content of ${name}` });

interface Sent { files: Array<{ source_path: string; event_date?: string; date_kind?: string | null }> }

function mockApi(responses: Array<() => Response>) {
  const sent: Sent[] = [];
  global.fetch = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url === '/api/rag/ingest/stream') {
      sent.push(JSON.parse(String(init?.body)) as Sent);
      return Promise.resolve(responses[sent.length - 1]!());
    }
    if (url === '/api/rag/documents') return Promise.resolve(Response.json({ documents: [] }));
    return Promise.resolve(Response.json({ embeddingConfigured: true }));
  }) as typeof fetch;
  return sent;
}

describe('Retry failed (AC-16)', () => {
  it('resends only the retryable failure, with the same date and kind', async () => {
    const sent = mockApi([
      () => new Response(
        frame('file_start', { source_path: 'ok.md', index: 0, total_files: 3 })
        + frame('file_done', { source_path: 'ok.md', chunk_count: 2 })
        + frame('file_start', { source_path: 'slow.md', index: 1, total_files: 3 })
        + frame('file_failed', { source_path: 'slow.md', error: 'rate limited', code: 'EMBEDDING_PROVIDER_ERROR', stage: 'embed', retryable: true })
        + frame('file_start', { source_path: 'bad.md', index: 2, total_files: 3 })
        + frame('file_failed', { source_path: 'bad.md', error: 'empty', code: 'VALIDATION_ERROR', stage: 'validate', retryable: false })
        + frame('done', { succeeded: [], failed: [], has_failures: true }),
      ),
      () => new Response(
        frame('file_start', { source_path: 'slow.md', index: 0, total_files: 1 })
        + frame('file_done', { source_path: 'slow.md', chunk_count: 4 })
        + frame('done', { succeeded: [], failed: [], has_failures: false }),
      ),
    ]);
    const { fireEvent, render, waitFor } = await import('@testing-library/react');
    const view = render(<App />);
    fireEvent.change(view.getByLabelText('Upload date'), { target: { value: '2026-03-04' } });
    fireEvent.change(view.getByLabelText('Upload date kind'), { target: { value: 'closed' } });
    fireEvent.change(view.container.querySelector('input[type=file]')!, { target: { files: ['ok.md', 'slow.md', 'bad.md'].map(pick) } });

    const button = await view.findByRole('button', { name: 'Retry failed' });
    await waitFor(() => expect((button as HTMLButtonElement).disabled).toBe(false));
    // The date picker changing afterwards must not change what the retry sends.
    fireEvent.change(view.getByLabelText('Upload date'), { target: { value: '2030-01-01' } });
    fireEvent.click(button);

    await waitFor(() => expect(sent).toHaveLength(2));
    expect(sent[1]!.files.map((file) => file.source_path)).toEqual(['slow.md']);
    expect(sent[1]!.files[0]).toMatchObject({ event_date: '2026-03-04', date_kind: 'closed' });
    await waitFor(() => expect(view.container.textContent).toContain('Saved (4 chunks)'));
    expect(view.queryByRole('button', { name: 'Retry failed' })).toBeNull();
  });

  it('includes a file whose row says connection lost, and the button cannot be used while that upload runs', async () => {
    let release!: () => void;
    const hold = new ReadableStream<Uint8Array>({ start(controller) { release = () => controller.close(); } });
    const sent = mockApi([
      () => new Response(frame('file_start', { source_path: 'a.md', index: 0, total_files: 1 })), // ends before done
      () => new Response(hold),
    ]);
    const { fireEvent, render, waitFor } = await import('@testing-library/react');
    const view = render(<App />);
    fireEvent.change(view.container.querySelector('input[type=file]')!, { target: { files: [pick('a.md')] } });
    const button = await view.findByRole('button', { name: 'Retry failed' });
    await waitFor(() => expect((button as HTMLButtonElement).disabled).toBe(false));
    expect(view.container.textContent).toContain('connection lost');
    expect(sent[0]!.files[0]).not.toHaveProperty('event_date');

    fireEvent.click(button);
    await waitFor(() => expect(sent).toHaveLength(2));
    expect(sent[1]!.files.map((file) => file.source_path)).toEqual(['a.md']);
    // The rows are replaced by the new upload, so there is nothing to click until it ends.
    await waitFor(() => expect(view.container.textContent).toContain('Waiting'));
    expect(view.queryByRole('button', { name: 'Retry failed' })).toBeNull();
    release();
  });

  it('shows no button when every failure is not retryable', async () => {
    mockApi([() => new Response(
      frame('file_start', { source_path: 'a.md', index: 0, total_files: 1 })
      + frame('file_failed', { source_path: 'a.md', error: 'empty', code: 'VALIDATION_ERROR', stage: 'validate', retryable: false })
      + frame('done', { succeeded: [], failed: [], has_failures: true }),
    )]);
    const { fireEvent, render, waitFor } = await import('@testing-library/react');
    const view = render(<App />);
    fireEvent.change(view.container.querySelector('input[type=file]')!, { target: { files: [pick('a.md')] } });
    await waitFor(() => expect(view.container.textContent).toContain('Failed: empty'));
    expect(view.queryByRole('button', { name: 'Retry failed' })).toBeNull();
  });
});
