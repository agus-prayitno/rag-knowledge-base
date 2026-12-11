import { describe, expect, it, vi } from 'vitest';
import { sha256Hex } from '@rag/domain';
import { buildApp } from './app.js';
import { DEFAULT_REQUEST_LIMITS } from './rate-limit.js';
import { MemoryRepository, type Repository } from './repository.js';
import { toIngestFailure, IngestStageError } from './ingest-failure.js';
import { FakeEmbedder, RagService, type Embedder } from './service.js';

const counting = () => {
  const inner = new FakeEmbedder(8, 50);
  const calls: string[][] = [];
  const embedder: Embedder = { model: inner.model, dimensions: inner.dimensions, get configured() { return inner.configured; }, embed: async (texts, options) => { calls.push(texts); return inner.embed(texts, options); } };
  return { embedder, calls };
};
const paragraphs = (tail: string) => [...Array.from({ length: 40 }, (_unused, i) => `Paragraph ${i} about editing documents in the app. `.repeat(6)), tail].join('\n\n');
const make = () => { const { embedder, calls } = counting(); const repo = new MemoryRepository(); const service = new RagService(repo, embedder); return { repo, service, calls, app: buildApp(service, undefined, process.env, undefined, { ...DEFAULT_REQUEST_LIMITS, ingestPerWindow: 100, mcpPerWindow: 100 }) }; };
const rpc = (app: ReturnType<typeof buildApp>, name: string, args: object) => app.inject({ method: 'POST', url: '/mcp', payload: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } } });
const failureOf = async (promise: Promise<unknown>, path = 'a.md') => { try { await promise; } catch (error) { return toIngestFailure(error, path); } throw new Error('expected a failure'); };

describe('conditional save with expected_text_hash (spec 0011)', () => {
  it('text_hash is the sha256 of the stored text, with an emoji, and null when no text is stored (AC-8)', async () => {
    const { service, repo } = make();
    await service.ingest({ source_path: 'a.md', content: 'Hello 😀 wörld\r\nline' });
    const doc = await service.document('a.md');
    expect(doc.text_hash).toBe(await sha256Hex('Hello 😀 wörld\nline'));
    expect(doc.text_hash).toMatch(/^[0-9a-f]{64}$/);
    await repo.replace([{ point_id: 'p', file_id: 'x', chunk_index: 0, content_hash: 'h', text: 't', embedding: new Array(8).fill(0), source_path: 'old.md', source_name: 'old.md', content_size: 1, embedding_model: 'fake-embedding' }]);
    const old = (await service.documents()).find((d) => d.source_path === 'old.md');
    expect(old?.has_text).toBe(false);
    expect(Object.keys(old ?? {})).not.toContain('text_hash');
  });

  it('saves when the hash matches, embeds only the changed chunks and keeps tag and date (AC-3)', async () => {
    const { service, calls } = make();
    await service.ingest({ source_path: 'docs/a.md', content: paragraphs('end one'), tag: 'keepme', event_date: '2026-01-02', date_kind: 'closed' });
    const before = await service.document('docs/a.md');
    const embedded = calls.flat().length;
    const saved = await service.ingest({ source_path: 'docs/a.md', source_name: before.source_name, content: paragraphs('end two'), expected_text_hash: before.text_hash! });
    expect(saved.reused_chunks).toBeGreaterThan(0);
    expect(calls.flat().length - embedded).toBeLessThan(before.chunk_count);
    const after = await service.document('docs/a.md');
    expect(after.content).toBe(paragraphs('end two'));
    expect(after.text_hash).not.toBe(before.text_hash);
    expect(after).toMatchObject({ tag: 'keepme', event_date: '2026-01-02', date_kind: 'closed' });
  });

  it('a stale save fails EDIT_CONFLICT with no embed call and nothing stored (AC-4)', async () => {
    const { service, calls } = make();
    await service.ingest({ source_path: 'a.md', content: 'first text' });
    const stale = (await service.document('a.md')).text_hash!;
    await service.ingest({ source_path: 'a.md', content: 'someone else changed it' });
    const embedded = calls.length;
    const failure = await failureOf(service.ingest({ source_path: 'a.md', content: 'my edit', expected_text_hash: stale }));
    expect(failure).toMatchObject({ code: 'EDIT_CONFLICT', stage: 'validate', retryable: false });
    expect(calls.length).toBe(embedded);
    expect((await service.document('a.md')).content).toBe('someone else changed it');
  });

  it('a missing document fails NOT_FOUND and a document with no text fails VALIDATION_ERROR (AC-8)', async () => {
    const { service, repo } = make();
    const hash = await sha256Hex('x');
    expect(await failureOf(service.ingest({ source_path: 'gone.md', content: 'x', expected_text_hash: hash }), 'gone.md')).toMatchObject({ code: 'NOT_FOUND', retryable: false });
    await repo.replace([{ point_id: 'p', file_id: (await sha256Hex('old.md')), chunk_index: 0, content_hash: 'h', text: 't', embedding: new Array(8).fill(0), source_path: 'old.md', source_name: 'old.md', content_size: 1, embedding_model: 'fake-embedding' }]);
    expect(await failureOf(service.ingest({ source_path: 'old.md', content: 'x', expected_text_hash: hash }), 'old.md')).toMatchObject({ code: 'VALIDATION_ERROR', stage: 'validate' });
  });

  it('a malformed hash is VALIDATION_ERROR in the service (AC-8)', async () => {
    const { service } = make();
    for (const bad of ['abc', 'A'.repeat(64), 5 as unknown as string]) {
      expect(await failureOf(service.ingest({ source_path: 'a.md', content: 'x', expected_text_hash: bad }))).toMatchObject({ code: 'VALIDATION_ERROR' });
    }
  });

  it('a size limit fails as validate before the conflict check (AC-10)', async () => {
    const { service } = make();
    const failure = await failureOf(service.ingest({ source_path: 'a.md', content: 'x'.repeat(1_048_577), expected_text_hash: 'f'.repeat(64) }));
    expect(failure).toMatchObject({ code: 'LIMIT_EXCEEDED', stage: 'validate' });
  });

  it('two saves with the same base: exactly one wins, even when both pass the pre check (AC-4)', async () => {
    const { service, repo } = make();
    await service.ingest({ source_path: 'a.md', content: 'base text' });
    const base = (await service.document('a.md')).text_hash!;
    // Both saves read the stored text before either writes: hold the pre check open until both have started.
    let arrived = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const textOf = repo.textOf.bind(repo);
    vi.spyOn(repo, 'textOf').mockImplementation(async (id) => { const value = await textOf(id); arrived += 1; if (arrived === 2) release(); await gate; return value; });
    const results = await Promise.allSettled([
      service.ingest({ source_path: 'a.md', content: 'edit from Ann', expected_text_hash: base }),
      service.ingest({ source_path: 'a.md', content: 'edit from Bob', expected_text_hash: base }),
    ]);
    const ok = results.filter((r) => r.status === 'fulfilled');
    const bad = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
    expect(ok).toHaveLength(1);
    expect(bad).toHaveLength(1);
    expect(toIngestFailure(bad[0].reason, 'a.md')).toMatchObject({ code: 'EDIT_CONFLICT', stage: 'store', retryable: false });
    expect(['edit from Ann', 'edit from Bob']).toContain((await service.document('a.md')).content);
  });

  it('a document deleted during embedding is not recreated and the save fails NOT_FOUND (AC-4)', async () => {
    const { repo } = make();
    const inner = new FakeEmbedder(8, 50);
    const holder: { service?: RagService } = {};
    const embedder: Embedder = { model: inner.model, dimensions: inner.dimensions, get configured() { return true; }, embed: async (texts, options) => { await holder.service!.delete('a.md'); return inner.embed(texts, options); } };
    const service = new RagService(repo, embedder);
    holder.service = service;
    await new RagService(repo, new FakeEmbedder(8, 50)).ingest({ source_path: 'a.md', content: 'base text' });
    const base = (await service.document('a.md')).text_hash!;
    const failure = await failureOf(service.ingest({ source_path: 'a.md', content: 'edited text that needs a new vector', expected_text_hash: base }));
    expect(failure).toMatchObject({ code: 'NOT_FOUND', stage: 'store', retryable: false });
    expect(await repo.documents()).toHaveLength(0);
  });

  it('a failed embed leaves the old text and chunks, and the same save works again (AC-6)', async () => {
    const { repo } = make();
    const base = new RagService(repo, new FakeEmbedder(8, 50));
    await base.ingest({ source_path: 'a.md', content: 'original text' });
    const hash = (await base.document('a.md')).text_hash!;
    const inner = new FakeEmbedder(8, 50);
    let fail = true;
    const flaky: Embedder = { model: inner.model, dimensions: inner.dimensions, get configured() { return true; }, embed: async (texts, options) => { if (fail) throw new Error('boom'); return inner.embed(texts, options); } };
    const service = new RagService(repo, flaky);
    expect(await failureOf(service.ingest({ source_path: 'a.md', content: 'new text', expected_text_hash: hash }))).toMatchObject({ stage: 'embed' });
    expect((await base.document('a.md')).content).toBe('original text');
    fail = false;
    await service.ingest({ source_path: 'a.md', content: 'new text', expected_text_hash: hash });
    expect((await base.document('a.md')).content).toBe('new text');
  });

  it('a database error in the pre check is a retryable store failure (AC-6)', async () => {
    const { repo, service } = make();
    vi.spyOn(repo as Repository, 'textOf').mockRejectedValue(new Error('db down'));
    expect(await failureOf(service.ingest({ source_path: 'a.md', content: 'x', expected_text_hash: 'a'.repeat(64) }))).toMatchObject({ code: 'REPOSITORY_ERROR', stage: 'store', retryable: true });
  });

  it('keeps the store stage code of any other RagError and wraps the rest (AC-4)', () => {
    expect(toIngestFailure(new IngestStageError('store', new Error('pg')), 'a.md')).toMatchObject({ code: 'REPOSITORY_ERROR', retryable: true });
  });

  it('REST: a bad hash is a 400 on both routes; a stale save is a failed file, not an HTTP 409 (AC-8)', async () => {
    const { app, service } = make();
    await service.ingest({ source_path: 'a.md', content: 'one' });
    for (const url of ['/api/rag/ingest', '/api/rag/ingest/stream']) {
      for (const bad of ['short', 'A'.repeat(64)]) {
        const r = await app.inject({ method: 'POST', url, payload: { files: [{ source_path: 'a.md', content: 'two', expected_text_hash: bad }] } });
        expect(r.statusCode).toBe(400);
      }
    }
    const stale = 'a'.repeat(64);
    const json = await app.inject({ method: 'POST', url: '/api/rag/ingest', payload: { files: [{ source_path: 'a.md', content: 'two', expected_text_hash: stale }] } });
    expect(json.statusCode).toBe(207);
    expect(json.json().failed[0]).toMatchObject({ code: 'EDIT_CONFLICT', retryable: false });
    const stream = await app.inject({ method: 'POST', url: '/api/rag/ingest/stream', payload: { files: [{ source_path: 'a.md', content: 'two', expected_text_hash: stale }] } });
    expect(stream.body).toContain('event: file_failed');
    expect(stream.body).toContain('EDIT_CONFLICT');
    const doc = await app.inject({ method: 'GET', url: '/api/rag/document?source_path=a.md' });
    expect(doc.json().text_hash).toBe(await sha256Hex('one'));
    const list = await app.inject({ method: 'GET', url: '/api/rag/documents' });
    expect(JSON.stringify(list.json())).not.toContain('text_hash');
  });

  it('MCP: get_document returns text_hash, a save with it works, a stale one is isError with the failure shape (AC-9)', async () => {
    const { app } = make();
    await rpc(app, 'ingest_document', { source_path: 'a.md', content: 'one' });
    const got = (await rpc(app, 'get_document', { source_path: 'a.md' })).json().result;
    const hash = JSON.parse(got.content[0].text).text_hash;
    expect(hash).toBe(await sha256Hex('one'));
    const ok = (await rpc(app, 'ingest_document', { source_path: 'a.md', content: 'two', expected_text_hash: hash })).json().result;
    expect(ok.isError).toBe(false);
    const stale = (await rpc(app, 'ingest_document', { source_path: 'a.md', content: 'three', expected_text_hash: hash })).json().result;
    expect(stale.isError).toBe(true);
    expect(JSON.parse(stale.content[1].text)).toMatchObject({ code: 'EDIT_CONFLICT', stage: 'validate', retryable: false });
    const bad = (await rpc(app, 'ingest_document', { source_path: 'a.md', content: 'x', expected_text_hash: 'ABC' })).json().result;
    expect(JSON.parse(bad.content[1].text)).toMatchObject({ code: 'VALIDATION_ERROR' });
    const tools = (await app.inject({ method: 'POST', url: '/mcp', payload: { jsonrpc: '2.0', id: 1, method: 'tools/list' } })).json().result.tools;
    expect(tools.find((t: { name: string }) => t.name === 'ingest_document').inputSchema.properties.expected_text_hash).toBeDefined();
  });

  it('logs no draft text or hash during a save (AC-13)', async () => {
    const lines: string[] = [];
    const logger = { info: (o: unknown) => lines.push(JSON.stringify(o)), warn: (o: unknown) => lines.push(JSON.stringify(o)), error: (o: unknown) => lines.push(JSON.stringify(o)) };
    const repo = new MemoryRepository();
    const service = new RagService(repo, new FakeEmbedder(8, 50), undefined, { logger: logger as never });
    await service.ingest({ source_path: 'a.md', content: 'secret draft one' });
    const hash = (await service.document('a.md')).text_hash!;
    await service.ingest({ source_path: 'a.md', content: 'secret draft two', expected_text_hash: hash });
    await failureOf(service.ingest({ source_path: 'a.md', content: 'secret draft three', expected_text_hash: hash }));
    const all = lines.join('\n');
    expect(all).not.toContain('secret');
    expect(all).not.toContain(hash);
  });
});
