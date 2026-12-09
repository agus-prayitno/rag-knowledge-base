import { afterEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  embedderArgs: undefined as unknown,
  serviceArgs: undefined as unknown[] | undefined,
  warn: [] as Array<[Record<string, unknown>, string]>,
  logBound: false,
  appArgs: undefined as unknown[] | undefined,
}));

vi.mock('pg', () => ({ Pool: class { on() {} async end() {} } }));
vi.mock('./repository.js', () => ({ PgRepository: class {} }));
vi.mock('./service.js', () => ({
  GeminiEmbedder: class { dimensions = 1536; constructor(options: unknown) { state.embedderArgs = options; } },
  RagService: class { constructor(...args: unknown[]) { state.serviceArgs = args; } },
}));
vi.mock('./app.js', () => ({
  buildApp: (...args: unknown[]) => {
    state.appArgs = args;
    return {
      log: { warn: (details: Record<string, unknown>, message: string) => { state.warn.push([details, message]); } },
      addHook: () => undefined,
      listen: async () => undefined,
    };
  },
}));

import { startServer } from './server.js';

afterEach(() => { state.appArgs = undefined; state.embedderArgs = undefined; state.serviceArgs = undefined; state.warn = []; });

const base = { DATABASE_URL: 'postgresql://db', DATABASE_SSL: 'false', GEMINI_API_KEY: 'k' };

describe('startServer provider limits', () => {
  it('passes the configured limits to the embedder and the service', async () => {
    await startServer({
      ...base,
      GEMINI_EMBED_TIMEOUT_MS: '2000', GEMINI_EMBED_CONCURRENCY: '6',
      GEMINI_GENERATION_FIRST_TOKEN_TIMEOUT_MS: '30000', GEMINI_GENERATION_IDLE_TIMEOUT_MS: '9000',
    });
    expect(state.embedderArgs).toMatchObject({ timeoutMs: 2000, concurrency: 6 });
    expect(state.serviceArgs?.[3]).toMatchObject({ firstTokenTimeoutMs: 30000, idleTimeoutMs: 9000 });
    // The same deferred logger instance reaches both.
    expect((state.embedderArgs as { logger: unknown }).logger).toBe((state.serviceArgs?.[3] as { logger: unknown }).logger);
    expect(state.warn).toEqual([]);
  });

  it('uses defaults and writes one startup warning per bad variable to the app logger', async () => {
    await startServer({ ...base, GEMINI_EMBED_CONCURRENCY: '0', GEMINI_EMBED_TIMEOUT_MS: 'abc' });
    expect(state.embedderArgs).toMatchObject({ timeoutMs: 15000, concurrency: 4 });
    expect(state.warn).toHaveLength(2);
    const messages = state.warn.map(([, message]) => message).join('\n');
    expect(messages).toContain('GEMINI_EMBED_CONCURRENCY');
    expect(messages).toContain('GEMINI_EMBED_TIMEOUT_MS');
    expect(messages).not.toContain('GEMINI_API_KEY');
  });
});

describe('startServer bulk embedding settings (AC-18)', () => {
  it('passes the five settings to the embedder, with one shared quota window', async () => {
    await startServer({
      ...base, GEMINI_EMBED_BATCH_SIZE: '20', GEMINI_EMBED_BATCH_TIMEOUT_MS: '5000', GEMINI_EMBED_BULK_ATTEMPTS: '3',
      GEMINI_EMBED_RETRY_MAX_WAIT_MS: '60000', GEMINI_EMBED_TEXTS_PER_MINUTE: '200',
    });
    expect(state.embedderArgs).toMatchObject({ batchSize: 20, batchTimeoutMs: 5000, batchAttempts: 3, retryMaxWaitMs: 60000 });
    const quota = (state.embedderArgs as { quota: { budget: number; bulkBudget: number } }).quota;
    expect(quota.budget).toBe(200);
    expect(quota.bulkBudget).toBe(180);
    expect(state.warn).toEqual([]);
  });

  it('uses the defaults and warns once per bad variable', async () => {
    await startServer({ ...base, GEMINI_EMBED_BATCH_SIZE: '500', GEMINI_EMBED_TEXTS_PER_MINUTE: 'lots' });
    expect(state.embedderArgs).toMatchObject({ batchSize: 30, batchTimeoutMs: 30000, batchAttempts: 4, retryMaxWaitMs: 90000 });
    expect((state.embedderArgs as { quota: { budget: number } }).quota.budget).toBe(100);
    expect(state.warn).toHaveLength(2);
  });
});

describe('startServer APP_TIMEZONE', () => {
  const todayFor = async (env: Record<string, string>, instant: string) => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date(instant));
      await startServer({ ...base, ...env });
      return (state.serviceArgs?.[3] as { today: () => string }).today();
    } finally { vi.useRealTimers(); }
  };

  it('gives the service a clock that reads the date in that zone (AC-11)', async () => {
    expect(await todayFor({ APP_TIMEZONE: 'Asia/Jakarta' }, '2026-11-30T20:00:00Z')).toBe('2026-12-01');
    expect(await todayFor({ APP_TIMEZONE: 'Asia/Tokyo' }, '2026-11-30T14:59:59Z')).toBe('2026-11-30');
    expect(await todayFor({ APP_TIMEZONE: 'Asia/Tokyo' }, '2026-11-30T15:00:00Z')).toBe('2026-12-01');
  });

  it('uses the UTC date when unset, and warns once then uses UTC for an unknown zone (AC-11)', async () => {
    expect(await todayFor({}, '2026-11-30T20:00:00Z')).toBe('2026-11-30');
    expect(state.warn).toEqual([]);
    expect(await todayFor({ APP_TIMEZONE: 'Mars/Base' }, '2026-11-30T20:00:00Z')).toBe('2026-11-30');
    expect(state.warn).toHaveLength(1);
    expect(state.warn[0][1]).toContain('APP_TIMEZONE');
  });
});

describe('startServer chat session settings (AC-13, AC-14)', () => {
  it('passes the aux deadline and summary threshold to the service and the caps to the app', async () => {
    await startServer({ ...base, GEMINI_AUX_TIMEOUT_MS: '4000', CHAT_SESSION_SUMMARY_BYTES: '4096', CHAT_SESSION_MAX_BYTES: '9000', CHAT_SESSION_MAX_TURNS: '7', CHAT_SESSION_IDLE_MINUTES: '90' });
    expect(state.serviceArgs?.[3]).toMatchObject({ auxTimeoutMs: 4000, sessionSummaryBytes: 4096 });
    expect(state.appArgs?.[3]).toEqual({ maxBytes: 9000, maxTurns: 7, idleMinutes: 90 });
    expect(state.warn).toEqual([]);
  });

  it('uses defaults and logs one warning per bad session variable', async () => {
    await startServer({ ...base, GEMINI_AUX_TIMEOUT_MS: '5', CHAT_SESSION_MAX_TURNS: 'many' });
    expect(state.serviceArgs?.[3]).toMatchObject({ auxTimeoutMs: 8000, sessionSummaryBytes: 16384 });
    expect(state.appArgs?.[3]).toEqual({ maxBytes: 65536, maxTurns: 20, idleMinutes: 1440 });
    expect(state.warn.map(([, message]) => message).join('\n')).toMatch(/GEMINI_AUX_TIMEOUT_MS[\s\S]*CHAT_SESSION_MAX_TURNS/);
    expect(state.warn).toHaveLength(2);
  });
});
