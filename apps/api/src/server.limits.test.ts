import { describe, expect, it } from 'vitest';
import { createDeferredLogger } from './provider.js';
import { providerLimitsFromEnv } from './server.js';

describe('providerLimitsFromEnv', () => {
  it('uses defaults silently when nothing is set', () => {
    expect(providerLimitsFromEnv({})).toEqual({
      limits: { embedTimeoutMs: 15000, embedConcurrency: 4, firstTokenTimeoutMs: 20000, idleTimeoutMs: 15000, auxTimeoutMs: 8000 },
      warnings: [],
    });
  });

  it('accepts valid values', () => {
    const { limits, warnings } = providerLimitsFromEnv({
      GEMINI_EMBED_TIMEOUT_MS: '2000', GEMINI_EMBED_CONCURRENCY: '8',
      GEMINI_GENERATION_FIRST_TOKEN_TIMEOUT_MS: '30000', GEMINI_GENERATION_IDLE_TIMEOUT_MS: '1000',
    });
    expect(limits).toEqual({ embedTimeoutMs: 2000, embedConcurrency: 8, firstTokenTimeoutMs: 30000, idleTimeoutMs: 1000, auxTimeoutMs: 8000 });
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

describe('createDeferredLogger', () => {
  it('drops entries until bound, then forwards them', () => {
    const logger = createDeferredLogger();
    const seen: string[] = [];
    logger.warn({}, 'early');
    logger.bind({ warn: (_d, message) => { seen.push(message); } });
    logger.warn({}, 'late');
    expect(seen).toEqual(['late']);
  });
});
