import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from './app.js';
import { MemoryRepository } from './repository.js';
import { FakeEmbedder, RagService } from './service.js';
import { chatSessionFromEnv, providerLimitsFromEnv } from './server.js';

afterEach(() => { vi.restoreAllMocks(); });

const turn = (n: number) => ({ question: `q${n}`, answer: 'a', source_paths: ['guide.md'] });
const post = (app: ReturnType<typeof buildApp>, session: unknown) => app.inject({ method: 'POST', url: '/api/rag/chat', payload: { question: 'next', session } });
const make = (limits?: { maxBytes: number; maxTurns: number; idleMinutes: number }) => buildApp(new RagService(new MemoryRepository(), new FakeEmbedder(), ''), undefined, {}, limits);

describe('POST /api/rag/chat session validation (AC-13)', () => {
  it('rejects more turns than the cap, with a normal 400 before any stream', async () => {
    const response = await post(make(), { summary: null, turns: Array.from({ length: 21 }, (_, i) => turn(i)) });
    expect(response.statusCode).toBe(400);
    expect(response.headers['content-type']).toContain('application/json');
    expect(response.json().error.code).toBe('VALIDATION_ERROR');
  });

  it('rejects a session over the byte cap', async () => {
    const response = await post(make({ maxBytes: 4096, maxTurns: 20, idleMinutes: 1440 }), { summary: null, turns: Array.from({ length: 5 }, (_, i) => ({ ...turn(i), answer: 'x'.repeat(1000) })) });
    expect(response.statusCode).toBe(400);
    expect(response.json().error.message).toContain('4096');
  });

  it.each([
    ['an oversize summary', { summary: 's'.repeat(4001), turns: [] }],
    ['an oversize answer', { summary: null, turns: [{ ...turn(1), answer: 'x'.repeat(4001) }] }],
    ['an oversize question', { summary: null, turns: [{ ...turn(1), question: 'x'.repeat(2001) }] }],
    ['too many source paths', { summary: null, turns: [{ ...turn(1), source_paths: Array(21).fill('a.md') }] }],
    ['an empty turn question', { summary: null, turns: [{ ...turn(1), question: '' }] }],
  ])('rejects %s', async (_name, session) => {
    expect((await post(make(), session)).statusCode).toBe(400);
  });

  it('accepts a session within the caps and answers over SSE, with session first on a follow up', async () => {
    const app = make();
    await app.inject({ method: 'POST', url: '/api/rag/ingest', payload: { files: [{ source_path: 'guide.md', content: 'hello world' }] } });
    const response = await post(app, { summary: null, turns: [turn(1)] });
    expect(response.statusCode).toBe(200);
    expect(response.body).toMatch(/^event: notice\n.*FOLLOW_UP_NOT_REWRITTEN[\s\S]*event: session\ndata: \{"search_question":"next"\}\n\nevent: sources/);
  });

  it('publishes the caps on /api/rag/config', async () => {
    const app = make({ maxBytes: 9000, maxTurns: 7, idleMinutes: 90 });
    expect((await app.inject({ url: '/api/rag/config' })).json().chatSession).toEqual({ maxBytes: 9000, maxTurns: 7, idleMinutes: 90 });
  });
});

describe('MCP search accepts no session (AC-16)', () => {
  it('rejects a session argument', async () => {
    const app = make();
    const response = await app.inject({ method: 'POST', url: '/mcp', payload: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'search_knowledge_base', arguments: { question: 'q', session: { summary: null, turns: [] } } } } });
    expect(response.json().result.isError).toBe(true);
    expect(JSON.stringify(response.json())).toContain('Unexpected argument: session');
  });
});

describe('chat session settings from the environment (AC-14)', () => {
  it('uses the defaults with no warning', () => {
    expect(chatSessionFromEnv({})).toEqual({ settings: { summaryBytes: 16384, maxBytes: 65536, maxTurns: 20, idleMinutes: 1440 }, warnings: [] });
    expect(providerLimitsFromEnv({}).limits.auxTimeoutMs).toBe(8000);
  });

  it('accepts valid values', () => {
    expect(chatSessionFromEnv({ CHAT_SESSION_SUMMARY_BYTES: '4096', CHAT_SESSION_MAX_BYTES: '8192', CHAT_SESSION_MAX_TURNS: '5', CHAT_SESSION_IDLE_MINUTES: '90' }).settings).toEqual({ summaryBytes: 4096, maxBytes: 8192, maxTurns: 5, idleMinutes: 90 });
  });

  it('warns once per bad value and falls back', () => {
    const { settings, warnings } = chatSessionFromEnv({ CHAT_SESSION_SUMMARY_BYTES: 'abc', CHAT_SESSION_MAX_BYTES: '10', CHAT_SESSION_MAX_TURNS: '2' });
    expect(settings).toEqual({ summaryBytes: 16384, maxBytes: 65536, maxTurns: 20, idleMinutes: 1440 });
    expect(warnings).toHaveLength(3);
  });

  it('accepts the idle limit edges and warns outside them (AC-11)', () => {
    expect(chatSessionFromEnv({ CHAT_SESSION_IDLE_MINUTES: '5' }).settings.idleMinutes).toBe(5);
    expect(chatSessionFromEnv({ CHAT_SESSION_IDLE_MINUTES: '43200' }).settings.idleMinutes).toBe(43200);
    for (const bad of ['4', '43201', 'a day', '1.5']) {
      const { settings, warnings } = chatSessionFromEnv({ CHAT_SESSION_IDLE_MINUTES: bad });
      expect(settings.idleMinutes).toBe(1440);
      expect(warnings).toEqual([expect.stringContaining('CHAT_SESSION_IDLE_MINUTES')]);
    }
  });

  it('resets both byte settings when the max is below the threshold', () => {
    const { settings, warnings } = chatSessionFromEnv({ CHAT_SESSION_SUMMARY_BYTES: '100000', CHAT_SESSION_MAX_BYTES: '50000' });
    expect(settings).toEqual({ summaryBytes: 16384, maxBytes: 65536, maxTurns: 20, idleMinutes: 1440 });
    expect(warnings).toHaveLength(1);
    expect(providerLimitsFromEnv({ GEMINI_AUX_TIMEOUT_MS: '10' }).warnings).toHaveLength(1);
  });
});
