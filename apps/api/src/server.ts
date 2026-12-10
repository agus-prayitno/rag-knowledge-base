import { fileURLToPath } from 'node:url';
import { DEFAULT_SESSION_IDLE_MINUTES, DEFAULT_SESSION_MAX_BYTES, DEFAULT_SESSION_MAX_TURNS, DEFAULT_SESSION_SUMMARY_BYTES } from '@rag/domain';
import { Pool } from 'pg';
import { buildApp } from './app.js';
import { DEFAULT_REQUEST_LIMITS, type RequestLimits } from './rate-limit.js';
import { PgRepository } from './repository.js';
import { QuotaWindow } from './quota.js';
import { createDeferredLogger, type ProviderLogger } from './provider.js';
import { GeminiEmbedder, RagService } from './service.js';

interface ClosableApp {
  addHook(name: 'onClose', hook: () => Promise<void>): void;
  close(): Promise<unknown>;
  log?: ProviderLogger;
  listen(options: { host: string; port: number }): Promise<unknown>;
}

export function connectionStringFromEnv(env: NodeJS.ProcessEnv): string | undefined {
  const host = env.DATABASE_HOST ?? env.VITE_DATABASE_HOST;
  if (env.DATABASE_URL) return env.DATABASE_URL;
  if (!host) return undefined;
  const user = encodeURIComponent(env.DATABASE_USER ?? env.VITE_DATABASE_USER ?? 'postgres');
  const password = encodeURIComponent(env.DATABASE_PASSWORD ?? env.VITE_DATABASE_PASSWORD ?? '');
  const port = env.DATABASE_PORT ?? '5432';
  const database = env.DATABASE_NAME ?? 'postgres';
  return `postgresql://${user}:${password}@${host}:${port}/${database}`;
}

export interface ProviderLimits {
  embedTimeoutMs: number;
  embedConcurrency: number;
  firstTokenTimeoutMs: number;
  idleTimeoutMs: number;
  auxTimeoutMs: number;
  embedBatchSize: number;
  embedBatchTimeoutMs: number;
  embedBulkAttempts: number;
  embedRetryMaxWaitMs: number;
  embedTextsPerMinute: number;
}

const providerLimitSettings = [
  { key: 'embedTimeoutMs', variable: 'GEMINI_EMBED_TIMEOUT_MS', fallback: 15000, min: 1000, max: 300000 },
  { key: 'embedConcurrency', variable: 'GEMINI_EMBED_CONCURRENCY', fallback: 4, min: 1, max: 32 },
  { key: 'firstTokenTimeoutMs', variable: 'GEMINI_GENERATION_FIRST_TOKEN_TIMEOUT_MS', fallback: 20000, min: 1000, max: 300000 },
  { key: 'idleTimeoutMs', variable: 'GEMINI_GENERATION_IDLE_TIMEOUT_MS', fallback: 15000, min: 1000, max: 300000 },
  { key: 'auxTimeoutMs', variable: 'GEMINI_AUX_TIMEOUT_MS', fallback: 8000, min: 1000, max: 300000 },
  { key: 'embedBatchSize', variable: 'GEMINI_EMBED_BATCH_SIZE', fallback: 30, min: 1, max: 100 },
  { key: 'embedBatchTimeoutMs', variable: 'GEMINI_EMBED_BATCH_TIMEOUT_MS', fallback: 30000, min: 1000, max: 300000 },
  { key: 'embedBulkAttempts', variable: 'GEMINI_EMBED_BULK_ATTEMPTS', fallback: 4, min: 1, max: 8 },
  { key: 'embedRetryMaxWaitMs', variable: 'GEMINI_EMBED_RETRY_MAX_WAIT_MS', fallback: 90000, min: 1000, max: 120000 },
  { key: 'embedTextsPerMinute', variable: 'GEMINI_EMBED_TEXTS_PER_MINUTE', fallback: 100, min: 10, max: 1000000 },
] as const;

/** Reads the provider limits once; an unusable value falls back to its default with a warning. */
export function providerLimitsFromEnv(env: NodeJS.ProcessEnv): { limits: ProviderLimits; warnings: string[] } {
  const limits = {} as ProviderLimits;
  const warnings: string[] = [];
  for (const { key, variable, fallback, min, max } of providerLimitSettings) {
    const raw = env[variable]?.trim();
    const value = raw && /^\d+$/.test(raw) ? Number(raw) : Number.NaN;
    if (raw === undefined || raw === '') limits[key] = fallback;
    else if (value >= min && value <= max) limits[key] = value;
    else {
      limits[key] = fallback;
      warnings.push(`${variable} must be a whole number from ${min} to ${max}; using the default ${fallback}.`);
    }
  }
  return { limits, warnings };
}

const requestLimitSettings = [
  { key: 'windowSeconds', variable: 'RATE_LIMIT_WINDOW_SECONDS', min: 10, max: 3600 },
  { key: 'chatPerWindow', variable: 'RATE_LIMIT_CHAT_PER_WINDOW', min: 1, max: 1000 },
  { key: 'ingestPerWindow', variable: 'RATE_LIMIT_INGEST_PER_WINDOW', min: 1, max: 1000 },
  { key: 'mcpPerWindow', variable: 'RATE_LIMIT_MCP_PER_WINDOW', min: 1, max: 10000 },
  { key: 'chatSlots', variable: 'STREAM_SLOTS_CHAT', min: 1, max: 64 },
  { key: 'ingestSlots', variable: 'STREAM_SLOTS_INGEST', min: 1, max: 16 },
  { key: 'chatBusyRetrySeconds', variable: 'STREAM_BUSY_RETRY_SECONDS_CHAT', min: 1, max: 60 },
  { key: 'ingestBusyRetrySeconds', variable: 'STREAM_BUSY_RETRY_SECONDS_INGEST', min: 1, max: 300 },
] as const;

/** Reads the request rate and stream slot limits once; an unusable value falls back to its default with a warning. */
export function requestLimitsFromEnv(env: NodeJS.ProcessEnv): { limits: RequestLimits; warnings: string[] } {
  const limits = { ...DEFAULT_REQUEST_LIMITS };
  const warnings: string[] = [];
  for (const { key, variable, min, max } of requestLimitSettings) {
    const raw = env[variable]?.trim();
    if (raw === undefined || raw === '') continue;
    const value = /^\d+$/.test(raw) ? Number(raw) : Number.NaN;
    if (value >= min && value <= max) limits[key] = value;
    else warnings.push(`${variable} must be a whole number from ${min} to ${max}; using the default ${DEFAULT_REQUEST_LIMITS[key]}.`);
  }
  return { limits, warnings };
}

export interface ChatSessionSettings { summaryBytes: number; maxBytes: number; maxTurns: number; idleMinutes: number }

const sessionSettings = [
  { key: 'summaryBytes', variable: 'CHAT_SESSION_SUMMARY_BYTES', fallback: DEFAULT_SESSION_SUMMARY_BYTES, min: 2048, max: 262144 },
  { key: 'maxBytes', variable: 'CHAT_SESSION_MAX_BYTES', fallback: DEFAULT_SESSION_MAX_BYTES, min: 4096, max: 1048576 },
  { key: 'maxTurns', variable: 'CHAT_SESSION_MAX_TURNS', fallback: DEFAULT_SESSION_MAX_TURNS, min: 3, max: 100 },
  { key: 'idleMinutes', variable: 'CHAT_SESSION_IDLE_MINUTES', fallback: DEFAULT_SESSION_IDLE_MINUTES, min: 5, max: 43200 },
] as const;

/** Reads the chat session limits once. A bad value uses its default; a max below the summary threshold resets both byte settings. */
export function chatSessionFromEnv(env: NodeJS.ProcessEnv): { settings: ChatSessionSettings; warnings: string[] } {
  const settings = {} as ChatSessionSettings;
  const warnings: string[] = [];
  for (const { key, variable, fallback, min, max } of sessionSettings) {
    const raw = env[variable]?.trim();
    const value = raw && /^\d+$/.test(raw) ? Number(raw) : Number.NaN;
    if (raw === undefined || raw === '') settings[key] = fallback;
    else if (value >= min && value <= max) settings[key] = value;
    else {
      settings[key] = fallback;
      warnings.push(`${variable} must be a whole number from ${min} to ${max}; using the default ${fallback}.`);
    }
  }
  if (settings.maxBytes < settings.summaryBytes) {
    settings.summaryBytes = DEFAULT_SESSION_SUMMARY_BYTES;
    settings.maxBytes = DEFAULT_SESSION_MAX_BYTES;
    warnings.push(`CHAT_SESSION_MAX_BYTES must not be below CHAT_SESSION_SUMMARY_BYTES; using the defaults ${DEFAULT_SESSION_MAX_BYTES} and ${DEFAULT_SESSION_SUMMARY_BYTES}.`);
  }
  return { settings, warnings };
}

/** Reads `APP_TIMEZONE` (an IANA zone) once; unset means UTC, and an unknown zone warns and falls back to UTC. */
export function timezoneFromEnv(env: NodeJS.ProcessEnv): { timeZone: string; warnings: string[] } {
  const raw = env.APP_TIMEZONE?.trim();
  if (!raw) return { timeZone: 'UTC', warnings: [] };
  try {
    new Intl.DateTimeFormat('en-CA', { timeZone: raw });
    return { timeZone: raw, warnings: [] };
  } catch {
    return { timeZone: 'UTC', warnings: [`APP_TIMEZONE must be an IANA time zone such as Asia/Jakarta; using UTC.`] };
  }
}

/** The calendar date in `timeZone` at `now`, as `YYYY-MM-DD`. */
export function todayInZone(timeZone: string, now: Date = new Date()): string {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(now);
  const part = (type: string) => parts.find((item) => item.type === type)?.value ?? '';
  return `${part('year')}-${part('month')}-${part('day')}`;
}

export function installGracefulShutdown(app: ClosableApp): () => void {
  let closing = false;
  const shutdown = async () => {
    if (closing) return;
    closing = true;
    try { await app.close(); } catch { process.exitCode = 1; }
  };
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);
  return () => { process.off('SIGTERM', shutdown); process.off('SIGINT', shutdown); };
}

export async function startServer(env: NodeJS.ProcessEnv = process.env) {
  const connectionString = connectionStringFromEnv(env);
  if (!connectionString) throw new Error('DATABASE_URL required (or database host, user, password).');
  if (!env.GEMINI_API_KEY && env.VITE_GEMINI_API_KEY) env.GEMINI_API_KEY = env.VITE_GEMINI_API_KEY;
  const { limits, warnings: limitWarnings } = providerLimitsFromEnv(env);
  const { timeZone, warnings: zoneWarnings } = timezoneFromEnv(env);
  const { settings: session, warnings: sessionWarnings } = chatSessionFromEnv(env);
  const { limits: requestLimits, warnings: requestWarnings } = requestLimitsFromEnv(env);
  const warnings = [...limitWarnings, ...zoneWarnings, ...sessionWarnings, ...requestWarnings];
  const logger = createDeferredLogger();
  const embedder = new GeminiEmbedder({
    timeoutMs: limits.embedTimeoutMs,
    concurrency: limits.embedConcurrency,
    batchSize: limits.embedBatchSize,
    batchTimeoutMs: limits.embedBatchTimeoutMs,
    batchAttempts: limits.embedBulkAttempts,
    retryMaxWaitMs: limits.embedRetryMaxWaitMs,
    quota: new QuotaWindow(limits.embedTextsPerMinute),
    logger,
  });
  const pool = new Pool({ connectionString, ssl: env.DATABASE_SSL === 'false' ? false : { rejectUnauthorized: false } });
  // An idle client that loses its connection emits 'error' on the pool; with no listener Node exits.
  // Log the code only (messages can carry host details). The pool drops that client and reconnects on demand.
  pool.on('error', (error: { code?: string }) => logger.warn({ code: error?.code }, 'pg_pool_idle_error'));
  const uiRoot = fileURLToPath(new URL('../../ui/dist/', import.meta.url));
  const app = buildApp(new RagService(new PgRepository(pool, embedder.dimensions), embedder, process.env.GEMINI_API_KEY, {
    firstTokenTimeoutMs: limits.firstTokenTimeoutMs,
    idleTimeoutMs: limits.idleTimeoutMs,
    auxTimeoutMs: limits.auxTimeoutMs,
    sessionSummaryBytes: session.summaryBytes,
    logger,
    today: () => todayInZone(timeZone),
  }), uiRoot, env, { maxBytes: session.maxBytes, maxTurns: session.maxTurns, idleMinutes: session.idleMinutes }, requestLimits) as unknown as ClosableApp;
  logger.bind(app.log);
  for (const warning of warnings) logger.warn({}, warning);
  app.addHook('onClose', async () => pool.end());
  const removeShutdownHandlers = installGracefulShutdown(app);
  app.addHook('onClose', async () => { removeShutdownHandlers(); });
  await app.listen({ host: '0.0.0.0', port: Number(env.PORT ?? 3000) });
  return app;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await startServer();
