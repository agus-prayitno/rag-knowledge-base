import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { JSDOM } from 'jsdom';
import { cleanup, fireEvent, render, waitFor, within, type RenderResult } from '@testing-library/react';
import App from './App.js';

beforeAll(() => {
  const d = new JSDOM('<!doctype html><html><body></body></html>');
  Object.assign(globalThis, { window: d.window, document: d.window.document, Element: d.window.Element, HTMLElement: d.window.HTMLElement });
  Object.defineProperty(globalThis, 'navigator', { value: d.window.navigator, configurable: true });
  Element.prototype.scrollIntoView = vi.fn();
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

const doc = (id: string, tag: string | null) => ({
  file_id: id, source_path: `${id}.md`, source_name: `${id}.md`, chunk_count: 1, updated_at: '2026-01-01T00:00:00Z', tag,
});

function mount(documents: ReturnType<typeof doc>[]): RenderResult {
  global.fetch = vi.fn((x: RequestInfo | URL) =>
    Promise.resolve(Response.json(String(x) === '/api/rag/documents' ? { documents } : { embeddingConfigured: true })),
  ) as typeof fetch;
  return render(<App />);
}

describe('collapsible tag list', () => {
  it('starts hidden with the whole document list showing', async () => {
    const v = mount([doc('a', 'rmg'), doc('b', 'ops')]);
    await waitFor(() => expect(v.container.textContent).toContain('a.md'));
    const toggle = v.getByRole('button', { name: 'Show tags' });
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(v.container.textContent).toContain('b.md');
    expect(v.queryByRole('button', { name: /^All/ })).toBeNull();
  });

  it('opens and closes the chips and names the next action', async () => {
    const v = mount([doc('a', 'rmg')]);
    await waitFor(() => expect(v.container.textContent).toContain('a.md'));
    fireEvent.click(v.getByRole('button', { name: 'Show tags' }));
    const toggle = v.getByRole('button', { name: 'Hide tags' });
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    expect(v.getByRole('button', { name: /^All/ })).toBeTruthy();
    fireEvent.click(toggle);
    expect(v.getByRole('button', { name: 'Show tags' }).getAttribute('aria-expanded')).toBe('false');
    expect(v.queryByRole('button', { name: /^All/ })).toBeNull();
  });

  it('keeps a chosen filter while hidden and names it on the toggle', async () => {
    const v = mount([doc('a', 'rmg'), doc('b', 'ops')]);
    await waitFor(() => expect(v.container.textContent).toContain('a.md'));
    fireEvent.click(v.getByRole('button', { name: 'Show tags' }));
    fireEvent.click(within(v.container.querySelector('#tag-chips') as HTMLElement).getByRole('button', { name: /^rmg/ }));
    fireEvent.click(v.getByRole('button', { name: 'Hide tags' }));
    expect(v.getByRole('button', { name: 'Show tags (rmg)' })).toBeTruthy();
    expect(v.container.textContent).toContain('a.md');
    expect(v.container.textContent).not.toContain('b.md');
  });

  it('shows no toggle when there are no tags to show', async () => {
    const v = mount([]);
    await waitFor(() => expect(v.container.textContent).toContain('No documents yet'));
    expect(v.queryByRole('button', { name: /tags/i })).toBeNull();
  });
});
