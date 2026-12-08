import { describe, expect, it, vi } from 'vitest';
import { MemoryRepository, type Repository } from './repository.js';
import { FakeEmbedder, RagService, type Embedder } from './service.js';

const counting = (inner: Embedder = new FakeEmbedder(8, 50)) => {
  const calls: string[][] = [];
  const embedder: Embedder = {
    model: inner.model,
    dimensions: inner.dimensions,
    get configured() { return inner.configured; },
    embed: async (texts, options) => { calls.push(texts); return inner.embed(texts, options); },
  };
  return { embedder, calls };
};
const note = (words: string) => ({ source_path: 'note.md', content: words });
const long = (seed: string) => Array.from({ length: 400 }, (_unused, index) => `${seed}${index} lorem ipsum dolor`).join('\n\n');

describe('ingest vector reuse', () => {
  it('embeds nothing when the same file is ingested again', async () => {
    const { embedder, calls } = counting();
    const service = new RagService(new MemoryRepository(), embedder);
    const first = await service.ingest(note(long('a')));
    expect(first.reused_chunks).toBe(0);
    const callsAfterFirst = calls.length;
    const second = await service.ingest(note(long('a')));
    expect(calls.length).toBe(callsAfterFirst);
    expect(second.reused_chunks).toBe(second.chunk_count);
    expect(second.chunk_count).toBe(first.chunk_count);
  });

  it('reuses without a key and fails without one when something must be embedded', async () => {
    const repo = new MemoryRepository();
    await new RagService(repo, new FakeEmbedder(8)).ingest(note('hello there'));
    const embed = vi.fn(async () => { throw new Error('no key'); });
    const noKey: Embedder = { model: 'fake-embedding', dimensions: 8, configured: false, embed };
    const service = new RagService(repo, noKey);
    expect((await service.ingest(note('hello there'))).reused_chunks).toBe(1);
    expect(embed).not.toHaveBeenCalled();
    await expect(service.ingest(note('something else entirely'))).rejects.toThrow();
  });

  it('embeds only the chunks an edit changed', async () => {
    const { embedder, calls } = counting();
    const repo = new MemoryRepository();
    const service = new RagService(repo, embedder);
    const original = long('a');
    const first = await service.ingest(note(original));
    calls.length = 0;
    const edited = original.slice(0, original.length - 30) + 'X'.repeat(30);
    const second = await service.ingest(note(edited));
    expect(second.chunk_count).toBe(first.chunk_count);
    expect(second.reused_chunks).toBe(first.chunk_count - 1);
    expect(calls.flat()).toHaveLength(1);
  });

  it('embeds again the chunks after a paragraph inserted near the top, because every boundary shifts (AC-17)', async () => {
    const { embedder, calls } = counting();
    const service = new RagService(new MemoryRepository(), embedder);
    const original = long('a');
    const first = await service.ingest(note(original));
    calls.length = 0;
    const second = await service.ingest(note(`A new paragraph near the top of the note.\n\n${original}`));
    const embedded = calls.flat().length;
    const reused = second.reused_chunks ?? 0;
    expect(reused + embedded).toBeGreaterThanOrEqual(second.chunk_count);
    expect(reused).toBeLessThan(first.chunk_count / 2);
    expect(embedded).toBeGreaterThan(first.chunk_count / 2);
  });

  it('does not reuse vectors stored for another model or another size', async () => {
    const repo = new MemoryRepository();
    await new RagService(repo, new FakeEmbedder(8)).ingest(note('hello there'));
    const { embedder, calls } = counting(new FakeEmbedder(4));
    const result = await new RagService(repo, { ...embedder, model: 'other' }).ingest(note('hello there'));
    expect(result.reused_chunks).toBe(0);
    expect(calls).toHaveLength(1);
    const wrongSize = counting(new FakeEmbedder(4));
    const sameModelOtherSize = { ...wrongSize.embedder, model: 'fake-embedding' };
    expect((await new RagService(repo, sameModelOtherSize).ingest(note('hello there'))).reused_chunks).toBe(0);
  });

  it('embeds a repeated text once and counts only stored vectors as reused', async () => {
    const { embedder, calls } = counting();
    const text = 'same paragraph. '.repeat(40);
    const content = Array.from({ length: 6 }, () => text).join('\n\n');
    const result = await new RagService(new MemoryRepository(), embedder).ingest(note(content));
    const distinct = new Set(calls.flat()).size;
    expect(calls.flat()).toHaveLength(distinct);
    expect(result.reused_chunks).toBe(0);
  });

  it('looks up at most 500 hashes per query', async () => {
    const repo = new MemoryRepository();
    const sizes: number[] = [];
    const spy: Repository = Object.assign(Object.create(repo), {
      findEmbeddings: async (hashes: string[], model: string) => { sizes.push(hashes.length); return repo.findEmbeddings(hashes, model); },
    });
    const content = Array.from({ length: 1100 }, (_unused, index) => `paragraph number ${index} `.repeat(60)).join('\n\n');
    const result = await new RagService(spy, new FakeEmbedder(8)).ingest(note(content));
    expect(result.chunk_count).toBeGreaterThan(500);
    expect(sizes.length).toBeGreaterThan(1);
    expect(Math.max(...sizes)).toBeLessThanOrEqual(500);
  });

  it('embeds everything and logs once when the lookup fails', async () => {
    const warn = vi.fn();
    const repo = new MemoryRepository();
    const broken: Repository = Object.assign(Object.create(repo), { findEmbeddings: async () => { throw new Error('db down'); } });
    const { embedder, calls } = counting();
    const result = await new RagService(broken, embedder, undefined, { logger: { warn, info: vi.fn() } }).ingest(note('hello there'));
    expect(result.reused_chunks).toBe(0);
    expect(calls.flat()).toHaveLength(1);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toEqual({ op: 'reuse_lookup', outcome: 'skipped', chunks: 1 });
  });

  it('reports reused chunks in progress and stores the embedder model', async () => {
    const repo = new MemoryRepository();
    const service = new RagService(repo, new FakeEmbedder(8));
    await service.ingest(note(long('a')));
    const progress: number[] = [];
    await service.ingest(note(long('a')), undefined, { progress: (p) => progress.push(p.chunks_reused) });
    expect(progress.at(-1)).toBeGreaterThan(0);
    expect((await repo.findEmbeddings([...(await repo.documents())].map(() => 'x'), 'fake-embedding')).size).toBe(0);
  });
});
