import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { buildApp } from './app.js';
import { DEFAULT_REQUEST_LIMITS } from './rate-limit.js';
import { requestLimitsFromEnv } from './server.js';
import type { RagService } from './service.js';

describe('requestLimitsFromEnv', () => {
  it('uses the defaults silently, accepts valid values, and warns once per bad value', () => {
    expect(requestLimitsFromEnv({})).toEqual({ limits: DEFAULT_REQUEST_LIMITS, warnings: [] });
    expect(requestLimitsFromEnv({ RATE_LIMIT_CHAT_PER_WINDOW: '20', STREAM_SLOTS_INGEST: '4' }).limits).toEqual({ ...DEFAULT_REQUEST_LIMITS, chatPerWindow: 20, ingestSlots: 4 });
    for (const bad of ['abc', '0', '1.5', '-1', '99999']) {
      const { limits, warnings } = requestLimitsFromEnv({ STREAM_SLOTS_CHAT: bad });
      expect(limits.chatSlots).toBe(8);
      expect(warnings).toEqual(['STREAM_SLOTS_CHAT must be a whole number from 1 to 64; using the default 8.']);
    }
  });

  it('has the eight keys in the ConfigMap with the same defaults', () => {
    const yaml = readFileSync(new URL('../../../k8s/base/configmap.yaml', import.meta.url), 'utf8');
    const read = (key: string) => yaml.match(new RegExp(`^  ${key}: "(\\d+)"$`, 'm'))?.[1];
    const d = DEFAULT_REQUEST_LIMITS;
    const expected = { RATE_LIMIT_WINDOW_SECONDS: d.windowSeconds, RATE_LIMIT_CHAT_PER_WINDOW: d.chatPerWindow, RATE_LIMIT_INGEST_PER_WINDOW: d.ingestPerWindow, RATE_LIMIT_MCP_PER_WINDOW: d.mcpPerWindow, STREAM_SLOTS_CHAT: d.chatSlots, STREAM_SLOTS_INGEST: d.ingestSlots, STREAM_BUSY_RETRY_SECONDS_CHAT: d.chatBusyRetrySeconds, STREAM_BUSY_RETRY_SECONDS_INGEST: d.ingestBusyRetrySeconds };
    expect(Object.fromEntries(Object.keys(expected).map((key) => [key, Number(read(key))]))).toEqual(expected);
  });
});

describe('refusal log lines', () => {
  it('logs op, route, limit and max, and no client address', async () => {
    const service = { documents: async () => [], chatEvents: async function* () { yield { event: 'done', data: {} }; } } as unknown as RagService;
    const app = buildApp(service, undefined, {}, undefined, { ...DEFAULT_REQUEST_LIMITS, chatPerWindow: 1 });
    // Every request logger is swapped for one that records warn calls (the hook runs before the route's own limit check).
    const warn = vi.fn();
    app.addHook('onRequest', (request, _reply, done) => { request.log = { ...request.log, warn } as typeof request.log; done(); });
    const send = () => app.inject({ method: 'POST', url: '/api/rag/chat', payload: { question: 'secret question' }, remoteAddress: '10.9.8.7' });
    await send(); await send();
    const lines = warn.mock.calls.filter(([fields]) => (fields as { op?: string }).op === 'rate_limited');
    expect(lines).toHaveLength(1);
    expect(lines[0]![0]).toEqual({ op: 'rate_limited', route: '/api/rag/chat', limit: 'chat', max: 1 });
    expect(JSON.stringify(warn.mock.calls)).not.toMatch(/10\.9\.8\.7|secret question/);
    await app.close();
  });
});
