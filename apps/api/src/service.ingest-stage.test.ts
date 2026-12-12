import { describe, expect, it, vi } from 'vitest';
import { RagError, chunkText, type IngestSseEvent } from '@rag/domain';
import { IngestStageError, toIngestFailure } from './ingest-failure.js';
import { ProviderError } from './provider.js';
import { MemoryRepository } from './repository.js';
import { FakeEmbedder, RagService } from './service.js';

const file = (name: string, content = `content of ${name}`) => ({ source_path: `${name}.md`, content });
// About 86 KB; every paragraph differs, because chunks with the same text are embedded once.
const big = Array.from({ length: 3100 }, (_unused, index) => `Lorem ipsum ${index} dolor sit amet.`).join(' ');

describe('RagService.batch events and failure stages', () => {
  it('streams a large document in order with progress per group and stores every chunk', async () => {
    const repo = new MemoryRepository();
    const service = new RagService(repo, new FakeEmbedder(8, 50));
    const events: IngestSseEvent[] = [];
    const total = chunkText(big).chunks.length;
    expect(total).toBeGreaterThanOrEqual(100);

    const summary = await service.batch([file('note', big)], undefined, (event) => events.push(event));

    expect(summary.has_failures).toBe(false);
    expect(summary.succeeded[0].chunk_count).toBe(total);
    expect((await repo.documents())[0].chunk_count).toBe(total);
    expect(events.map((event) => event.event)).toEqual(['file_start', ...Array(1 + Math.ceil(total / 50)).fill('progress'), 'file_done']);
    const ready = events.flatMap((event) => event.event === 'progress' ? [event.data.chunks_ready] : []);
    expect(ready).toEqual([0, 50, 100, total].filter((value, index, all) => all.indexOf(value) === index));
    expect(events[0]).toEqual({ event: 'file_start', data: { source_path: 'note.md', index: 0, total_files: 1 } });
  });

  it('numbers every file in the request with its index and the batch length (AC-11)', async () => {
    const service = new RagService(new MemoryRepository(), new FakeEmbedder(8, 50));
    const events: IngestSseEvent[] = [];

    await service.batch([file('one'), file('two'), file('three')], undefined, (event) => events.push(event));

    const starts = events.flatMap((event) => event.event === 'file_start' ? [event.data] : []);
    expect(starts).toEqual([
      { source_path: 'one.md', index: 0, total_files: 3 },
      { source_path: 'two.md', index: 1, total_files: 3 },
      { source_path: 'three.md', index: 2, total_files: 3 },
    ]);
  });

  it('reports the failing step and whether a retry may help, and still runs the next file', async () => {
    const repo = new MemoryRepository();
    const embedder = new FakeEmbedder();
    vi.spyOn(embedder, 'embed').mockRejectedValueOnce(new ProviderError('rate_limited', 'embed', undefined, { attempts: 2, retryable: true }));
    const service = new RagService(repo, embedder);
    const events: IngestSseEvent[] = [];

    const summary = await service.batch([file('a'), file('b')], undefined, (event) => events.push(event));

    expect(summary.failed).toEqual([{
      source_path: 'a.md', error: 'Embedding provider rate limited the request',
      code: 'EMBEDDING_PROVIDER_ERROR', stage: 'embed', retryable: true, attempts: 2, reason: 'rate_limited',
    }]);
    expect(events.filter((event) => event.event === 'file_failed' || event.event === 'file_done').map((event) => event.event)).toEqual(['file_failed', 'file_done']);
    expect(await repo.documents()).toHaveLength(1);
  });

  it('marks a validation failure as not retryable and never calls the embedder', async () => {
    const embedder = new FakeEmbedder();
    const embed = vi.spyOn(embedder, 'embed');
    const summary = await new RagService(new MemoryRepository(), embedder).batch([{ source_path: 'a.pdf', content: 'x' }, { source_path: 'b.md', content: '  ' }]);
    expect(summary.failed).toMatchObject([
      { source_path: 'a.pdf', code: 'UNSUPPORTED_MEDIA_TYPE', stage: 'validate', retryable: false },
      { source_path: 'b.md', code: 'VALIDATION_ERROR', stage: 'validate', retryable: false },
    ]);
    expect(embed).not.toHaveBeenCalled();
  });

  it('reports a store failure as retryable, keeps the earlier version, and writes nothing half way', async () => {
    const repo = new MemoryRepository();
    const service = new RagService(repo, new FakeEmbedder());
    await service.ingest(file('a', 'old text'));
    vi.spyOn(repo, 'replace').mockRejectedValueOnce(new RagError('REPOSITORY_ERROR', 'database write failed', 500));
    const summary = await service.batch([file('a', 'new text')]);
    expect(summary.failed).toEqual([{ source_path: 'a.md', error: 'database write failed', code: 'REPOSITORY_ERROR', stage: 'store', retryable: true }]);
    expect((await repo.search([1, 0, 0, 0, 0, 0, 0, 0], 5)).map((hit) => hit.text)).toEqual(['old text']);
  });

  it('keeps an unexpected embed error as INTERNAL_ERROR, not retryable', async () => {
    const embedder = new FakeEmbedder();
    vi.spyOn(embedder, 'embed').mockRejectedValueOnce(new Error('boom'));
    const summary = await new RagService(new MemoryRepository(), embedder).batch([file('a')]);
    expect(summary.failed).toEqual([{ source_path: 'a.md', error: 'boom', code: 'INTERNAL_ERROR', stage: 'embed', retryable: false }]);
  });

  it('writes nothing for a file whose embedding was cancelled, and sends no file_failed', async () => {
    const repo = new MemoryRepository();
    const replace = vi.spyOn(repo, 'replace');
    const controller = new AbortController();
    const embedder = new FakeEmbedder();
    vi.spyOn(embedder, 'embed').mockImplementation(async () => { controller.abort(new Error('gone')); throw controller.signal.reason; });
    const events: string[] = [];
    const summary = await new RagService(repo, embedder).batch([file('a'), file('b')], controller.signal, (event) => events.push(event.event));
    expect(replace).not.toHaveBeenCalled();
    expect(events).toEqual(['file_start', 'progress']);
    expect(summary).toEqual({ succeeded: [], failed: [], has_failures: false });
  });
});

describe('toIngestFailure', () => {
  it('maps a missing key to a fixed, not retryable embed failure without attempts', () => {
    const error = new IngestStageError('embed', new ProviderError('not_configured', 'embed'));
    expect(toIngestFailure(error, 'a.md')).toEqual({
      source_path: 'a.md', error: 'Embedding provider is not configured', code: 'EMBEDDING_PROVIDER_ERROR', stage: 'embed', retryable: false, reason: 'not_configured',
    });
  });

  it('falls back to the validate stage for an error that was never wrapped', () => {
    expect(toIngestFailure(new Error('x'), 'a.md')).toMatchObject({ stage: 'validate', code: 'INTERNAL_ERROR', retryable: false });
  });
});
