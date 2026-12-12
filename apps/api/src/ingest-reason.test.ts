import { describe, expect, it, vi } from 'vitest';
import { FileIdentityResolver, RagError, conflictError, notFoundError, repositoryError, validationError } from '@rag/domain';
import { buildApp } from './app.js';
import { IngestStageError, toIngestFailure } from './ingest-failure.js';
import { ProviderError, type ProviderErrorKind } from './provider.js';
import { DEFAULT_REQUEST_LIMITS } from './rate-limit.js';
import { MemoryRepository } from './repository.js';
import { FakeEmbedder, RagService, type Embedder } from './service.js';

// Spec 0012: a failed ingest file carries an optional `reason`, so nothing reads message text.
const failing = (kind: ProviderErrorKind): Embedder => {
  const inner = new FakeEmbedder(8, 50);
  return { model: inner.model, dimensions: inner.dimensions, get configured() { return true; }, embed: async () => { throw new ProviderError(kind, 'embed', undefined, { attempts: 1, retryable: kind === 'timeout' }); } };
};
const build = (embedder: Embedder, repo = new MemoryRepository()) => ({ repo, app: buildApp(new RagService(repo, embedder), undefined, process.env, undefined, { ...DEFAULT_REQUEST_LIMITS, ingestPerWindow: 100, mcpPerWindow: 100 }) });
const rpc = (app: ReturnType<typeof buildApp>, args: object) => app.inject({ method: 'POST', url: '/mcp', payload: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'ingest_document', arguments: args } } });
const kinds: ProviderErrorKind[] = ['timeout', 'rate_limited', 'daily_quota', 'provider_failed', 'not_configured'];

describe('RagError.reason', () => {
  it('is kept when given and absent otherwise', () => {
    expect(validationError('x', 'text_not_stored').reason).toBe('text_not_stored');
    expect(validationError('x').reason).toBeUndefined();
    expect(new ProviderError('daily_quota', 'embed').reason).toBe('daily_quota');
  });
});

describe('toIngestFailure reason (AC-2, AC-3, AC-4)', () => {
  it.each(kinds)('an embed ProviderError %s becomes the reason, retryable or not', (kind) => {
    const failure = toIngestFailure(new IngestStageError('embed', new ProviderError(kind, 'embed', undefined, { retryable: kind === 'timeout' })), 'a.md');
    expect(failure).toMatchObject({ code: 'EMBEDDING_PROVIDER_ERROR', stage: 'embed', reason: kind });
  });

  it('text_not_stored passes through at validate', () => {
    expect(toIngestFailure(new IngestStageError('validate', validationError('x', 'text_not_stored')), 'a.md')).toMatchObject({ code: 'VALIDATION_ERROR', retryable: false, reason: 'text_not_stored' });
  });

  it('every other failure has no reason key', () => {
    const others = [
      new IngestStageError('validate', validationError('bad')),
      new IngestStageError('validate', notFoundError('n')),
      new IngestStageError('validate', conflictError('c')),
      new IngestStageError('store', conflictError('c')),
      new IngestStageError('store', repositoryError('db')),
      new IngestStageError('store', new Error('plain')),
      new IngestStageError('embed', new RagError('EMBEDDING_PROVIDER_ERROR', 'bad size', 502)),
      new Error('plain'),
    ];
    for (const error of others) expect('reason' in toIngestFailure(error, 'a.md')).toBe(false);
  });

  it('copies the reason of a plain RagError that fell through at embed, and keeps the code (AC-3)', () => {
    const failure = toIngestFailure(new IngestStageError('embed', new RagError('EMBEDDING_PROVIDER_ERROR', 'bad size', 502, 'provider_failed')), 'a.md');
    expect(failure).toMatchObject({ code: 'EMBEDDING_PROVIDER_ERROR', retryable: false, reason: 'provider_failed' });
  });

  it('an unwrapped validation error at stage validate keeps its reason', () => {
    expect(toIngestFailure(validationError('x', 'text_not_stored'), 'a.md')).toMatchObject({ stage: 'validate', reason: 'text_not_stored' });
  });

  it('never copies a reason at the store stage', () => {
    expect('reason' in toIngestFailure(new IngestStageError('store', validationError('x', 'text_not_stored')), 'a.md')).toBe(false);
  });
});

describe('reason on every surface (AC-1, AC-2)', () => {
  it('daily quota: stream file_failed, 207 failed[] and MCP all carry it', async () => {
    const { app } = build(failing('daily_quota'));
    const file = { source_path: 'a.md', content: 'hello world' };
    const stream = await app.inject({ method: 'POST', url: '/api/rag/ingest/stream', payload: { files: [file] } });
    expect(stream.body).toMatch(/event: file_failed\ndata: .*"reason":"daily_quota"/);
    const json = await app.inject({ method: 'POST', url: '/api/rag/ingest', payload: { files: [file] } });
    expect(json.statusCode).toBe(207);
    expect(json.json().failed[0]).toMatchObject({ code: 'EMBEDDING_PROVIDER_ERROR', retryable: false, reason: 'daily_quota' });
    const mcp = (await rpc(app, file)).json().result;
    expect(mcp.isError).toBe(true);
    expect(JSON.parse(mcp.content[1].text)).toMatchObject({ code: 'EMBEDDING_PROVIDER_ERROR', retryable: false, reason: 'daily_quota' });
  });

  it('a timeout carries its own reason in MCP', async () => {
    const { app } = build(failing('timeout'));
    const mcp = (await rpc(app, { source_path: 'a.md', content: 'hello' })).json().result;
    expect(JSON.parse(mcp.content[1].text)).toMatchObject({ reason: 'timeout', retryable: true });
  });
});

describe('text_not_stored on every surface (AC-3)', () => {
  const seed = async () => {
    const built = build(new FakeEmbedder(8, 50));
    // A document stored without text, as before migration 004.
    const { file_id } = await new FileIdentityResolver().resolve('old.md');
    await built.repo.replace([{ point_id: 'p', file_id, chunk_index: 0, content_hash: 'h', text: 't', embedding: new Array(8).fill(0), source_path: 'old.md', source_name: 'old.md', content_size: 1, embedding_model: 'fake-embedding' }]);
    return built;
  };
  const edit = { source_path: 'old.md', content: 'edited', expected_text_hash: 'a'.repeat(64) };

  it('stream, 207 and MCP', async () => {
    const { app } = await seed();
    const stream = await app.inject({ method: 'POST', url: '/api/rag/ingest/stream', payload: { files: [edit] } });
    expect(stream.body).toMatch(/event: file_failed\ndata: .*"reason":"text_not_stored"/);
    const json = await app.inject({ method: 'POST', url: '/api/rag/ingest', payload: { files: [edit] } });
    expect(json.json().failed[0]).toMatchObject({ code: 'VALIDATION_ERROR', stage: 'validate', retryable: false, reason: 'text_not_stored' });
    const mcp = (await rpc(app, edit)).json().result;
    expect(JSON.parse(mcp.content[1].text)).toMatchObject({ code: 'VALIDATION_ERROR', stage: 'validate', retryable: false, reason: 'text_not_stored' });
  });

  it('a stale hash on a stored document stays EDIT_CONFLICT with no reason', async () => {
    const { app } = build(new FakeEmbedder(8, 50));
    await app.inject({ method: 'POST', url: '/api/rag/ingest', payload: { files: [{ source_path: 'a.md', content: 'one' }] } });
    const json = await app.inject({ method: 'POST', url: '/api/rag/ingest', payload: { files: [{ source_path: 'a.md', content: 'two', expected_text_hash: 'b'.repeat(64) }] } });
    expect(json.json().failed[0]).toMatchObject({ code: 'EDIT_CONFLICT' });
    expect('reason' in json.json().failed[0]).toBe(false);
  });
});

describe('other surfaces are unchanged (AC-7)', () => {
  it('an error body carries no reason', async () => {
    const { app } = build(new FakeEmbedder(8, 50));
    const res = await app.inject({ method: 'POST', url: '/api/rag/tag', payload: { source_path: 'missing.md', tag: 'x' } });
    expect(res.statusCode).toBe(404);
    expect(JSON.stringify(res.json())).not.toContain('reason');
  });
});

describe('Ingest finished log (AC-8)', () => {
  it('a failed file logs its reason and never its text', async () => {
    const log = { warn: vi.fn(), info: vi.fn() };
    const service = new RagService(new MemoryRepository(), failing('daily_quota'), undefined, { logger: log });
    await service.batch([{ source_path: 'a.md', content: 'secret document body' }]);
    const line = log.info.mock.calls.map((call) => call[0]).find((details) => details.op === 'ingest');
    expect(line).toMatchObject({ outcome: 'failed', stage: 'embed', reason: 'daily_quota' });
    expect(JSON.stringify(log.info.mock.calls)).not.toContain('secret document body');
  });

  it('a file with no reason logs none', async () => {
    const log = { warn: vi.fn(), info: vi.fn() };
    await new RagService(new MemoryRepository(), new FakeEmbedder(8, 50), undefined, { logger: log }).batch([{ source_path: 'a.pdf', content: 'x' }]);
    const line = log.info.mock.calls.map((call) => call[0]).find((details) => details.op === 'ingest');
    expect(line).toMatchObject({ outcome: 'failed' });
    expect('reason' in line).toBe(false);
  });
});
