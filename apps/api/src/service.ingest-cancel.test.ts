import { describe, expect, it, vi } from 'vitest';
import { MemoryRepository } from './repository.js';
import { FakeEmbedder, RagService } from './service.js';
import { ProviderError } from './provider.js';

const file = (name: string) => ({ source_path: `${name}.md`, content: `content of ${name}` });

describe('ingest cancellation and failure', () => {
  it('reports a provider failure for one file and still processes the rest', async () => {
    const repo = new MemoryRepository();
    const replace = vi.spyOn(repo, 'replace');
    const embedder = new FakeEmbedder();
    vi.spyOn(embedder, 'embed').mockRejectedValueOnce(new ProviderError('timeout', 'embed', 15000, { attempts: 2, retryable: true }));
    const service = new RagService(repo, embedder);

    const result = await service.batch([file('a'), file('b')]);

    expect(result.failed).toEqual([{
      source_path: 'a.md', error: 'Embedding provider timed out after 15s',
      code: 'EMBEDDING_PROVIDER_ERROR', stage: 'embed', retryable: true, attempts: 2, reason: 'timeout',
    }]);
    expect(result.succeeded.map((r) => r.source_path)).toEqual(['b.md']);
    expect(replace).toHaveBeenCalledTimes(1);
  });

  it('writes nothing and starts no more files once the signal aborts', async () => {
    const repo = new MemoryRepository();
    const replace = vi.spyOn(repo, 'replace');
    const controller = new AbortController();
    const embedder = new FakeEmbedder();
    const embed = vi.spyOn(embedder, 'embed').mockImplementation(async () => { controller.abort(); return [[1]]; });
    const service = new RagService(repo, embedder);

    const result = await service.batch([file('a'), file('b')], controller.signal);

    expect(embed).toHaveBeenCalledTimes(1);
    expect(replace).not.toHaveBeenCalled();
    expect(result.succeeded).toEqual([]);
  });

  it('passes bulk priority for ingest and interactive priority for chat, both with the signal', async () => {
    const embedder = new FakeEmbedder();
    const embed = vi.spyOn(embedder, 'embed');
    const service = new RagService(new MemoryRepository(), embedder);
    const controller = new AbortController();
    await service.ingest(file('a'), controller.signal);
    await service.chat('question', 5, controller.signal);
    expect(embed.mock.calls[0][1]).toMatchObject({ signal: controller.signal, priority: 'bulk', onProgress: expect.any(Function) });
    expect(embed.mock.calls[1][1]).toEqual({ signal: controller.signal, priority: 'interactive' });
  });
});
