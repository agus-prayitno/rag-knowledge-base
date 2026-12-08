import { describe, expect, it, vi } from 'vitest';
import { buildApp } from './app.js';
import { MemoryRepository } from './repository.js';
import { FakeEmbedder, RagService, type Embedder } from './service.js';

const make = () => { const repo = new MemoryRepository(); return { repo, service: new RagService(repo, new FakeEmbedder(8, 50)) }; };
const frames = (payload: string) => payload.split('\n\n').filter((frame) => frame && !frame.startsWith(':')).map((frame) => ({
  event: /^event: (.*)$/m.exec(frame)![1], data: JSON.parse(/^data: (.*)$/m.exec(frame)![1]),
}));

describe('ingest tag rule: an omitted tag keeps the stored one', () => {
  it('keeps a tag set through the tag route, even when the path would derive another (AC-1, AC-5)', async () => {
    const { service } = make();
    await service.ingest({ source_path: 'team/a.md', content: 'first', tag: 'guide' });
    await service.tag('team/a.md', 'handbook');
    const again = await service.ingest({ source_path: 'team/a.md', content: 'edited' });
    expect(again.tag).toBe('handbook');
    expect((await service.documents())[0].tag).toBe('handbook');
  });

  it('leaves a stored null as null even when the folder would derive a tag (AC-2)', async () => {
    const { service } = make();
    await service.ingest({ source_path: 'docs/a.md', content: 'first', tag: null });
    expect((await service.ingest({ source_path: 'docs/a.md', content: 'edited' })).tag).toBeNull();
  });

  it('replaces on a string, clears on null and on a blank string (AC-3)', async () => {
    const { service } = make();
    await service.ingest({ source_path: 'a.md', content: 'x', tag: 'one' });
    expect((await service.ingest({ source_path: 'a.md', content: 'x', tag: ' Two Words ' })).tag).toBe('two-words');
    expect((await service.ingest({ source_path: 'a.md', content: 'x', tag: null })).tag).toBeNull();
    await service.ingest({ source_path: 'a.md', content: 'x', tag: 'three' });
    expect((await service.ingest({ source_path: 'a.md', content: 'x', tag: '   ' })).tag).toBeNull();
  });

  it('seeds a new document from the folder, normalized (AC-4)', async () => {
    const { service } = make();
    expect((await service.ingest({ source_path: 'team/a.md', content: 'x' })).tag).toBe('team');
    expect((await service.ingest({ source_path: 'b.md', content: 'x' })).tag).toBeNull();
    expect((await service.ingest({ source_path: 'My Docs/a.md', content: 'x' })).tag).toBe('my-docs');
  });

  it('keeps the first tag when two paths normalise to one document (AC-1)', async () => {
    const { service } = make();
    await service.ingest({ source_path: 'docs/a.md', content: 'x' });
    expect((await service.ingest({ source_path: './docs/a.md', content: 'x' })).tag).toBe('docs');
  });

  it('fails a bad explicit tag at the validate stage before any embedding call (AC-3)', async () => {
    const inner = new FakeEmbedder(8, 50);
    const embed = vi.fn(inner.embed.bind(inner));
    const service = new RagService(new MemoryRepository(), { model: inner.model, dimensions: inner.dimensions, configured: true, embed });
    const failure = await service.ingest({ source_path: 'a.md', content: 'x', tag: 5 as unknown as string }).catch((error: unknown) => error);
    expect(failure).toMatchObject({ stage: 'validate' });
    expect(embed).not.toHaveBeenCalled();
  });

  it('seeds again after a delete, since the document is new once more (AC-4)', async () => {
    const { service } = make();
    await service.ingest({ source_path: 'team/a.md', content: 'x', tag: 'custom' });
    await service.delete('team/a.md');
    expect((await service.ingest({ source_path: 'team/a.md', content: 'x' })).tag).toBe('team');
  });

  it('lets the second of two entries for one path see the first one tag in one batch (AC-1)', async () => {
    const app = buildApp(make().service);
    const response = await app.inject({ method: 'POST', url: '/api/rag/ingest', payload: { files: [
      { source_path: 'a.md', content: 'one', tag: 'first' },
      { source_path: 'a.md', content: 'two' },
    ] } });
    expect(response.json().succeeded.map((file: { tag: string }) => file.tag)).toEqual(['first', 'first']);
    await app.close();
  });

  it('keeps the tag on an unchanged re ingest with no key and no provider call (AC-7)', async () => {
    const inner = new FakeEmbedder(8, 50);
    const embed = vi.fn(inner.embed.bind(inner));
    const keyed: Embedder = { model: inner.model, dimensions: inner.dimensions, configured: true, embed };
    const repo = new MemoryRepository();
    await new RagService(repo, keyed).ingest({ source_path: 'a.md', content: 'same text', tag: 'kept' });
    const calls = embed.mock.calls.length;
    const noKey: Embedder = { ...keyed, configured: false, embed };
    const result = await new RagService(repo, noKey).ingest({ source_path: 'a.md', content: 'same text' });
    expect(embed.mock.calls.length).toBe(calls);
    expect(result.tag).toBe('kept');
  });
});

describe('ingest tag rule over REST, stream and MCP (AC-5, AC-8)', () => {
  it('reports the stored tag from /api/rag/ingest', async () => {
    const app = buildApp(make().service);
    await app.inject({ method: 'POST', url: '/api/rag/ingest', payload: { files: [{ source_path: 'a.md', content: 'x', tag: 'keep-me' }] } });
    const again = await app.inject({ method: 'POST', url: '/api/rag/ingest', payload: { files: [{ source_path: 'a.md', content: 'y' }] } });
    expect(again.json().succeeded[0].tag).toBe('keep-me');
    await app.close();
  });

  it('reports the stored tag in file_done and done of the stream', async () => {
    const app = buildApp(make().service);
    await app.inject({ method: 'POST', url: '/api/rag/ingest', payload: { files: [{ source_path: 'a.md', content: 'x', tag: 'keep-me' }] } });
    const stream = await app.inject({ method: 'POST', url: '/api/rag/ingest/stream', payload: { files: [{ source_path: 'a.md', content: 'y' }] } });
    const events = frames(stream.payload);
    expect(events.find((event) => event.event === 'file_done')!.data.tag).toBe('keep-me');
    expect(events.find((event) => event.event === 'done')!.data.succeeded[0].tag).toBe('keep-me');
    await app.close();
  });

  it('reports the stored tag from MCP and says so in tools/list', async () => {
    const app = buildApp(make().service);
    const rpc = (id: number, method: string, params?: object) => app.inject({ method: 'POST', url: '/mcp', payload: { jsonrpc: '2.0', id, method, params } });
    const call = (id: number, args: object) => rpc(id, 'tools/call', { name: 'ingest_document', arguments: args });
    await call(1, { source_path: 'a.md', content: 'x', tag: 'keep-me' });
    const again = (await call(2, { source_path: 'a.md', content: 'y' })).json().result;
    expect(again.isError).toBe(false);
    expect(JSON.parse(again.content[0].text).tag).toBe('keep-me');
    const tools = (await rpc(3, 'tools/list')).json().result.tools as { name: string; description: string; inputSchema: { properties: { tag: { description: string } } } }[];
    const ingest = tools.find((tool) => tool.name === 'ingest_document')!;
    expect(ingest.description).toMatch(/keep the stored tag/i);
    expect(ingest.inputSchema.properties.tag.description).toMatch(/keep the stored tag/i);
    await app.close();
  });
});
