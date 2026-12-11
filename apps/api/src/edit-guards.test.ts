import { describe, expect, it } from 'vitest';
import type { Pool } from 'pg';
import { conflictError, notFoundError, repositoryError, sha256Hex, toErrorEnvelope } from '@rag/domain';
import { buildApp } from './app.js';
import { IngestStageError, toIngestFailure } from './ingest-failure.js';
import { DEFAULT_REQUEST_LIMITS } from './rate-limit.js';
import { MemoryRepository, PgRepository, type Point } from './repository.js';
import { FakeEmbedder, RagService } from './service.js';

const point = (text = 'new'): Point => ({ point_id: 'p', file_id: 'f', chunk_index: 0, content_hash: 'h', text, embedding: [1, 0], source_path: 'a.md', source_name: 'a.md', content_size: text.length, embedding_model: 'm' });
const stream = (app: ReturnType<typeof buildApp>, file: object) => app.inject({ method: 'POST', url: '/api/rag/ingest/stream', payload: { files: [file] } });

/** A pool that records each statement and answers the way the test says. */
function fakePool(answer: (sql: string) => { rows: unknown[] } | Error) {
  const statements: string[] = [];
  const released: boolean[] = [];
  const pool = { connect: async () => ({
    query: async (sql: string) => { statements.push(sql.split(' ')[0]); const out = answer(sql); if (out instanceof Error) throw out; return out; },
    release: () => { released.push(true); },
  }) } as unknown as Pool;
  return { pool, statements, released };
}

describe('EDIT_CONFLICT error and failure mapping (AC-4)', () => {
  it('conflictError is a 409 that keeps its own code in the error envelope', () => {
    expect(toErrorEnvelope(conflictError('changed'))).toEqual({ status: 409, error: { code: 'EDIT_CONFLICT', message: 'changed' } });
  });

  it('at stage store a RagError other than REPOSITORY_ERROR keeps its code and is not retryable', () => {
    expect(toIngestFailure(new IngestStageError('store', conflictError('c')), 'a.md')).toMatchObject({ code: 'EDIT_CONFLICT', stage: 'store', retryable: false });
    expect(toIngestFailure(new IngestStageError('store', notFoundError('n')), 'a.md')).toMatchObject({ code: 'NOT_FOUND', stage: 'store', retryable: false });
    expect(toIngestFailure(new IngestStageError('store', repositoryError('db')), 'a.md')).toMatchObject({ code: 'REPOSITORY_ERROR', retryable: true });
  });
});

describe('PgRepository conditional replace under a fake pool (AC-4, AC-6)', () => {
  it('a hash mismatch rolls back, releases the client and rethrows EDIT_CONFLICT unwrapped, without inserting', async () => {
    const old = { event_date: null, date_kind: null, tag: null, content: 'stored text' };
    const { pool, statements, released } = fakePool((sql) => (sql.startsWith('delete') ? { rows: [old] } : { rows: [] }));
    await expect(new PgRepository(pool, 2).replace([point()], { date: 'keep' }, { tag: 'keep', fallback: null }, 'new', 'f'.repeat(64))).rejects.toMatchObject({ code: 'EDIT_CONFLICT' });
    expect(statements).toEqual(['begin', 'delete', 'rollback']);
    expect(released).toHaveLength(1);
  });

  it('a stored text that is null never matches a hash', async () => {
    const old = { event_date: null, date_kind: null, tag: null, content: null };
    const { pool } = fakePool((sql) => (sql.startsWith('delete') ? { rows: [old] } : { rows: [] }));
    await expect(new PgRepository(pool, 2).replace([point()], undefined, undefined, 'new', await sha256Hex('x'))).rejects.toMatchObject({ code: 'EDIT_CONFLICT' });
  });

  it('no row from the delete: a row that appears on the re select is EDIT_CONFLICT, none is NOT_FOUND, and nothing is inserted', async () => {
    for (const [again, code] of [[[{ content: 'someone else' }], 'EDIT_CONFLICT'], [[], 'NOT_FOUND']] as const) {
      const { pool, statements } = fakePool((sql) => (sql.startsWith('select content') ? { rows: [...again] } : { rows: [] }));
      await expect(new PgRepository(pool, 2).replace([point()], undefined, undefined, 'new', 'a'.repeat(64))).rejects.toMatchObject({ code });
      expect(statements).toEqual(['begin', 'delete', 'select', 'rollback']);
    }
  });

  it('a database failure is still wrapped as REPOSITORY_ERROR, not mistaken for a refusal', async () => {
    const { pool, statements } = fakePool((sql) => (sql.startsWith('delete') ? new Error('connection reset') : { rows: [] }));
    await expect(new PgRepository(pool, 2).replace([point()], undefined, undefined, 'new', 'a'.repeat(64))).rejects.toMatchObject({ code: 'REPOSITORY_ERROR' });
    expect(statements.at(-1)).toBe('rollback');
  });

  it('with no hash a missing row still inserts as before', async () => {
    const { pool, statements } = fakePool(() => ({ rows: [] }));
    await new PgRepository(pool, 2).replace([point()]);
    expect(statements).toEqual(['begin', 'delete', 'insert', 'insert', 'commit']);
  });
});

describe('MemoryRepository conditional replace and textOf (AC-4, AC-8)', () => {
  it('textOf tells a missing document, a document without text, and a stored text apart', async () => {
    const repo = new MemoryRepository();
    expect(await repo.textOf('f')).toBeUndefined();
    await repo.replace([point()]);
    expect(await repo.textOf('f')).toBeNull();
    await repo.replace([point()], undefined, undefined, 'stored');
    expect(await repo.textOf('f')).toBe('stored');
  });

  it('a hash save on a missing document is NOT_FOUND and creates nothing; a stale one changes nothing', async () => {
    const repo = new MemoryRepository();
    await expect(repo.replace([point()], undefined, undefined, 'new', 'a'.repeat(64))).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(await repo.documents()).toHaveLength(0);
    await repo.replace([point('old')], undefined, undefined, 'old text');
    await expect(repo.replace([point('x')], undefined, undefined, 'x', 'a'.repeat(64))).rejects.toMatchObject({ code: 'EDIT_CONFLICT' });
    expect(await repo.textOf('f')).toBe('old text');
    await repo.replace([point('y')], undefined, undefined, 'y text', await sha256Hex('old text'));
    expect(await repo.textOf('f')).toBe('y text');
  });
});

describe('a save obeys the ingest rules unchanged (AC-10)', () => {
  const make = (limits = {}) => {
    const service = new RagService(new MemoryRepository(), new FakeEmbedder(8, 50));
    return { service, app: buildApp(service, undefined, process.env, undefined, { ...DEFAULT_REQUEST_LIMITS, ...limits }) };
  };

  it('the ingest budget refuses a conditional save with 429 and a retry hint before any work', async () => {
    const { app, service } = make({ ingestPerWindow: 2 });
    await service.ingest({ source_path: 'a.md', content: 'one' });
    const hash = (await service.document('a.md')).text_hash!;
    const file = { source_path: 'a.md', content: 'two', expected_text_hash: hash };
    expect((await stream(app, file)).statusCode).toBe(200);
    expect((await stream(app, { ...file, expected_text_hash: await sha256Hex('two') })).statusCode).toBe(200);
    const refused = await stream(app, file);
    expect(refused.statusCode).toBe(429);
    expect(refused.json().error).toMatchObject({ code: 'RATE_LIMITED' });
    expect(Number(refused.headers['retry-after'])).toBeGreaterThan(0);
  });

  it('a draft over the byte limit fails as validate on the stream before the conflict check', async () => {
    const { app, service } = make({ ingestPerWindow: 100 });
    await service.ingest({ source_path: 'a.md', content: 'one' });
    const response = await stream(app, { source_path: 'a.md', content: 'x'.repeat(1_048_577), expected_text_hash: 'f'.repeat(64) });
    expect(response.body).toContain('"code":"LIMIT_EXCEEDED"');
    expect(response.body).toContain('"stage":"validate"');
    expect(response.body).not.toContain('EDIT_CONFLICT');
  });

  it('a save leaves tag and date alone when none are sent (AC-3)', async () => {
    const { service } = make({ ingestPerWindow: 100 });
    await service.ingest({ source_path: 'docs/a.md', content: 'one', tag: 'keep', event_date: '2026-03-04', date_kind: 'occurred' });
    const before = await service.document('docs/a.md');
    const saved = await service.ingest({ source_path: 'docs/a.md', source_name: before.source_name, content: 'two', expected_text_hash: before.text_hash! });
    expect(saved).toMatchObject({ tag: 'keep', event_date: '2026-03-04', date_kind: 'occurred' });
    expect((await service.document('docs/a.md')).content).toBe('two');
  });
});

describe('review fix: the old text is read only for a conditional save (spec 0011, review 2026-12-11)', () => {
  const capture = () => {
    const sql: string[] = [];
    const pool = { connect: async () => ({ query: async (q: string) => { sql.push(q); return { rows: q.startsWith('delete') ? [{ event_date: null, date_kind: null, tag: null, content: 'old' }] : [] }; }, release: () => undefined }) } as unknown as Pool;
    return { pool, deleteSql: () => sql.find((q) => q.startsWith('delete'))! };
  };

  it('a plain replace does not return the stored text from the delete', async () => {
    const { pool, deleteSql } = capture();
    await new PgRepository(pool, 2).replace([point()], undefined, undefined, 'new');
    expect(deleteSql()).not.toMatch(/\bcontent\b/);
  });

  it('a conditional replace still reads it for the check under the row lock', async () => {
    const { pool, deleteSql } = capture();
    await new PgRepository(pool, 2).replace([point()], undefined, undefined, 'new', await sha256Hex('old'));
    expect(deleteSql()).toMatch(/\bcontent\b/);
  });
});
