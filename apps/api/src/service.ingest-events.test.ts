import { describe, expect, it, vi } from 'vitest';
import type { IngestSseEvent } from '@rag/domain';
import { ProviderError } from './provider.js';
import { MemoryRepository } from './repository.js';
import { FakeEmbedder, RagService, type Embedder } from './service.js';

const file = (name: string, content = `content of ${name}`) => ({ source_path: `${name}.md`, content });
const logger = () => ({ warn: vi.fn(), info: vi.fn() });

/** An embedder that reports a retry and a quota wait the way the real bulk path does. */
function scripted(): Embedder {
  return {
    model: 'fake',
    dimensions: 8,
    configured: true,
    async embed(texts, options) {
      options?.onQuotaWait?.({ group: 1, waitMs: 40000 });
      options?.onRetry?.({ group: 0, attempt: 2, maxAttempts: 4, waitMs: 4000, cause: 'rate_limited' });
      const vectors = await new FakeEmbedder().embed(texts, options);
      if (options?.usage) { options.usage.groups = 2; options.usage.quotaWaitMs = 40250.4; }
      return vectors;
    },
  };
}

describe('RagService.batch retry and quota events', () => {
  it('turns embedder callbacks into retry and quota_wait events for the right file', async () => {
    const events: IngestSseEvent[] = [];
    await new RagService(new MemoryRepository(), scripted()).batch([file('a')], undefined, (event) => events.push(event));
    expect(events.map((event) => event.event)).toEqual(['file_start', 'progress', 'quota_wait', 'retry', 'progress', 'file_done']);
    expect(events[2]).toEqual({ event: 'quota_wait', data: { source_path: 'a.md', group: 1, wait_ms: 40000 } });
    expect(events[3]).toEqual({ event: 'retry', data: { source_path: 'a.md', group: 0, attempt: 2, max_attempts: 4, wait_ms: 4000, cause: 'rate_limited' } });
  });
});

describe('RagService per file info line', () => {
  it('logs one line for a saved file, with the quota wait, and no text or key', async () => {
    const log = logger();
    const service = new RagService(new MemoryRepository(), scripted(), 'secret', { logger: log });
    const result = await service.ingest(file('a', 'private words'));
    expect(log.info).toHaveBeenCalledTimes(1);
    const [details] = log.info.mock.calls[0];
    expect(details).toMatchObject({ op: 'ingest', file_id: result.file_id, chunks_total: 1, chunks_reused: 0, groups: 2, quota_wait_ms: 40250, outcome: 'ok' });
    expect(typeof details.elapsed_ms).toBe('number');
    expect(details).not.toHaveProperty('stage');
    expect(JSON.stringify(log.info.mock.calls)).not.toMatch(/private words|secret/);
  });

  it('logs the failing stage for a failed file', async () => {
    const log = logger();
    const embedder = new FakeEmbedder();
    vi.spyOn(embedder, 'embed').mockRejectedValueOnce(new ProviderError('timeout', 'embed', 30000, { attempts: 4, retryable: true }));
    await new RagService(new MemoryRepository(), embedder, undefined, { logger: log }).batch([file('a')]);
    expect(log.info.mock.calls[0][0]).toMatchObject({ op: 'ingest', outcome: 'failed', stage: 'embed', chunks_total: 1 });
  });

  it('logs a validation failure without a file id', async () => {
    const log = logger();
    await new RagService(new MemoryRepository(), new FakeEmbedder(), undefined, { logger: log }).batch([{ source_path: 'a.pdf', content: 'x' }]);
    const [details] = log.info.mock.calls[0];
    expect(details).toMatchObject({ outcome: 'failed', stage: 'validate', chunks_total: 0 });
    expect(details).not.toHaveProperty('file_id');
  });

  it('logs nothing for a cancelled file', async () => {
    const log = logger();
    const controller = new AbortController();
    const embedder = new FakeEmbedder();
    vi.spyOn(embedder, 'embed').mockImplementation(async () => { controller.abort(new Error('gone')); throw controller.signal.reason; });
    await new RagService(new MemoryRepository(), embedder, undefined, { logger: log }).batch([file('a')], controller.signal);
    expect(log.info).not.toHaveBeenCalled();
  });
});
