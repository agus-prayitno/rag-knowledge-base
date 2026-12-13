import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Pool } from 'pg';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { sha256Hex } from '@rag/domain';
import { PgRepository, type Point } from './repository.js';

const adminUrl = process.env.RAG_TEST_ADMIN_URL;
// In CI a missing URL (a typo in the workflow) must fail, never skip quietly.
const requiredInCi = process.env.CI === 'true' && !adminUrl;
const suite = adminUrl || requiredInCi ? describe : describe.skip;
const database = `rag_integration_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
const quote = (identifier: string) => `"${identifier.replaceAll('"', '""')}"`;
const unitVector = (dimension = 0) => Array.from({ length: 1536 }, (_unused, index) => index === dimension ? 1 : 0);
// The teardown below terminates every backend of the temporary database. pg-pool re emits a client error as a pool
// 'error' event, and an event emitter with no listener throws, so a FATAL 57P01 on a connection that is still closing
// would surface as an uncaught exception that fails the run.
const ignoreTeardownErrors = (pool: Pool) => pool.on('error', () => undefined);
const point = (overrides: Partial<Point> = {}): Point => ({
  point_id: 'point-1', file_id: 'file-1', chunk_index: 0, content_hash: 'hash-1', text: 'integration text', embedding: unitVector(),
  source_path: 'test/a.md', source_name: 'a.md', content_size: 16, embedding_model: 'gemini-embedding-2', ...overrides,
});

suite('PostgreSQL pgvector repository', () => {
  let admin: Pool;
  let pool: Pool;
  let repo: PgRepository;
  let databaseCreated = false;

  beforeAll(async () => {
    if (requiredInCi) throw new Error('RAG_TEST_ADMIN_URL must be set when CI=true');
    admin = new Pool({ connectionString: adminUrl });
    ignoreTeardownErrors(admin);
    await admin.query(`create database ${quote(database)}`);
    databaseCreated = true;
    const url = new URL(adminUrl!);
    url.pathname = `/${database}`;
    pool = new Pool({ connectionString: url.toString() });
    ignoreTeardownErrors(pool);
    // Run every migration twice: the runner has no history ledger, so each file must be safe to rerun.
    for (let run = 0; run < 2; run++) {
      for (const file of ['001_rag.sql', '002_document_dates.sql', '003_chunk_reuse.sql', '004_document_text.sql']) {
        await pool.query(await readFile(fileURLToPath(new URL(`../../../migrations/${file}`, import.meta.url)), 'utf8'));
      }
    }
    repo = new PgRepository(pool, 1536);
  });

  afterAll(async () => {
    await pool?.end();
    if (admin && databaseCreated) {
      await admin.query('select pg_terminate_backend(pid) from pg_stat_activity where datname=$1 and pid <> pg_backend_pid()', [database]);
      await admin.query(`drop database if exists ${quote(database)}`);
    }
    await admin?.end();
  });

  it('persists replacement chunks, searches nearest vectors, and updates document tags', async () => {
    await repo.replace([point(), point({ point_id: 'point-2', chunk_index: 1, text: 'second chunk', content_hash: 'hash-2', embedding: unitVector(1) })]);
    expect((await repo.search(unitVector(), 2)).map((hit) => hit.text)).toEqual(['integration text', 'second chunk']);
    expect((await repo.documents())[0]).toMatchObject({ file_id: 'file-1', chunk_count: 2, tag: null });
    await repo.tag('file-1', 'guide');
    expect(await repo.getTag('file-1')).toBe('guide');
    expect((await repo.documents())[0].tag).toBe('guide');
  });

  it('rolls back a failed replacement and retains the previously indexed document', async () => {
    await repo.replace([point({ point_id: 'stable-point', text: 'stable content' })]);
    await expect(repo.replace([
      point({ point_id: 'duplicate-point', text: 'first replacement chunk' }),
      point({ point_id: 'duplicate-point', chunk_index: 1, text: 'second replacement chunk' }),
    ])).rejects.toMatchObject({ code: 'REPOSITORY_ERROR' });
    expect((await repo.search(unitVector(), 5)).map((hit) => hit.text)).toEqual(['stable content']);
    expect((await repo.documents())[0]).toMatchObject({ chunk_count: 1, source_path: 'test/a.md' });
  });

  it('keeps the stored tag on a keep replace and leaves it alone when a replace fails', async () => {
    await repo.replace([point({ point_id: 'tag-1' })], undefined, { tag: 'set', value: 'guide' });
    expect(await repo.replace([point({ point_id: 'tag-2' })], undefined, { tag: 'keep', fallback: 'folder' })).toMatchObject({ tag: 'guide' });
    await expect(repo.replace([
      point({ point_id: 'dup' }),
      point({ point_id: 'dup', chunk_index: 1 }),
    ], undefined, { tag: 'set', value: 'other' })).rejects.toMatchObject({ code: 'REPOSITORY_ERROR' });
    expect(await repo.getTag('file-1')).toBe('guide');
  });

  it('stores dates, keeps them on re ingest, and filters search by an exact range', async () => {
    const day = (n: number) => `2026-03-${String(n).padStart(2, '0')}`;
    const doc = (id: string, dim: number, chunks = 1) => Array.from({ length: chunks }, (_unused, index) => point({ point_id: `${id}-${index}`, file_id: id, chunk_index: index, source_path: `dated/${id}.md`, text: `${id} chunk ${index}`, embedding: unitVector(dim + index) }));
    expect(await repo.replace(doc('d-in-1', 10, 12), { date: 'set', value: day(10), kind: 'closed' })).toEqual({ event_date: day(10), date_kind: 'closed', tag: null });
    await repo.replace(doc('d-in-2', 30, 12), { date: 'set', value: day(31), kind: 'occurred' });
    await repo.replace(doc('d-before', 50), { date: 'set', value: '2026-02-28', kind: null });
    await repo.replace(doc('d-after', 60), { date: 'set', value: '2026-04-01', kind: null });
    await repo.replace(doc('d-undated', 70));
    // Re ingest without a date keeps it.
    expect(await repo.replace(doc('d-in-1', 10, 12))).toEqual({ event_date: day(10), date_kind: 'closed', tag: null });
    const hits = await repo.search(unitVector(10), 20, { from: day(1), to: day(31) });
    expect(new Set(hits.map((hit) => hit.file_id))).toEqual(new Set(['d-in-1', 'd-in-2']));
    expect(hits).toHaveLength(20);
    expect(hits[0]).toMatchObject({ file_id: 'd-in-1', event_date: day(10), date_kind: 'closed' });
    const openEnded = await repo.search(unitVector(10), 5, { from: day(31) });
    expect(openEnded).toHaveLength(5);
    expect(openEnded.every((hit) => ['d-in-2', 'd-after'].includes(hit.file_id))).toBe(true);
    expect((await repo.search(unitVector(10), 50, { to: '2026-02-28' })).map((hit) => hit.file_id)).toEqual(['d-before']);
    // No range ignores dates entirely and still carries them.
    expect((await repo.search(unitVector(10), 1))[0]).toMatchObject({ event_date: day(10) });
    expect(await repo.setDate('d-in-1', { date: 'set', value: day(11), kind: 'keep' })).toEqual({ event_date: day(11), date_kind: 'closed' });
    expect(await repo.setDate('d-in-1', { date: 'clear' })).toEqual({ event_date: null, date_kind: null });
    expect(await repo.setDate('d-in-1', { date: 'set', value: day(12), kind: 'keep' })).toEqual({ event_date: day(12), date_kind: null });
    await expect(repo.setDate('nope', { date: 'keep' })).rejects.toMatchObject({ code: 'NOT_FOUND' });
    const listed = (await repo.documents()).find((document) => document.file_id === 'd-in-2');
    expect(listed).toMatchObject({ event_date: day(31), date_kind: 'occurred' });
  });

  it('finds stored vectors by hash and model, and backfills null models on a rerun', async () => {
    await repo.replace([point({ point_id: 'r1', file_id: 'reuse', source_path: 'test/reuse.md', content_hash: 'hash-r', embedding: unitVector(3) })]);
    const found = await repo.findEmbeddings(['hash-r', 'missing'], 'gemini-embedding-2');
    expect([...found.keys()]).toEqual(['hash-r']);
    expect(found.get('hash-r')).toEqual(unitVector(3));
    expect((await repo.findEmbeddings(['hash-r'], 'other-model')).size).toBe(0);
    await pool.query("update rag_chunks set embedding_model = null where point_id = 'r1'");
    expect((await repo.findEmbeddings(['hash-r'], 'gemini-embedding-2')).size).toBe(0);
    await pool.query(await readFile(fileURLToPath(new URL('../../../migrations/003_chunk_reuse.sql', import.meta.url)), 'utf8'));
    expect((await repo.findEmbeddings(['hash-r'], 'gemini-embedding-2')).size).toBe(1);
  });

  it('stores the text with its chunk ranges and reads them back in one statement (AC-5, AC-15)', async () => {
    const text = 'alpha beta\ngamma';
    await repo.replace([point({ point_id: 't1', file_id: 'txt', source_path: 'test/t.md', content_size: 16, char_start: 0, char_end: 10 }), point({ point_id: 't2', file_id: 'txt', source_path: 'test/t.md', chunk_index: 1, content_hash: 'hash-t2', text: 'gamma', char_start: 11, char_end: 16, embedding: unitVector(2) })], undefined, undefined, text);
    const doc = await repo.document('txt');
    expect(doc).toMatchObject({ has_text: true, content: text, size_bytes: 16, chunks: [{ chunk_index: 0, char_start: 0, char_end: 10 }, { chunk_index: 1, char_start: 11, char_end: 16 }] });
    expect((await repo.documents()).find((row) => row.file_id === 'txt')).toMatchObject({ has_text: true });
    expect('content' in (await repo.documents())[0]).toBe(false);
    // A document written without text (the old way) reads as no text and no ranges.
    await repo.replace([point({ point_id: 'old1', file_id: 'old', source_path: 'test/old.md' })]);
    expect(await repo.document('old')).toMatchObject({ has_text: false, content: null, chunks: [] });
    expect(await repo.document('missing')).toBeUndefined();
    await expect(pool.query("update rag_chunks set char_start = 5, char_end = 5 where point_id = 't1'")).rejects.toThrow();
  });

  it('a conditional replace stores only when the stored text still has the base hash, and never recreates a deleted document (spec 0011, AC-4)', async () => {
    const first = 'Hello 😀 wörld\nline';
    const put = (text: string, hash?: string, id = 'ed') => repo.replace([point({ point_id: `${id}-${text.length}`, file_id: id, source_path: `test/${id}.md`, content_size: text.length, char_start: 0, char_end: text.length, text })], { date: 'keep' }, { tag: 'keep', fallback: 'kept' }, text, hash);
    await put(first);
    // The text read back from PostgreSQL hashes the same as the JavaScript string, emoji included.
    const stored = await repo.textOf('ed');
    expect(stored).toBe(first);
    const base = await sha256Hex(first);
    await expect(put('stale edit', 'f'.repeat(64))).rejects.toMatchObject({ code: 'EDIT_CONFLICT' });
    expect(await repo.textOf('ed')).toBe(first);
    expect(await repo.document('ed')).toMatchObject({ chunk_count: 1, tag: 'kept' });
    await put('good edit', base);
    expect(await repo.textOf('ed')).toBe('good edit');
    await expect(put('again from the old base', base)).rejects.toMatchObject({ code: 'EDIT_CONFLICT' });
    // No document: NOT_FOUND, and nothing is inserted.
    await expect(put('ghost', base, 'ghost')).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(await repo.document('ghost')).toBeUndefined();
    expect(await repo.textOf('ghost')).toBeUndefined();
    // A document with no stored text cannot be saved conditionally.
    await repo.replace([point({ point_id: 'nt1', file_id: 'notext', source_path: 'test/notext.md' })]);
    expect(await repo.textOf('notext')).toBeNull();
    await expect(put('x', base, 'notext')).rejects.toMatchObject({ code: 'EDIT_CONFLICT' });
  });

  it('two saves from the same base: exactly one wins, including the one that waited on the other\'s lock (spec 0011, AC-4)', async () => {
    const text = 'race base';
    const put = (body: string, hash?: string) => repo.replace([point({ point_id: `race-${body}`, file_id: 'race', source_path: 'test/race.md', content_size: body.length, char_start: 0, char_end: body.length, text: body })], { date: 'keep' }, { tag: 'keep', fallback: null }, body, hash);
    await put(text);
    const base = await sha256Hex(text);
    const results = await Promise.allSettled([put('ann edit', base), put('bob edit', base)]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const lost = results.find((r): r is PromiseRejectedResult => r.status === 'rejected')!;
    expect(lost.reason).toMatchObject({ code: 'EDIT_CONFLICT' });
    expect(['ann edit', 'bob edit']).toContain(await repo.textOf('race'));
  });

  it('rejects vectors with a dimension different from the index', async () => {
    await expect(repo.search([1, 0, 0], 1)).rejects.toMatchObject({ code: 'DIMENSION_MISMATCH' });
  });
});
