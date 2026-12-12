import { describe, expect, it, vi } from 'vitest';
import { buildApp } from './app.js';
import { ProviderError } from './provider.js';
import { MemoryRepository } from './repository.js';
import { FakeEmbedder, RagService } from './service.js';

const call = (app: ReturnType<typeof buildApp>, name: string, args: object) => app.inject({
  method: 'POST', url: '/mcp',
  payload: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } },
});

describe('provider limits at the HTTP edge', () => {
  it('cancels the embedding and skips the write when the client disconnects during ingest', async () => {
    const repo = new MemoryRepository();
    const replace = vi.spyOn(repo, 'replace');
    const embedder = new FakeEmbedder();
    let seen: AbortSignal | undefined;
    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => { markStarted = resolve; });
    vi.spyOn(embedder, 'embed').mockImplementation((_texts, options) => new Promise((_resolve, reject) => {
      seen = options?.signal;
      seen?.addEventListener('abort', () => reject(seen?.reason), { once: true });
      markStarted();
    }));
    const app = buildApp(new RagService(repo, embedder));
    let raw: { emit(event: 'close'): boolean } | undefined;
    app.addHook('onRequest', (_request, reply, done) => { raw = reply.raw; done(); });

    const response = app.inject({
      method: 'POST', url: '/api/rag/ingest',
      payload: { files: [{ source_path: 'a.md', content: 'first' }, { source_path: 'b.md', content: 'second' }] },
    }).catch(() => undefined); // inject rejects because the response was destroyed
    await started;
    raw?.emit('close'); // the client went away before any response was written
    await response;
    await vi.waitFor(() => expect(seen?.aborted).toBe(true));

    expect(replace).not.toHaveBeenCalled();
    expect(embedder.embed).toHaveBeenCalledTimes(1);
    await app.close();
  });

  it('does not cancel a normal ingest once the body has been read', async () => {
    const app = buildApp(new RagService(new MemoryRepository(), new FakeEmbedder()));
    const response = await app.inject({ method: 'POST', url: '/api/rag/ingest', payload: { files: [{ source_path: 'a.md', content: 'text' }] } });
    expect(response.statusCode).toBe(200);
    await app.close();
  });

  it('returns 207 with the provider message when one file fails to embed', async () => {
    const embedder = new FakeEmbedder();
    vi.spyOn(embedder, 'embed').mockRejectedValueOnce(new ProviderError('rate_limited', 'embed'));
    const app = buildApp(new RagService(new MemoryRepository(), embedder));
    const response = await app.inject({
      method: 'POST', url: '/api/rag/ingest',
      payload: { files: [{ source_path: 'a.md', content: 'one' }, { source_path: 'b.md', content: 'two' }] },
    });
    expect(response.statusCode).toBe(207);
    expect(response.json().failed).toEqual([{
      source_path: 'a.md', error: 'Embedding provider rate limited the request',
      code: 'EMBEDDING_PROVIDER_ERROR', stage: 'embed', retryable: false, reason: 'rate_limited',
    }]);
    expect(response.json().succeeded).toHaveLength(1);
    await app.close();
  });

  it('returns the ProviderError text as an MCP tool error for search and ingest', async () => {
    const embedder = new FakeEmbedder();
    vi.spyOn(embedder, 'embed').mockRejectedValue(new ProviderError('timeout', 'embed', 15000));
    const app = buildApp(new RagService(new MemoryRepository(), embedder));
    for (const [name, args] of [['search_knowledge_base', { question: 'hello' }], ['ingest_document', { source_path: 'a.md', content: 'x' }]] as const) {
      const result = (await call(app, name, args)).json().result;
      expect(result.isError).toBe(true);
      expect(result.content[0]).toEqual({ type: 'text', text: 'Embedding provider timed out after 15s' });
      // Only ingest adds the structured failure as a second item.
      expect(result.content).toHaveLength(name === 'ingest_document' ? 2 : 1);
    }
    await app.close();
  });
});
