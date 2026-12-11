import { describe, expect, it, vi } from 'vitest';
import { normalizeDocumentText } from '@rag/domain';
import { buildApp } from './app.js';
import { MemoryRepository } from './repository.js';
import { DEFAULT_REQUEST_LIMITS } from './rate-limit.js';
import { FakeEmbedder, RagService } from './service.js';

const make = () => { const repo = new MemoryRepository(); const service = new RagService(repo, new FakeEmbedder(8, 50)); return { repo, service, app: buildApp(service) }; };
const long = Array.from({ length: 60 }, (_, i) => `Line ${i} about 😀 documents and storage.`).join('\r\n');
const get = (app: ReturnType<typeof buildApp>, path: string) => app.inject({ method: 'GET', url: `/api/rag/document?source_path=${encodeURIComponent(path)}` });
const rpc = (app: ReturnType<typeof buildApp>, name: string, args: object) => app.inject({ method: 'POST', url: '/mcp', payload: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } } });

describe('stored document text (spec 0010)', () => {
  it('stores the text with CRLF turned into LF and ranges that slice back to each chunk (AC-1, AC-2, AC-3)', async () => {
    const { app, service } = make();
    await service.ingest({ source_path: 'notes/a.md', content: long });
    const response = await get(app, './notes//a.md');
    expect(response.statusCode).toBe(200);
    expect(response.headers['cache-control']).toBe('no-store');
    const doc = response.json();
    expect(doc.content).toBe(normalizeDocumentText(long));
    expect(doc).toMatchObject({ source_path: 'notes/a.md', source_name: 'a.md', has_text: true, tag: 'notes' });
    expect(doc.chunk_count).toBe(doc.chunks.length);
    expect(doc.chunks.length).toBeGreaterThan(1);
    doc.chunks.forEach((range: { chunk_index: number; char_start: number; char_end: number }, i: number) => {
      expect(range.chunk_index).toBe(i);
      expect(doc.content.slice(range.char_start, range.char_end).length).toBe(range.char_end - range.char_start);
    });
    const hits = await service.chat('Line 3 documents');
    const chunk0 = doc.chunks[0];
    expect(hits.sources.length).toBeGreaterThan(0);
    expect(doc.content.slice(chunk0.char_start, chunk0.char_end)).toMatch(/^Line 0/);
  });

  it('keeps leading and trailing whitespace in the stored text (AC-1)', async () => {
    const { app, service } = make();
    await service.ingest({ source_path: 'a.md', content: '  \n hello world \n\n' });
    expect((await get(app, 'a.md')).json().content).toBe('  \n hello world \n\n');
  });

  it('a re ingest replaces the text, and an unchanged one without a key still stores it (AC-1)', async () => {
    const { repo, app, service } = make();
    await service.ingest({ source_path: 'a.md', content: 'first version' });
    await service.ingest({ source_path: 'a.md', content: 'second version' });
    expect((await get(app, 'a.md')).json().content).toBe('second version');
    const noKey = new RagService(repo, { ...new FakeEmbedder(8, 50), model: 'fake-embedding', configured: false, dimensions: 8, embed: vi.fn().mockRejectedValue(new Error('no key')) } as never);
    const result = await noKey.ingest({ source_path: 'a.md', content: 'second version' });
    expect(result.reused_chunks).toBe(1);
    expect((await get(app, 'a.md')).json().content).toBe('second version');
  });

  it('answers 404 for an unknown path and 400 for a blank, missing or extra parameter (AC-3)', async () => {
    const { app } = make();
    expect((await get(app, 'nope.md')).statusCode).toBe(404);
    expect((await get(app, 'nope.md')).json().error.code).toBe('NOT_FOUND');
    expect((await get(app, '   ')).statusCode).toBe(400);
    expect((await app.inject({ method: 'GET', url: '/api/rag/document' })).statusCode).toBe(400);
    expect((await app.inject({ method: 'GET', url: '/api/rag/document?source_path=' })).statusCode).toBe(400);
    expect((await app.inject({ method: 'GET', url: '/api/rag/document?source_path=a.md&extra=1' })).json().error.code).toBe('VALIDATION_ERROR');
    expect((await app.inject({ method: 'GET', url: '/api/rag/document?source_path=a.md&source_path=b.md' })).statusCode).toBe(400);
  });

  it('a document written without text answers 200 with has_text false and no ranges (AC-4, AC-6)', async () => {
    const { repo, app } = make();
    await repo.replace([{ point_id: 'p', file_id: await idOf('old.md'), chunk_index: 0, content_hash: 'h', text: 'old', embedding: [1, 0, 0, 0, 0, 0, 0, 0], source_path: 'old.md', source_name: 'old.md', content_size: 3, embedding_model: 'fake-embedding' }]);
    const doc = (await get(app, 'old.md')).json();
    expect(doc).toMatchObject({ has_text: false, content: null, chunks: [], chunk_count: 1, source_name: 'old.md' });
    const listed = (await app.inject({ method: 'GET', url: '/api/rag/documents' })).json().documents;
    expect(listed[0]).toMatchObject({ has_text: false });
    expect('content' in listed[0]).toBe(false);
  });

  it('lists has_text for stored documents and moves updated_at on a tag change (AC-6)', async () => {
    const { app, service, repo } = make();
    await service.ingest({ source_path: 'a.md', content: 'text' });
    const before = (await repo.documents())[0];
    expect(before.has_text).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 5));
    await service.tag('a.md', 'x');
    expect((await repo.documents())[0].updated_at).not.toBe(before.updated_at);
    expect((await get(app, 'a.md')).json().size_bytes).toBe(4);
  });

  it('is never rate limited and takes no slot (AC-14)', async () => {
    const repo = new MemoryRepository(); const service = new RagService(repo, new FakeEmbedder(8, 50));
    const app = buildApp(service, undefined, process.env, undefined, { ...DEFAULT_REQUEST_LIMITS, chatPerWindow: 1, ingestPerWindow: 1, mcpPerWindow: 1 });
    for (let i = 0; i < 30; i++) expect((await get(app, 'nope.md')).statusCode).toBe(404);
  });

  it('never logs document text (AC-14)', async () => {
    const { service } = make();
    const lines: string[] = [];
    const app = buildApp(service);
    app.log.info = ((...args: unknown[]) => { lines.push(JSON.stringify(args)); }) as never;
    await service.ingest({ source_path: 'secret.md', content: 'TOP-SECRET-BODY' });
    await get(app, 'secret.md');
    expect(lines.join('')).not.toContain('TOP-SECRET-BODY');
  });
});

describe('memory repository text', () => {
  it('reads nothing for an unknown id, orders ranges by chunk, and forgets text on delete and on a text free replace (AC-3, AC-4)', async () => {
    const repo = new MemoryRepository();
    const point = (i: number, start: number) => ({ point_id: `p${i}`, file_id: 'f', chunk_index: i, content_hash: `h${i}`, text: 'x', embedding: [1], source_path: 'a.md', source_name: 'a.md', content_size: 7, embedding_model: 'm', char_start: start, char_end: start + 1 });
    expect(await repo.document('f')).toBeUndefined();
    await repo.replace([point(1, 3), point(0, 0)], undefined, undefined, 'abc defg');
    expect((await repo.document('f'))!.chunks.map((c) => c.chunk_index)).toEqual([0, 1]);
    await repo.replace([point(0, 0)]);
    expect(await repo.document('f')).toMatchObject({ has_text: false, content: null, chunks: [] });
    await repo.replace([point(0, 0)], undefined, undefined, 'abc');
    expect(await repo.delete('f')).toBe(1);
    expect(await repo.document('f')).toBeUndefined();
  });
});

describe('MCP get_document (AC-13)', () => {
  it('returns the document without chunks', async () => {
    const { app, service } = make();
    await service.ingest({ source_path: 'a.md', content: 'line one\r\nline two' });
    const result = (await rpc(app, 'get_document', { source_path: 'a.md' })).json().result;
    expect(result.isError).toBe(false);
    const doc = JSON.parse(result.content[0].text);
    expect(doc).toMatchObject({ source_path: 'a.md', content: 'line one\nline two', has_text: true });
    expect('chunks' in doc).toBe(false);
  });

  it('fails with NOT_FOUND for an unknown path and TEXT_NOT_STORED for an old document', async () => {
    const { app, repo } = make();
    const missing = (await rpc(app, 'get_document', { source_path: 'x.md' })).json().result;
    expect(missing.isError).toBe(true);
    expect(missing.content).toHaveLength(1);
    await repo.replace([{ point_id: 'p', file_id: await idOf('old.md'), chunk_index: 0, content_hash: 'h', text: 'old', embedding: [1, 0, 0, 0, 0, 0, 0, 0], source_path: 'old.md', source_name: 'old.md', content_size: 3, embedding_model: 'fake-embedding' }]);
    const old = (await rpc(app, 'get_document', { source_path: 'old.md' })).json().result;
    expect(old.isError).toBe(true);
    expect(old.content[0].text).toBe('The text of old.md is not stored. Re ingest the file to read it.');
    expect(JSON.parse(old.content[1].text)).toEqual({ code: 'TEXT_NOT_STORED' });
  });

  it('checks its arguments and counts against the MCP budget', async () => {
    const { app } = make();
    expect((await rpc(app, 'get_document', {})).json().result.isError).toBe(true);
    expect((await rpc(app, 'get_document', { source_path: 'a.md', extra: 1 })).json().result.content[0].text).toContain('Unexpected argument');
    const limited = buildApp(new RagService(new MemoryRepository(), new FakeEmbedder(8, 50)), undefined, process.env, undefined, { ...DEFAULT_REQUEST_LIMITS, mcpPerWindow: 1 });
    await rpc(limited, 'get_document', { source_path: 'a.md' });
    const second = (await rpc(limited, 'get_document', { source_path: 'a.md' })).json().result;
    expect(JSON.parse(second.content[1].text).code).toBe('RATE_LIMITED');
  });
});

async function idOf(path: string) { const { FileIdentityResolver } = await import('@rag/domain'); return (await new FileIdentityResolver().resolve(path)).file_id; }
