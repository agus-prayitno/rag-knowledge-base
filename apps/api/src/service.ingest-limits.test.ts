import { describe, expect, it, vi } from 'vitest';
import { buildApp } from './app.js';
import { MemoryRepository } from './repository.js';
import { FakeEmbedder, RagService } from './service.js';

const MIB = 1_048_576;
const frames = (payload: string) => payload.split('\n\n').filter((f) => f && !f.startsWith(':')).map((f) => ({ event: f.match(/^event: (.+)$/m)![1], data: JSON.parse(f.match(/^data: (.+)$/m)![1]) }));

describe('request limits, edge cases', () => {
  it('AC-2/AC-4: one 4.1 MiB file gets the whole request a 413 (batch_bytes), not a per file failure', async () => {
    const app = buildApp(new RagService(new MemoryRepository(), new FakeEmbedder()));
    const res = await app.inject({ method: 'POST', url: '/api/rag/ingest', payload: { files: [{ source_path: 'a.md', content: 'a'.repeat(Math.floor(4.1 * MIB)) }] } });
    expect(res.statusCode).toBe(413);
    expect(res.json().error.message).toMatch(/^Request content is 4\.1 MiB/);
    await app.close();
  });

  it('AC-3: a 5,000,001 character file is a 413 LIMIT_EXCEEDED, never a schema 400', async () => {
    const app = buildApp(new RagService(new MemoryRepository(), new FakeEmbedder()));
    const res = await app.inject({ method: 'POST', url: '/api/rag/ingest', payload: { files: [{ source_path: 'a.md', content: 'a'.repeat(5_000_001) }] } });
    expect(res.statusCode).toBe(413);
    expect(res.json().error.code).toBe('LIMIT_EXCEEDED');
    await app.close();
  });

  it('AC-6: exactly 4 MiB of content in one request passes the request check', async () => {
    const app = buildApp(new RagService(new MemoryRepository(), new FakeEmbedder()));
    const files = [1, 2, 3, 4].map((n) => ({ source_path: `f${n}.md`, content: `${n}`.repeat(MIB) }));
    const res = await app.inject({ method: 'POST', url: '/api/rag/ingest', payload: { files } });
    expect(res.statusCode).not.toBe(413);
    expect(res.json().failed).toEqual([]);
    await app.close();
  }, 30_000); // chunks and stores 4 MiB, which is slow on a shared CI runner

  it('AC-4: the stream sends file_failed for the oversized file, carries on, and never embeds its text', async () => {
    const embedder = new FakeEmbedder();
    const embed = vi.spyOn(embedder, 'embed');
    const app = buildApp(new RagService(new MemoryRepository(), embedder));
    const res = await app.inject({ method: 'POST', url: '/api/rag/ingest/stream', payload: { files: [
      { source_path: 'big.md', content: 'zzzz '.repeat(300_000) }, { source_path: 'ok.md', content: 'a short note' },
    ] } });
    const events = frames(res.payload);
    const names = events.map((e) => e.event);
    expect(names.slice(0, 3)).toEqual(['file_start', 'file_failed', 'file_start']);
    expect(names.slice(-2)).toEqual(['file_done', 'done']);
    expect(events[1].data).toMatchObject({ source_path: 'big.md', code: 'LIMIT_EXCEEDED', stage: 'validate', retryable: false });
    expect(embed.mock.calls.flatMap(([texts]) => texts).join(' ')).not.toContain('zzzz');
    await app.close();
  });

  it('the stream route answers a too big request as plain JSON, not an event stream', async () => {
    const app = buildApp(new RagService(new MemoryRepository(), new FakeEmbedder()));
    const res = await app.inject({ method: 'POST', url: '/api/rag/ingest/stream', payload: { files: Array.from({ length: 51 }, (_, i) => ({ source_path: `f${i}.md`, content: 'x' })) } });
    expect(res.headers['content-type']).not.toContain('text/event-stream');
    await app.close();
  });
});

describe('service logging', () => {
  it('adds the limit name to the failed "Ingest finished" line and logs no content', async () => {
    const info = vi.fn();
    const service = new RagService(new MemoryRepository(), new FakeEmbedder(), undefined, { logger: { warn: vi.fn(), info } });
    await expect(service.ingest({ source_path: 'big.md', content: 'secretword '.repeat(MIB / 8) })).rejects.toThrow('File is 1.4 MiB; the limit is 1 MiB per file.');
    const line = info.mock.calls.find(([, msg]) => msg === 'Ingest finished')![0];
    expect(line).toMatchObject({ outcome: 'failed', stage: 'validate', limit: 'file_bytes' });
    expect(JSON.stringify(line)).not.toContain('secretword');
  });
});
