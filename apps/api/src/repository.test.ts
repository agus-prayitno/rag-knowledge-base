import { describe,expect,it } from 'vitest';
import { MemoryRepository, PgRepository } from './repository.js';
const point={point_id:'p',file_id:'f',chunk_index:0,content_hash:'h',text:'hello',embedding:[1,0],source_path:'docs/a.md',source_name:'a.md',tag:null,content_size:5};
describe('memory repository',()=>{it('replaces, searches, tags and deletes documents',async()=>{const repo=new MemoryRepository();await repo.ready();await repo.replace([point]);expect((await repo.documents())[0].source_path).toBe('docs/a.md');expect((await repo.search([1,0],1))[0].similarity).toBe(1);expect(await repo.getTag('f')).toBeNull();await repo.tag('f','docs');expect(await repo.getTag('f')).toBe('docs');expect(await repo.delete('f')).toBe(1);expect(await repo.delete('f')).toBe(0);await expect(repo.tag('missing',null)).rejects.toThrow('No document found')})});

const dated = (id: string, path: string, vector: number[]) => ({ ...point, point_id: `${id}-p`, file_id: id, source_path: path, source_name: path, text: path, embedding: vector });

describe('memory repository dates', () => {
  it('stores a date with a kind and returns it in documents and search hits (AC-2)', async () => {
    const repo = new MemoryRepository();
    expect(await repo.replace([dated('a', 'a.md', [1, 0])], { date: 'set', value: '2026-03-14', kind: 'closed' })).toEqual({ event_date: '2026-03-14', date_kind: 'closed' });
    expect((await repo.documents())[0]).toMatchObject({ event_date: '2026-03-14', date_kind: 'closed' });
    expect((await repo.search([1, 0], 1))[0]).toMatchObject({ event_date: '2026-03-14', date_kind: 'closed' });
  });

  it('keeps the stored date when a document is replaced without a date update (AC-4)', async () => {
    const repo = new MemoryRepository();
    await repo.replace([dated('a', 'a.md', [1, 0])], { date: 'set', value: '2026-03-14', kind: 'occurred' });
    expect(await repo.replace([dated('a', 'a.md', [1, 0])])).toEqual({ event_date: '2026-03-14', date_kind: 'occurred' });
  });

  it('forgets the date when the document is deleted, so a re-created document starts undated', async () => {
    const repo = new MemoryRepository();
    await repo.replace([dated('a', 'a.md', [1, 0])], { date: 'set', value: '2026-03-14', kind: 'closed' });
    await repo.delete('a');
    expect(await repo.replace([dated('a', 'a.md', [1, 0])])).toEqual({ event_date: null, date_kind: null });
  });

  it('sets, keeps and clears a date on an existing document, and rejects an unknown one (AC-5)', async () => {
    const repo = new MemoryRepository();
    await repo.replace([dated('a', 'a.md', [1, 0])]);
    expect(await repo.setDate('a', { date: 'set', value: '2026-03-14', kind: 'closed' })).toEqual({ event_date: '2026-03-14', date_kind: 'closed' });
    expect(await repo.setDate('a', { date: 'keep' })).toEqual({ event_date: '2026-03-14', date_kind: 'closed' });
    expect(await repo.setDate('a', { date: 'clear' })).toEqual({ event_date: null, date_kind: null });
    await expect(repo.setDate('missing', { date: 'keep' })).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('filters by an inclusive range, leaves out undated documents, and applies open ends (AC-6)', async () => {
    const repo = new MemoryRepository();
    const dates: Array<[string, string | null]> = [['before', '2026-02-28'], ['start', '2026-03-01'], ['end', '2026-03-31'], ['after', '2026-04-01'], ['none', null]];
    for (const [id, date] of dates) await repo.replace([dated(id, `${id}.md`, [1, 0])], date ? { date: 'set', value: date, kind: null } : undefined);
    const ids = async (range: { from?: string; to?: string }) => (await repo.search([1, 0], 10, range)).map((hit) => hit.file_id).sort();
    expect(await ids({ from: '2026-03-01', to: '2026-03-31' })).toEqual(['end', 'start']);
    expect(await ids({ from: '2026-03-31' })).toEqual(['after', 'end']);
    expect(await ids({ to: '2026-03-01' })).toEqual(['before', 'start']);
    expect(await ids({ from: '2026-03-15', to: '2026-03-15' })).toEqual([]);
    expect((await repo.search([1, 0], 10)).map((hit) => hit.file_id)).toHaveLength(5);
  });
});

/** A fake pg pool: records every statement and answers from a script, so the SQL contract is checked without a database. */
function fakePool(script: (sql: string, params: unknown[]) => unknown = () => ({ rows: [], rowCount: 0 })) {
  const log: Array<{ sql: string; params: unknown[] }> = [];
  let released = 0;
  const run = async (sql: string, params: unknown[] = []) => { log.push({ sql, params }); return script(sql, params); };
  const pool = { query: run, connect: async () => ({ query: run, release: () => { released += 1; } }) };
  return { pool: pool as never, log, released: () => released };
}

describe('PgRepository dated SQL contract', () => {
  const vector = [1, 0];
  const row = { event_date: '2026-03-14', date_kind: 'closed' };

  it('reads the old date in the delete, then inserts the resolved date inside one transaction (AC-4)', async () => {
    const { pool, log, released } = fakePool((sql) => sql.startsWith('delete from rag_documents') ? { rows: [row], rowCount: 1 } : { rows: [] });
    const result = await new PgRepository(pool, 2).replace([dated('a', 'a.md', vector)]);
    expect(result).toEqual(row);
    expect(log.map((entry) => entry.sql.split(' ')[0])).toEqual(['begin', 'delete', 'insert', 'insert', 'commit']);
    expect(log[1].sql).toMatch(/returning to_char\(event_date,'YYYY-MM-DD'\) event_date,date_kind/);
    expect(log[2].params.slice(-2)).toEqual(['2026-03-14', 'closed']);
    expect(released()).toBe(1);
  });

  it('writes null dates for a new document and the given date and kind when a date is set', async () => {
    const fresh = fakePool();
    expect(await new PgRepository(fresh.pool, 2).replace([dated('a', 'a.md', vector)])).toEqual({ event_date: null, date_kind: null });
    expect(fresh.log[2].params.slice(-2)).toEqual([null, null]);
    const withDate = fakePool();
    await new PgRepository(withDate.pool, 2).replace([dated('a', 'a.md', vector)], { date: 'set', value: '2026-05-01', kind: 'occurred' });
    expect(withDate.log[2].params.slice(-2)).toEqual(['2026-05-01', 'occurred']);
    const cleared = fakePool((sql) => sql.startsWith('delete from rag_documents') ? { rows: [row], rowCount: 1 } : { rows: [] });
    expect(await new PgRepository(cleared.pool, 2).replace([dated('a', 'a.md', vector)], { date: 'clear' })).toEqual({ event_date: null, date_kind: null });
  });

  it('rolls back and releases the client when the insert fails', async () => {
    const { pool, log, released } = fakePool((sql) => { if (sql.startsWith('insert into rag_chunks')) throw new Error('boom'); return { rows: [] }; });
    await expect(new PgRepository(pool, 2).replace([dated('a', 'a.md', vector)])).rejects.toMatchObject({ code: 'REPOSITORY_ERROR' });
    expect(log.at(-1)!.sql).toBe('rollback');
    expect(released()).toBe(1);
  });

  it('maps each date update to the setDate statement parameters (AC-5)', async () => {
    const params = async (update: Parameters<PgRepository['setDate']>[1]) => {
      const { pool, log } = fakePool(() => ({ rows: [row], rowCount: 1 }));
      await new PgRepository(pool, 2).setDate('a', update);
      return log[0].params;
    };
    // [file id, new date, keep kind, new kind, keep date]
    expect(await params({ date: 'keep' })).toEqual(['a', null, true, null, true]);
    expect(await params({ date: 'clear' })).toEqual(['a', null, false, null, false]);
    expect(await params({ date: 'set', value: '2026-03-14', kind: 'keep' })).toEqual(['a', '2026-03-14', true, null, false]);
    expect(await params({ date: 'set', value: '2026-03-14', kind: 'occurred' })).toEqual(['a', '2026-03-14', false, 'occurred', false]);
    expect(await params({ date: 'set', value: '2026-03-14', kind: null })).toEqual(['a', '2026-03-14', false, null, false]);
  });

  it('returns the stored pair from setDate and reports an unknown document as not found', async () => {
    expect(await new PgRepository(fakePool(() => ({ rows: [row], rowCount: 1 })).pool, 2).setDate('a', { date: 'keep' })).toEqual(row);
    await expect(new PgRepository(fakePool().pool, 2).setDate('nope', { date: 'keep' })).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('uses the ordered index query with no date parameters when there is no range (AC-1)', async () => {
    const { pool, log } = fakePool();
    await new PgRepository(pool, 2).search(vector, 5);
    expect(log[0].sql).not.toMatch(/candidates|materialized|event_date>=/);
    expect(log[0].sql).toMatch(/order by c\.embedding <=> \$1::vector limit \$2/);
    expect(log[0].params).toEqual(['[1,0]', 5]);
  });

  it('uses the exact scan over dated documents when a range is given, with open ends as null (AC-6)', async () => {
    const { pool, log } = fakePool();
    const repo = new PgRepository(pool, 2);
    await repo.search(vector, 5, { from: '2026-03-01', to: '2026-03-31' });
    expect(log[0].sql).toMatch(/with candidates as materialized/);
    expect(log[0].sql).toMatch(/d\.event_date is not null/);
    expect(log[0].params).toEqual(['[1,0]', 5, '2026-03-01', '2026-03-31']);
    await repo.search(vector, 5, { from: '2026-03-01' });
    expect(log[1].params).toEqual(['[1,0]', 5, '2026-03-01', null]);
    await repo.search(vector, 5, { to: '2026-03-31' });
    expect(log[2].params).toEqual(['[1,0]', 5, null, '2026-03-31']);
  });

  it('rejects a wrong vector size before running any query, with or without a range', async () => {
    const { pool, log } = fakePool();
    const repo = new PgRepository(pool, 2);
    await expect(repo.search([1], 5)).rejects.toMatchObject({ code: 'DIMENSION_MISMATCH' });
    await expect(repo.search([1], 5, { from: '2026-03-01' })).rejects.toMatchObject({ code: 'DIMENSION_MISMATCH' });
    expect(log).toEqual([]);
  });

  it('selects the date as text so it never passes through a JavaScript Date', async () => {
    const { pool, log } = fakePool(() => ({ rows: [] }));
    await new PgRepository(pool, 2).documents();
    expect(log[0].sql).toContain("to_char(event_date,'YYYY-MM-DD') event_date");
    expect(log[0].sql).toContain('date_kind');
  });
});
