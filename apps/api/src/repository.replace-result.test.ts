import { describe, expect, it } from 'vitest';
import type { Pool } from 'pg';
import { PgRepository, type Point } from './repository.js';

const point: Point = { point_id: 'p', file_id: 'f', chunk_index: 0, content_hash: 'h', text: 'new', embedding: [1, 0], source_path: 'a.md', source_name: 'a.md', content_size: 3, embedding_model: 'm' };

/** A pool whose `delete ... returning` hands back a stored row that also carries the old text. */
const poolWith = (oldRow: Record<string, unknown> | undefined) => ({
  connect: async () => ({
    query: async (sql: string) => (sql.startsWith('delete') ? { rows: oldRow ? [oldRow] : [] } : { rows: [] }),
    release: () => undefined,
  }),
}) as unknown as Pool;

describe('PgRepository.replace result', () => {
  it('returns only the date and tag, never the old text read for the hash check', async () => {
    const old = { event_date: '2026-03-10', date_kind: 'closed', tag: 'guides', content: 'the old stored text' };
    const result = await new PgRepository(poolWith(old), 2).replace([point], { date: 'keep' }, { tag: 'keep', fallback: null }, 'new');
    expect(result).toEqual({ event_date: '2026-03-10', date_kind: 'closed', tag: 'guides' });
    expect(Object.keys(result)).not.toContain('content');
  });

  it('keeps the same shape for a new document and for a conditional save', async () => {
    const fresh = await new PgRepository(poolWith(undefined), 2).replace([point], { date: 'keep' }, { tag: 'keep', fallback: 'seed' }, 'new');
    expect(fresh).toEqual({ event_date: null, date_kind: null, tag: 'seed' });
    const { sha256Hex } = await import('@rag/domain');
    const hash = await sha256Hex('the old stored text');
    const old = { event_date: null, date_kind: null, tag: null, content: 'the old stored text' };
    const saved = await new PgRepository(poolWith(old), 2).replace([point], { date: 'keep' }, { tag: 'keep', fallback: null }, 'new', hash);
    expect(saved).toEqual({ event_date: null, date_kind: null, tag: null });
  });
});
