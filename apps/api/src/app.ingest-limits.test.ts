import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { INGEST_BODY_LIMIT_BYTES, INGEST_MAX_CHUNKS_PER_FILE, chunkText } from '@rag/domain';
import { buildApp } from './app.js';
import { MemoryRepository } from './repository.js';
import { FakeEmbedder, RagService } from './service.js';

const MIB = 1_048_576;
function setup() {
  const embedder = new FakeEmbedder();
  const embed = vi.spyOn(embedder, 'embed');
  const repo = new MemoryRepository();
  const replace = vi.spyOn(repo, 'replace');
  return { app: buildApp(new RagService(repo, embedder)), embed, replace };
}
const file = (path: string, content = 'short note') => ({ source_path: path, content });

describe('ingest request limits', () => {
  for (const url of ['/api/rag/ingest', '/api/rag/ingest/stream']) {
    it(`${url}: 51 files get a plain 413 and nothing runs`, async () => {
      const { app, embed, replace } = setup();
      const res = await app.inject({ method: 'POST', url, payload: { files: Array.from({ length: 51 }, (_, i) => file(`f${i}.md`)) } });
      expect(res.statusCode).toBe(413);
      expect(res.headers['content-type']).toContain('application/json');
      expect(res.json().error).toEqual({ code: 'LIMIT_EXCEEDED', message: 'Request has 51 files; the limit is 50 per request.' });
      expect(embed).not.toHaveBeenCalled(); expect(replace).not.toHaveBeenCalled();
      await app.close();
    });
    it(`${url}: more than 4 MiB of content is a 413`, async () => {
      const { app, embed } = setup();
      const files = [1, 2, 3, 4, 5].map((n) => file(`f${n}.md`, 'a'.repeat(900_000)));
      const res = await app.inject({ method: 'POST', url, payload: { files } });
      expect(res.statusCode).toBe(413);
      expect(res.json().error.code).toBe('LIMIT_EXCEEDED');
      expect(embed).not.toHaveBeenCalled();
      await app.close();
    });
  }

  it('exactly 50 files ingest normally', async () => {
    const { app } = setup();
    const res = await app.inject({ method: 'POST', url: '/api/rag/ingest', payload: { files: Array.from({ length: 50 }, (_, i) => file(`f${i}.md`, `note ${i}`)) } });
    expect(res.statusCode).toBe(200);
    await app.close();
  });

  it('a body over the ingest limit is LIMIT_EXCEEDED, but other routes keep VALIDATION_ERROR', async () => {
    const { app } = setup();
    const huge = JSON.stringify({ files: [file('a.md', 'a'.repeat(INGEST_BODY_LIMIT_BYTES))] });
    const ingest = await app.inject({ method: 'POST', url: '/api/rag/ingest', headers: { 'content-type': 'application/json' }, payload: huge });
    expect(ingest.statusCode).toBe(413);
    expect(ingest.json().error).toEqual({ code: 'LIMIT_EXCEEDED', message: 'Request body is larger than 9 MiB.' });
    const chat = await app.inject({ method: 'POST', url: '/api/rag/chat', headers: { 'content-type': 'application/json' }, payload: JSON.stringify({ question: 'a'.repeat(5_200_000) }) });
    expect(chat.statusCode).toBe(413);
    expect(chat.json().error.code).toBe('VALIDATION_ERROR');
    await app.close();
  });
});

describe('per file limits', () => {
  it('a 2 MiB file fails alone in the 207 result and the others are saved', async () => {
    const { app } = setup();
    const res = await app.inject({ method: 'POST', url: '/api/rag/ingest', payload: { files: [file('a.md'), file('big.md', 'a'.repeat(2 * MIB)), file('c.md')] } });
    expect(res.statusCode).toBe(207);
    const body = res.json();
    expect(body.succeeded).toHaveLength(2);
    expect(body.failed).toEqual([expect.objectContaining({ source_path: 'big.md', code: 'LIMIT_EXCEEDED', stage: 'validate', retryable: false })]);
    await app.close();
  });

  it('a file of exactly 1 MiB passes the byte check', async () => {
    const { app } = setup();
    const res = await app.inject({ method: 'POST', url: '/api/rag/ingest', payload: { files: [file('edge.md', 'abcdefghi '.repeat(104_857) + 'abcdef')] } });
    expect(res.json().failed.filter((f: { code: string }) => f.code === 'LIMIT_EXCEEDED').filter((f: { error: string }) => f.error.includes('MiB'))).toEqual([]);
    await app.close();
  });

  it('a file over 2,000 chunks fails before any lookup or embedding, even with progress events silent', async () => {
    const embedder = new FakeEmbedder();
    const embed = vi.spyOn(embedder, 'embed');
    const repo = new MemoryRepository();
    const find = vi.spyOn(repo, 'findEmbeddings');
    const app = buildApp(new RagService(repo, embedder));
    // Lines just over half a chunk make short chunk steps, so many chunks fit under 1 MiB.
    const content = Array.from({ length: 2010 }, (_, i) => `${i} `.padEnd(501, 'x')).join('\n');
    expect(Buffer.byteLength(content)).toBeLessThan(MIB);
    expect(chunkText(content).chunkCount).toBeGreaterThan(INGEST_MAX_CHUNKS_PER_FILE);
    const res = await app.inject({ method: 'POST', url: '/api/rag/ingest/stream', payload: { files: [file('many.md', content)] } });
    expect(res.payload).toContain('event: file_failed');
    expect(res.payload).toContain('LIMIT_EXCEEDED');
    expect(res.payload).not.toContain('event: progress');
    expect(embed).not.toHaveBeenCalled(); expect(find).not.toHaveBeenCalled();
    await app.close();
  });
});

describe('MCP ingest_document', () => {
  const rpc = (app: ReturnType<typeof buildApp>, name: string, args: object) => app.inject({ method: 'POST', url: '/mcp', payload: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } } });
  it('returns isError with the code on an oversized file and states the limits in the description', async () => {
    const { app } = setup();
    const res = (await rpc(app, 'ingest_document', file('big.md', 'a'.repeat(MIB + 1)))).json().result;
    expect(res.isError).toBe(true);
    expect(JSON.parse(res.content[1].text)).toEqual({ code: 'LIMIT_EXCEEDED', stage: 'validate', retryable: false });
    const list = (await app.inject({ method: 'POST', url: '/mcp', payload: { jsonrpc: '2.0', id: 2, method: 'tools/list' } })).json().result.tools;
    expect(list.find((t: { name: string }) => t.name === 'ingest_document').description).toContain('1 MiB of UTF-8 content and 2,000 chunks');
    await app.close();
  });
});

describe('local Ingress', () => {
  it('proxy-body-size matches the ingest body limit', () => {
    const yaml = readFileSync(new URL('../../../k8s/overlays/local/ingress.yaml', import.meta.url), 'utf8');
    const size = yaml.match(/proxy-body-size:\s*"(\d+)m"/);
    expect(size).not.toBeNull();
    expect(Number(size![1])).toBe(INGEST_BODY_LIMIT_BYTES / MIB);
    expect(Number.isInteger(INGEST_BODY_LIMIT_BYTES / MIB)).toBe(true);
  });
});
