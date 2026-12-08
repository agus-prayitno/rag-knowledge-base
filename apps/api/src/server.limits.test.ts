import { describe, expect, it } from 'vitest';
import { createDeferredLogger } from './provider.js';
import { providerLimitsFromEnv } from './server.js';

const bulkDefaults = { embedBatchSize: 30, embedBatchTimeoutMs: 30000, embedBulkAttempts: 4, embedRetryMaxWaitMs: 90000, embedTextsPerMinute: 100 };

describe('providerLimitsFromEnv', () => {
  it('uses defaults silently when nothing is set', () => {
    expect(providerLimitsFromEnv({})).toEqual({
      limits: { embedTimeoutMs: 15000, embedConcurrency: 4, firstTokenTimeoutMs: 20000, idleTimeoutMs: 15000, auxTimeoutMs: 8000, ...bulkDefaults },
      warnings: [],
    });
  });

  it('accepts valid values', () => {
    const { limits, warnings } = providerLimitsFromEnv({
      GEMINI_EMBED_TIMEOUT_MS: '2000', GEMINI_EMBED_CONCURRENCY: '8',
      GEMINI_GENERATION_FIRST_TOKEN_TIMEOUT_MS: '30000', GEMINI_GENERATION_IDLE_TIMEOUT_MS: '1000',
    });
    expect(limits).toEqual({ embedTimeoutMs: 2000, embedConcurrency: 8, firstTokenTimeoutMs: 30000, idleTimeoutMs: 1000, auxTimeoutMs: 8000, ...bulkDefaults });
    expect(warnings).toEqual([]);
  });

  it.each(['abc', '0', '999999', '4.5', '-3'])('falls back with one warning for %s', (bad) => {
    const { limits, warnings } = providerLimitsFromEnv({ GEMINI_EMBED_CONCURRENCY: bad });
    expect(limits.embedConcurrency).toBe(4);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('GEMINI_EMBED_CONCURRENCY');
    expect(warnings[0]).toContain('4');
  });
});

describe('providerLimitsFromEnv bulk embedding settings (AC-18)', () => {
  it('reads the five bulk variables', () => {
    const { limits, warnings } = providerLimitsFromEnv({
      GEMINI_EMBED_BATCH_SIZE: '50', GEMINI_EMBED_BATCH_TIMEOUT_MS: '2000', GEMINI_EMBED_BULK_ATTEMPTS: '8',
      GEMINI_EMBED_RETRY_MAX_WAIT_MS: '120000', GEMINI_EMBED_TEXTS_PER_MINUTE: '1000000',
    });
    expect(limits).toMatchObject({ embedBatchSize: 50, embedBatchTimeoutMs: 2000, embedBulkAttempts: 8, embedRetryMaxWaitMs: 120000, embedTextsPerMinute: 1000000 });
    expect(warnings).toEqual([]);
  });

  it.each([
    ['GEMINI_EMBED_BATCH_SIZE', '101', 'embedBatchSize', 30],
    ['GEMINI_EMBED_BATCH_SIZE', '0', 'embedBatchSize', 30],
    ['GEMINI_EMBED_BATCH_TIMEOUT_MS', '999', 'embedBatchTimeoutMs', 30000],
    ['GEMINI_EMBED_BULK_ATTEMPTS', '9', 'embedBulkAttempts', 4],
    ['GEMINI_EMBED_RETRY_MAX_WAIT_MS', '120001', 'embedRetryMaxWaitMs', 90000],
    ['GEMINI_EMBED_TEXTS_PER_MINUTE', '9', 'embedTextsPerMinute', 100],
    ['GEMINI_EMBED_TEXTS_PER_MINUTE', '1.5', 'embedTextsPerMinute', 100],
  ] as const)('%s=%s falls back with one warning', (variable, bad, key, fallback) => {
    const { limits, warnings } = providerLimitsFromEnv({ [variable]: bad });
    expect(limits[key]).toBe(fallback);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain(variable);
  });
});

describe('createDeferredLogger', () => {
  it('drops entries until bound, then forwards them', () => {
    const logger = createDeferredLogger();
    const seen: string[] = [];
    logger.warn({}, 'early');
    logger.bind({ warn: (_d, message) => { seen.push(message); }, info() {} });
    logger.warn({}, 'late');
    expect(seen).toEqual(['late']);
  });
});
