import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { JSDOM } from 'jsdom';
import App from './App.js';

beforeAll(() => {
  const dom = new JSDOM('<!doctype html><html><body></body></html>');
  Object.assign(globalThis, { window: dom.window, document: dom.window.document, Element: dom.window.Element, HTMLElement: dom.window.HTMLElement });
  Object.defineProperty(globalThis, 'navigator', { value: dom.window.navigator, configurable: true });
  Element.prototype.scrollIntoView = vi.fn();
});
afterEach(async () => { const { cleanup } = await import('@testing-library/react'); cleanup(); vi.restoreAllMocks(); document.body.innerHTML = ''; });

const sse = (...events: Array<[string, object]>) => events.map(([name, data]) => `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`).join('');
const refused = (code: string, seconds: number | null, headerSeconds?: number) => () => new Response(
  JSON.stringify({ error: { code, message: 'refused', ...(seconds === null ? {} : { retry_after_seconds: seconds }) } }),
  { status: 429, headers: { 'content-type': 'application/json', ...(headerSeconds === undefined ? {} : { 'retry-after': String(headerSeconds) }) } },
);
const answer = (text: string) => () => new Response(sse(['sources', { sources: [] }], ['token', { text }], ['done', { finish_reason: 'stop' }]));
const okIngest = (name: string) => () => new Response(sse(['file_start', { source_path: name, index: 0, total_files: 1 }], ['file_done', { source_path: name, chunk_count: 1 }], ['done', { succeeded: [], failed: [], has_failures: false }]));

function mockApi(route: '/api/rag/chat' | '/api/rag/ingest/stream', answers: Array<() => Response>) {
  const bodies: Array<{ question?: string; session?: unknown }> = [];
  const signals: Array<AbortSignal | undefined> = [];
  global.fetch = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url === route) { bodies.push(JSON.parse(String(init?.body))); signals.push(init?.signal ?? undefined); return Promise.resolve(answers[Math.min(bodies.length - 1, answers.length - 1)]!()); }
    if (url === '/api/rag/documents') return Promise.resolve(Response.json({ documents: [] }));
    if (url === '/api/rag/config') return Promise.resolve(Response.json({ jiraBaseUrl: null }));
    return Promise.resolve(Response.json({}));
  }) as typeof fetch;
  return { bodies, signals };
}

describe('chat refused with 429', () => {
  async function setup() {
    const testing = await import('@testing-library/react');
    const view = testing.render(<App />);
    const input = () => view.getByPlaceholderText('Ask a question about your documents...') as HTMLInputElement;
    const ask = (text: string) => { testing.fireEvent.change(input(), { target: { value: text } }); testing.fireEvent.submit(input().closest('form')!); };
    return { ...testing, view, input, ask };
  }

  it.each(['RATE_LIMITED', 'TOO_MANY_STREAMS'])('shows the busy message for %s, returns the question to an empty box, and keeps it out of memory', async (code) => {
    const api = mockApi('/api/rag/chat', [refused(code, 7), answer('fine')]);
    const { view, input, ask, waitFor } = await setup();
    ask('what changed?');
    await waitFor(() => expect(view.getByText('The server is busy. Try again in 7 seconds.')).toBeTruthy());
    expect(view.queryByText(/Sorry, I could not answer/)).toBeNull();
    expect(view.queryByText(/knowledge base failed/)).toBeNull();
    expect(input().value).toBe('what changed?');
    ask('what changed?');
    await waitFor(() => expect(view.getByText('fine')).toBeTruthy());
    expect(api.bodies[1]).not.toHaveProperty('session'); // the refused turn did not join memory
  });

  it('leaves text typed while the request was in flight alone, and reads the Retry-After header when the body has no hint', async () => {
    let finish!: () => void;
    const held = new Promise<void>((resolve) => { finish = resolve; });
    global.fetch = vi.fn((input: RequestInfo | URL) => String(input) === '/api/rag/chat'
      ? held.then(() => refused('RATE_LIMITED', null, 9)())
      : Promise.resolve(Response.json(String(input) === '/api/rag/documents' ? { documents: [] } : {}))) as typeof fetch;
    const { view, input, ask, fireEvent, waitFor } = await setup();
    ask('first');
    fireEvent.change(input(), { target: { value: 'typed since' } });
    finish();
    await waitFor(() => expect(view.getByText('The server is busy. Try again in 9 seconds.')).toBeTruthy());
    expect(input().value).toBe('typed since');
  });

  it('says 5 seconds when neither the body nor the header has a hint', async () => {
    mockApi('/api/rag/chat', [refused('RATE_LIMITED', null)]);
    const { view, ask, waitFor } = await setup();
    ask('second');
    await waitFor(() => expect(view.getByText('The server is busy. Try again in 5 seconds.')).toBeTruthy());
  });
});

describe('upload refused with 429', () => {
  const file = (name: string) => ({ name, text: async () => `content of ${name}` });
  async function setup() {
    const testing = await import('@testing-library/react');
    const view = testing.render(<App />);
    const upload = () => testing.fireEvent.change(view.container.querySelector('input[type=file]')!, { target: { files: [file('a.md')] } });
    const status = () => view.container.querySelector('[role=status]')!.textContent ?? '';
    return { ...testing, view, upload, status };
  }

  it('waits the hint, shows a countdown, then sends the same part again and saves it', async () => {
    const api = mockApi('/api/rag/ingest/stream', [refused('TOO_MANY_STREAMS', 1), okIngest('a.md')]);
    const { view, upload, status, waitFor } = await setup();
    upload();
    await waitFor(() => expect(view.container.textContent).toContain('Server busy, retrying in 1s'));
    expect(status()).not.toContain('busy'); // waits are not announced
    await waitFor(() => expect(view.container.textContent).toContain('Saved (1 chunks)'), { timeout: 4000 });
    expect(api.bodies).toHaveLength(2);
    expect(api.bodies[1]).toEqual(api.bodies[0]);
    expect(status()).toContain('1 saved, 0 failed');
  });

  it('caps a long hint at 60 seconds, and leaving the page cancels the wait without another request', async () => {
    const api = mockApi('/api/rag/ingest/stream', [refused('RATE_LIMITED', 600)]);
    const { view, upload, waitFor } = await setup();
    upload();
    await waitFor(() => expect(view.container.textContent).toMatch(/Server busy, retrying in (59|60)s/));
    view.unmount();
    expect(api.signals[0]!.aborted).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(api.bodies).toHaveLength(1);
  });

  it('gives up after 3 resends: Failed, retryable, and Retry failed is offered', async () => {
    const api = mockApi('/api/rag/ingest/stream', [refused('RATE_LIMITED', 1)]);
    const { view, upload, status, waitFor } = await setup();
    upload();
    await waitFor(() => expect(view.container.textContent).toContain('Failed: Server busy. Try again shortly.'), { timeout: 8000 });
    expect(api.bodies).toHaveLength(4);
    expect(view.getByText('Retry may help')).toBeTruthy();
    expect(view.getByRole('button', { name: /Retry failed/ })).toBeTruthy();
    expect(status()).toContain('0 saved, 1 failed');
  }, 12000);
});
