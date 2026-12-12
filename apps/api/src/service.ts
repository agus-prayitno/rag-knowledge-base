import {
  DEFAULT_SESSION_SUMMARY_BYTES,
  DEFAULT_TOP_K,
  MAX_REWRITE_CHARS,
  MAX_SUMMARY_CHARS,
  SESSION_KEEP_TURNS,
  FileIdentityResolver,
  chunkText,
  normalizeDocumentText,
  deriveTag,
  describeLimitViolation,
  fileBytesViolation,
  fileChunksViolation,
  conflictError,
  RagError,
  limitExceededError,
  isFollowUp,
  describeEmptyQuestionRange,
  describeEmptyRange,
  normalizeTag,
  notFoundError,
  parseDateKind,
  parseEventDate,
  parseQuestionRange,
  sessionBytes,
  sha256Hex,
  unsupportedMediaTypeError,
  validationError,
  type BatchSummary,
  type ChatGenerationResult,
  type ChatNotice,
  type ChatSession,
  type ChatSource,
  type IngestLimit,
  type DateRange,
  type DeleteFileResult,
  type DocumentSummary,
  type DocumentText,
  type IngestCommandRequest,
  type IngestFailure,
  type IngestFileResult,
  type IngestProgressData,
  type IngestRetryCause,
  type IngestSseEvent,
  type IngestStage,
  type QuestionRange,
  type SetDateResult,
  type SetTagResult,
  type SseEvent,
} from '@rag/domain';
import { PrioritySemaphore, type Priority } from './concurrency.js';
import { QuotaWindow } from './quota.js';
import { IngestStageError, toIngestFailure } from './ingest-failure.js';
import { ProviderError, noopLogger, sleep, type ProviderLogger } from './provider.js';
import type { DateUpdate, Point, Repository, TagUpdate } from './repository.js';

/**
 * Turns the optional `event_date` / `date_kind` of a request into a write instruction.
 * Omitted date keeps the stored one, null clears it, a string sets it (kind kept unless given).
 */
export function dateUpdateFrom(request: { event_date?: unknown; date_kind?: unknown }): DateUpdate {
  if (request.date_kind !== undefined && typeof request.event_date !== 'string') {
    throw validationError('date_kind requires an event_date');
  }
  if (request.event_date === undefined) return { date: 'keep' };
  if (request.event_date === null) return { date: 'clear' };
  const value = parseEventDate(request.event_date, 'event_date');
  return { date: 'set', value, kind: request.date_kind === undefined ? 'keep' : parseDateKind(request.date_kind) };
}

function excerptPrefix(source: ChatSource): string {
  return source.event_date ? `(${source.date_kind ?? 'dated'} ${source.event_date}) ` : '';
}

export interface EmbedOptions {
  signal?: AbortSignal;
  priority?: Priority;
  /** Bulk only: called with the number of texts embedded so far, each time a group succeeds. */
  onProgress?: (done: number) => void;
  /** Bulk only: a group attempt failed and the group will wait, then try again. */
  onRetry?: (retry: EmbedRetry) => void;
  /** Bulk only: the group at the head of the quota queue has to wait `waitMs` or more for room. */
  onQuotaWait?: (wait: { group: number; waitMs: number }) => void;
  /** Bulk only: filled in while the call runs, for the per file log line. */
  usage?: EmbedUsage;
}

export interface EmbedRetry { group: number; attempt: number; maxAttempts: number; waitMs: number; cause: IngestRetryCause }
export interface EmbedUsage { groups: number; quotaWaitMs: number }

export interface RagServiceOptions {
  firstTokenTimeoutMs?: number;
  idleTimeoutMs?: number;
  /** Deadline for each follow up rewrite or summary call (not retried). */
  auxTimeoutMs?: number;
  /** A follow up whose session is over this many bytes is summarized first. */
  sessionSummaryBytes?: number;
  logger?: ProviderLogger;
  /** Today as `YYYY-MM-DD`, used to read time phrases when the caller sends no `today`. Defaults to the UTC date. */
  today?: () => string;
}

/** What an ingest tells its caller while a file is embedding. */
export type IngestProgress = Omit<IngestProgressData, 'source_path'>;

/** Everything an ingest reports while it runs; every callback is optional. */
export interface IngestListener {
  progress?: (progress: IngestProgress) => void;
  retry?: (retry: EmbedRetry) => void;
  quotaWait?: (wait: { group: number; waitMs: number }) => void;
}

/** Per request inputs for reading a time phrase out of the question. */
export interface ChatAsk {
  today?: string;
  inferRange?: boolean;
}

export interface GeminiEmbedderOptions {
  key?: string;
  timeoutMs?: number;
  concurrency?: number;
  /** Texts per `batchEmbedContents` call (bulk path). */
  batchSize?: number;
  /** Deadline for one group attempt, body read included (bulk path). */
  batchTimeoutMs?: number;
  /** Attempts per group, the first included (bulk path). */
  batchAttempts?: number;
  /** Longest wait before a retry; a 429 asking for more fails the group at once (bulk path). */
  retryMaxWaitMs?: number;
  /** Shared count of texts per minute. Without one, a window so large that nothing waits. */
  quota?: QuotaWindow;
  logger?: ProviderLogger;
}

export interface Embedder {
  readonly model: string;
  readonly dimensions: number;
  readonly configured: boolean;
  embed(texts: string[], options?: EmbedOptions): Promise<number[][]>;
}

interface GeminiEmbeddingResponse {
  embedding?: { values?: unknown };
}

interface GeminiBatchEmbeddingResponse {
  embeddings?: Array<{ values?: unknown }>;
}

interface GeminiGenerationResponse {
  candidates?: Array<{ finishReason?: unknown; content?: { parts?: Array<{ text?: unknown }> } }>;
}

type AttemptFailure = { ok: false; cause: 'timeout' | 'status' | 'network'; status?: number; retryable: boolean; retryAfter?: string | null; retryInfoMs?: number; dailyQuota?: boolean };
type AttemptResult = { ok: true; values: number[] } | AttemptFailure;
type BatchAttemptResult = { ok: true; vectors: number[][] } | AttemptFailure;

const EMBEDDING_MODEL = 'gemini-embedding-2';
const REUSE_LOOKUP_BATCH = 500;

const MAX_RETRY_AFTER_MS = 5000;

export function retryDelayMs(retryAfter: string | null | undefined): number {
  if (retryAfter && /^\d+$/.test(retryAfter.trim())) {
    return Math.min(Number(retryAfter.trim()) * 1000, MAX_RETRY_AFTER_MS);
  }
  return 500 + Math.random() * 500;
}

/**
 * The wait Gemini asks for in a 429 body (`error.details[]` with a `RetryInfo` entry), in milliseconds rounded up.
 * Anything that is not that exact shape gives undefined, and the caller backs off instead.
 */
export function parseRetryInfoMs(body: string): number | undefined {
  try {
    const details = (JSON.parse(body) as { error?: { details?: unknown } })?.error?.details;
    if (!Array.isArray(details)) return undefined;
    for (const detail of details) {
      if (detail?.['@type'] !== 'type.googleapis.com/google.rpc.RetryInfo') continue;
      const delay = detail.retryDelay;
      if (typeof delay === 'string' && /^\d+(\.\d+)?s$/.test(delay)) return Math.ceil(Number.parseFloat(delay) * 1000);
    }
  } catch { /* not JSON */ }
  return undefined;
}

/** True when a 429 body names a per day quota (`QuotaFailure` violation id with `PerDay`): waiting a minute cannot help. */
export function isDailyQuota(body: string): boolean {
  try {
    const details = (JSON.parse(body) as { error?: { details?: unknown } })?.error?.details;
    if (!Array.isArray(details)) return false;
    return details.some((detail) => detail?.['@type'] === 'type.googleapis.com/google.rpc.QuotaFailure'
      && Array.isArray(detail.violations)
      && detail.violations.some((violation: { quotaId?: unknown }) => typeof violation?.quotaId === 'string' && violation.quotaId.includes('PerDay')));
  } catch { return false; }
}

function retryCause(failure: AttemptFailure): IngestRetryCause {
  if (failure.cause === 'timeout') return 'timeout';
  if (failure.cause === 'network') return 'network';
  return failure.status === 429 ? 'rate_limited' : 'server';
}

export class GeminiEmbedder implements Embedder {
  readonly model = EMBEDDING_MODEL;
  readonly dimensions = 1536;
  private readonly key: string | undefined;
  private readonly timeoutMs: number;
  private readonly batchSize: number;
  private readonly batchTimeoutMs: number;
  private readonly batchAttempts: number;
  private readonly retryMaxWaitMs: number;
  private readonly quota: QuotaWindow;
  private readonly logger: ProviderLogger;
  private readonly slots: PrioritySemaphore;

  constructor(options: GeminiEmbedderOptions = {}) {
    this.key = 'key' in options ? options.key : process.env.GEMINI_API_KEY;
    this.timeoutMs = options.timeoutMs ?? 15000;
    this.quota = options.quota ?? new QuotaWindow(1000000);
    // A group must always fit the bulk budget, or it could never be sent.
    this.batchSize = Math.min(options.batchSize ?? 30, this.quota.bulkBudget);
    this.batchTimeoutMs = options.batchTimeoutMs ?? 30000;
    this.batchAttempts = options.batchAttempts ?? 4;
    this.retryMaxWaitMs = options.retryMaxWaitMs ?? 90000;
    this.logger = options.logger ?? noopLogger;
    this.slots = new PrioritySemaphore(options.concurrency ?? 4);
  }

  get configured(): boolean {
    return Boolean(this.key);
  }

  async embed(texts: string[], options: EmbedOptions = {}): Promise<number[][]> {
    const key = this.key;
    const priority = options.priority ?? 'bulk';
    if (!key) {
      throw priority === 'bulk' ? new ProviderError('not_configured', 'embed') : new Error('GEMINI_API_KEY not configured');
    }

    // One controller per call: the first final failure cancels the sibling texts or groups.
    const sibling = new AbortController();
    const signal = options.signal ? AbortSignal.any([options.signal, sibling.signal]) : sibling.signal;
    let failure: unknown;
    // Runs while the failing attempt still holds its slot, so no queued text can start first.
    const fail = (error: ProviderError) => {
      if (failure !== undefined) return;
      failure = error;
      sibling.abort(error);
    };

    let settled: Array<PromiseSettledResult<number[][]>>;
    if (priority === 'interactive') {
      settled = (await Promise.allSettled(texts.map((text) => this.embedText(key, text, priority, signal, fail)))).map(
        (result): PromiseSettledResult<number[][]> => result.status === 'fulfilled' ? { status: 'fulfilled', value: [result.value] } : result,
      );
    } else {
      let done = 0;
      const groups: string[][] = [];
      for (let start = 0; start < texts.length; start += this.batchSize) groups.push(texts.slice(start, start + this.batchSize));
      if (options.usage) options.usage.groups = groups.length;
      settled = await Promise.allSettled(groups.map(async (group, index) => {
        const vectors = await this.embedGroup(key, group, index, signal, fail, options);
        done += vectors.length;
        if (failure === undefined) options.onProgress?.(done);
        return vectors;
      }));
    }

    const vectors: number[][] = [];
    for (const result of settled) {
      if (result.status === 'fulfilled') vectors.push(...result.value);
    }
    if (vectors.length === texts.length) return vectors;
    if (failure !== undefined) throw failure;
    throw options.signal?.reason ?? new Error('Embedding cancelled');
  }

  /**
   * One group of texts, in order, as bulk lane requests. Each attempt first waits for room in the quota window
   * (holding no slot), then takes a slot, then starts its quota entry and its request together.
   */
  private async embedGroup(
    key: string, group: string[], index: number, signal: AbortSignal, fail: (error: ProviderError) => void, options: EmbedOptions,
  ): Promise<number[][]> {
    for (let attempt = 1; ; attempt += 1) {
      const ticket = await this.quota.acquireBulk(group.length, signal, (waitMs) => options.onQuotaWait?.({ group: index, waitMs }));
      if (options.usage) options.usage.quotaWaitMs += ticket.waitedMs;
      let release: () => void;
      try {
        release = await this.slots.acquire('bulk', signal);
      } catch (error) {
        ticket.release();
        throw error;
      }
      const startedAt = performance.now();
      let result: BatchAttemptResult;
      try {
        signal.throwIfAborted();
        ticket.start();
        result = await this.attemptBatch(key, group, signal);
      } catch (error) {
        ticket.release(); // does nothing once started: a sent request stays counted
        release();
        throw error;
      }
      if (result.ok) { release(); return result.vectors; }

      // A 429 that names its own wait uses it (and holds back every other group); anything else backs off.
      const overCap = result.retryInfoMs !== undefined && result.retryInfoMs > this.retryMaxWaitMs;
      const willRetry = result.retryable && attempt < this.batchAttempts && !overCap;
      let waitMs = 0;
      let waitSource: 'retry_info' | 'backoff' = 'backoff';
      if (willRetry) {
        if (result.retryInfoMs !== undefined) {
          waitSource = 'retry_info';
          waitMs = result.retryInfoMs;
          this.quota.block(waitMs);
        } else {
          waitMs = Math.min(1000 * 2 ** (attempt - 1), this.retryMaxWaitMs);
        }
        waitMs += Math.floor(Math.random() * 500);
      }
      this.logger.warn({
        op: 'embed',
        phase: 'request',
        attempt,
        cause: result.cause,
        outcome: willRetry ? 'retry' : 'failed',
        elapsed_ms: Math.round(performance.now() - startedAt),
        batch_size: group.length,
        max_attempts: this.batchAttempts,
        ...(result.status === undefined ? {} : { status: result.status }),
        ...(willRetry ? { wait_ms: waitMs, wait_source: waitSource } : {}),
      }, 'Gemini embedding attempt failed');

      if (!willRetry) {
        const detail = { attempts: attempt, retryable: result.retryable };
        const error = result.cause === 'timeout'
          ? new ProviderError('timeout', 'embed', this.batchTimeoutMs, detail)
          : new ProviderError(result.dailyQuota ? 'daily_quota' : result.status === 429 ? 'rate_limited' : 'provider_failed', 'embed', undefined, detail);
        fail(error);
        release();
        throw error;
      }
      release(); // the slot is free during the wait
      options.onRetry?.({ group: index, attempt, maxAttempts: this.batchAttempts, waitMs, cause: retryCause(result) });
      await sleep(waitMs, signal);
    }
  }

  /** One `batchEmbedContents` attempt. Every vector must be exactly `dimensions` long, or nothing is used. */
  private async attemptBatch(key: string, group: string[], signal: AbortSignal): Promise<BatchAttemptResult> {
    const timer = new AbortController();
    const timeout = setTimeout(() => timer.abort(), this.batchTimeoutMs);
    try {
      const response = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/${EMBEDDING_MODEL}:batchEmbedContents?key=${encodeURIComponent(key)}`,
        {
          method: 'POST',
          signal: AbortSignal.any([signal, timer.signal]),
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            requests: group.map((text) => ({
              model: `models/${EMBEDDING_MODEL}`,
              content: { parts: [{ text }] },
              outputDimensionality: this.dimensions,
            })),
          }),
        },
      );
      if (!response.ok) {
        const status = response.status;
        let retryInfoMs: number | undefined;
        let dailyQuota = false;
        if (status === 429) {
          // Read inside this attempt's deadline; an unreadable body just means a plain backoff.
          const text = await response.text().catch(() => '');
          retryInfoMs = parseRetryInfoMs(text);
          dailyQuota = isDailyQuota(text);
        } else {
          void response.body?.cancel().catch(() => undefined);
        }
        return {
          ok: false, cause: 'status', status,
          retryable: !dailyQuota && (status === 429 || (status >= 500 && status <= 599)),
          ...(dailyQuota ? { dailyQuota } : {}),
          ...(retryInfoMs === undefined ? {} : { retryInfoMs }),
        };
      }
      const body = await response.json() as GeminiBatchEmbeddingResponse;
      const embeddings = body.embeddings;
      if (!Array.isArray(embeddings) || embeddings.length !== group.length) {
        return { ok: false, cause: 'status', status: response.status, retryable: false };
      }
      const vectors: number[][] = [];
      for (const embedding of embeddings) {
        const values = embedding?.values;
        if (!Array.isArray(values) || values.length !== this.dimensions || !values.every((value) => typeof value === 'number')) {
          return { ok: false, cause: 'status', status: response.status, retryable: false };
        }
        vectors.push(values);
      }
      return { ok: true, vectors };
    } catch (error) {
      if (signal.aborted) throw signal.reason;
      if (timer.signal.aborted) return { ok: false, cause: 'timeout', retryable: true };
      // A malformed 2xx body (json() rejecting) is not a network failure.
      if (error instanceof SyntaxError) return { ok: false, cause: 'status', retryable: false };
      return { ok: false, cause: 'network', retryable: true };
    } finally {
      clearTimeout(timeout);
    }
  }

  private async embedText(key: string, text: string, priority: Priority, signal: AbortSignal, fail: (error: ProviderError) => void): Promise<number[]> {
    for (let attempt = 1; ; attempt += 1) {
      const release = await this.slots.acquire(priority, signal);
      const startedAt = performance.now();
      let result: AttemptResult;
      try {
        signal.throwIfAborted();
        result = await this.attempt(key, text, signal);
      } catch (error) {
        release();
        throw error;
      }
      if (result.ok) { release(); return result.values; }

      const willRetry = result.retryable && attempt === 1;
      this.logger.warn({
        op: 'embed',
        phase: 'request',
        attempt,
        cause: result.cause,
        outcome: willRetry ? 'retry' : 'failed',
        elapsed_ms: Math.round(performance.now() - startedAt),
        ...(result.status === undefined ? {} : { status: result.status }),
      }, 'Gemini embedding attempt failed');

      if (!willRetry) {
        const error = result.cause === 'timeout'
          ? new ProviderError('timeout', 'embed', this.timeoutMs)
          : new ProviderError(result.status === 429 ? 'rate_limited' : 'provider_failed', 'embed');
        fail(error);
        release();
        throw error;
      }
      release(); // the slot is free during the backoff
      await sleep(retryDelayMs(result.retryAfter), signal);
    }
  }

  /** One HTTP attempt. Throws the abort reason when the caller or a sibling cancelled it. */
  private async attempt(key: string, text: string, signal: AbortSignal): Promise<AttemptResult> {
    const timer = new AbortController();
    const timeout = setTimeout(() => timer.abort(), this.timeoutMs);
    try {
      this.quota.record(1); // counted, never made to wait: chat has its own reserve
      const response = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/gemini-embedding-2:embedContent?key=${encodeURIComponent(key)}`,
        {
          method: 'POST',
          signal: AbortSignal.any([signal, timer.signal]),
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            content: { parts: [{ text }] },
            outputDimensionality: this.dimensions,
          }),
        },
      );
      if (!response.ok) {
        const status = response.status;
        void response.body?.cancel().catch(() => undefined);
        return {
          ok: false, cause: 'status', status,
          retryable: status === 429 || (status >= 500 && status <= 599),
          retryAfter: response.headers.get('retry-after'),
        };
      }
      const body = await response.json() as GeminiEmbeddingResponse;
      const values = body.embedding?.values;
      if (!Array.isArray(values) || !values.every((value) => typeof value === 'number')) {
        return { ok: false, cause: 'status', status: response.status, retryable: false };
      }
      return { ok: true, values };
    } catch (error) {
      if (signal.aborted) throw signal.reason;
      if (timer.signal.aborted) return { ok: false, cause: 'timeout', retryable: true };
      // A malformed 2xx body (json() rejecting) is not a network failure.
      if (error instanceof SyntaxError) return { ok: false, cause: 'status', retryable: false };
      return { ok: false, cause: 'network', retryable: true };
    } finally {
      clearTimeout(timeout);
    }
  }
}

export class FakeEmbedder implements Embedder {
  readonly model = 'fake-embedding';
  readonly configured = true;

  /** `groupSize` only decides how often `onProgress` is called, as the real bulk path does per group. */
  constructor(readonly dimensions = 8, private readonly groupSize = 30) {}

  async embed(texts: string[], options?: EmbedOptions): Promise<number[][]> {
    const vectors = texts.map((text) => {
      const embedding = Array<number>(this.dimensions).fill(0);
      for (const character of text) embedding[character.charCodeAt(0) % this.dimensions] += 1;
      return embedding;
    });
    if (options?.priority !== 'interactive') {
      if (options?.usage) options.usage.groups = Math.ceil(texts.length / this.groupSize);
      for (let done = this.groupSize; done < texts.length + this.groupSize; done += this.groupSize) options?.onProgress?.(Math.min(done, texts.length));
    }
    return vectors;
  }
}

type AuxCause = 'timeout' | 'provider' | 'invalid_output';

class AuxCallError extends Error {
  constructor(readonly cause: AuxCause) { super(`Follow up helper call failed (${cause})`); }
}

const REWRITE_PROMPT = 'Rewrite the follow up as one standalone search question for a document knowledge base, using the conversation only to resolve references (those, it, that ticket, the second one). Keep any time phrase exactly as written, and carry an earlier time phrase forward only when the follow up still refers to the same set. Do not answer. If the follow up already stands alone or changes topic, return it unchanged. Return only the question.';
const SUMMARY_PROMPT = 'Summarize this conversation as memory for later follow ups. Keep the topics asked about, document names and source paths, ticket IDs, time ranges, and conclusions. At most 1500 characters, plain text.';
const REWRITE_ANSWER_CHARS = 600;
const QUOTE_CHARS = '"\'`\u201C\u201D\u2018\u2019';

const turnLines = (session: ChatSession, answerChars?: number): string => session.turns
  .map((turn) => `User: ${turn.question}\nAssistant: ${answerChars === undefined ? turn.answer : turn.answer.slice(0, answerChars)}${turn.source_paths.length ? `\nSources: ${turn.source_paths.join(', ')}` : ''}`)
  .join('\n');

/** Trims, collapses whitespace and strips one pair of wrapping quotes. Null when nothing usable is left. */
function cleanRewrite(text: string): string | null {
  let value = text.replace(/\s+/g, ' ').trim();
  if (value.length >= 2 && QUOTE_CHARS.includes(value[0]) && QUOTE_CHARS.includes(value[value.length - 1])) value = value.slice(1, -1).trim();
  if (!value || [...value].every((character) => QUOTE_CHARS.includes(character)) || value.length > MAX_REWRITE_CHARS) return null;
  return value;
}

export class RagService {
  constructor(
    private readonly repo: Repository,
    private readonly embedder: Embedder,
    public geminiKey = process.env.GEMINI_API_KEY,
    options: RagServiceOptions = {},
  ) {
    this.firstTokenTimeoutMs = options.firstTokenTimeoutMs ?? 20000;
    this.idleTimeoutMs = options.idleTimeoutMs ?? 15000;
    this.auxTimeoutMs = options.auxTimeoutMs ?? 8000;
    this.sessionSummaryBytes = options.sessionSummaryBytes ?? DEFAULT_SESSION_SUMMARY_BYTES;
    this.logger = options.logger ?? noopLogger;
    this.today = options.today ?? (() => new Date().toISOString().slice(0, 10));
  }

  private readonly today: () => string;
  private readonly firstTokenTimeoutMs: number;
  private readonly idleTimeoutMs: number;
  private readonly auxTimeoutMs: number;
  private readonly sessionSummaryBytes: number;
  private readonly logger: ProviderLogger;

  async ingest(request: IngestCommandRequest, signal?: AbortSignal, listener: IngestListener = {}): Promise<IngestFileResult> {
    // Each step names itself, so a failure says where it happened.
    let stage: IngestStage = 'validate';
    const startedAt = performance.now();
    const usage: EmbedUsage = { groups: 0, quotaWaitMs: 0 };
    let fileId: string | undefined;
    let total = 0;
    let reused = 0;
    let limit: IngestLimit | undefined;
    // One info line per file that finished (not one that was cancelled), never with text or keys.
    const finish = (outcome: 'ok' | 'failed', failure?: unknown) => this.logger.info({
      op: 'ingest',
      ...(fileId === undefined ? {} : { file_id: fileId }),
      chunks_total: total,
      chunks_reused: reused,
      groups: usage.groups,
      quota_wait_ms: Math.round(usage.quotaWaitMs),
      outcome,
      ...(outcome === 'failed' ? { stage, ...(limit === undefined ? {} : { limit }), ...(failure instanceof RagError && failure.reason ? { reason: failure.reason } : {}) } : {}),
      elapsed_ms: Math.round(performance.now() - startedAt),
    }, 'Ingest finished');
    try {
      if (!request.content?.trim()) throw validationError('content must be non-empty string');
      if (!/\.(md|markdown|txt|text)$/i.test(request.source_path)) {
        throw unsupportedMediaTypeError('Only markdown and text files are supported');
      }

      const bytesOver = fileBytesViolation(request.content);
      if (bytesOver) { limit = bytesOver.limit; throw limitExceededError(describeLimitViolation(bytesOver)); }

      // Validate the date before any embedding call or database work.
      const dateUpdate = dateUpdateFrom(request);
      const identity = await new FileIdentityResolver().resolve(request.source_path, request.source_name);
      // Omitted tag keeps the stored one; the path rule only seeds a brand new document.
      const derived = deriveTag(identity.source_path);
      const tagUpdate: TagUpdate = request.tag === undefined
        ? { tag: 'keep', fallback: derived === null ? null : normalizeTag(derived) }
        : { tag: 'set', value: request.tag === null ? null : normalizeTag(request.tag) };
      fileId = identity.file_id;
      const expectedHash = request.expected_text_hash;
      if (expectedHash !== undefined && (typeof expectedHash !== 'string' || !/^[0-9a-f]{64}$/.test(expectedHash))) {
        throw validationError('expected_text_hash must be 64 lowercase hex characters');
      }
      const text = normalizeDocumentText(request.content);
      const chunks = chunkText(text).chunks;
      total = chunks.length;
      const chunksOver = fileChunksViolation(total);
      if (chunksOver) { limit = chunksOver.limit; throw limitExceededError(describeLimitViolation(chunksOver)); }
      // A save based on an out of date copy stops here, before any embedding. The transaction checks again under a row lock.
      if (expectedHash !== undefined) {
        let current: string | null | undefined;
        try { current = await this.repo.textOf(identity.file_id); } catch (error) { stage = 'store'; throw error; }
        if (current === undefined) throw notFoundError('No document found for path');
        if (current === null) throw validationError('The document has no stored text; ingest it again before editing', 'text_not_stored');
        if (await sha256Hex(current) !== expectedHash) throw conflictError('The document changed since you opened it');
      }
      listener.progress?.({ chunks_total: total, chunks_ready: 0, chunks_reused: 0 });

      stage = 'embed';
      const hashes = await Promise.all(chunks.map((chunk) => sha256Hex(chunk.text)));
      const stored = await this.findStored(hashes, signal);
      reused = hashes.filter((hash) => stored.has(hash)).length;
      if (reused) listener.progress?.({ chunks_total: total, chunks_ready: reused, chunks_reused: reused });

      // Each distinct missing text is embedded once, in chunk order.
      const missing = new Map<string, string>();
      chunks.forEach((chunk, index) => {
        if (!stored.has(hashes[index]) && !missing.has(hashes[index])) missing.set(hashes[index], chunk.text);
      });
      const fresh = new Map<string, number[]>();
      if (missing.size) {
        const missingHashes = [...missing.keys()];
        const vectors = await this.embedder.embed([...missing.values()], {
          signal,
          priority: 'bulk',
          onProgress: (done) => listener.progress?.({ chunks_total: total, chunks_ready: Math.min(total, reused + done), chunks_reused: reused }),
          onRetry: listener.retry,
          onQuotaWait: listener.quotaWait,
          usage,
        });
        missingHashes.forEach((hash, index) => fresh.set(hash, vectors[index]));
      }
      // A cancelled document must never reach the database transaction.
      signal?.throwIfAborted();
      const points: Point[] = await Promise.all(chunks.map(async (chunk, index) => ({
        point_id: await sha256Hex(`${identity.file_id}:${chunk.index}:${chunk.text}`),
        file_id: identity.file_id,
        chunk_index: chunk.index,
        content_hash: hashes[index],
        text: chunk.text,
        embedding: (stored.get(hashes[index]) ?? fresh.get(hashes[index]))!,
        source_path: identity.source_path,
        source_name: identity.source_name,
        content_size: Buffer.byteLength(request.content),
        embedding_model: this.embedder.model,
        char_start: chunk.start,
        char_end: chunk.end,
      })));

      stage = 'store';
      const saved = await this.repo.replace(points, dateUpdate, tagUpdate, text, expectedHash);
      finish('ok');
      return { ...identity, chunk_count: chunks.length, updated_at: new Date().toISOString(), tag: saved.tag, event_date: saved.event_date, date_kind: saved.date_kind, reused_chunks: reused };
    } catch (error) {
      // A cancellation is not a failure of any step; callers read it from their own signal.
      if (signal?.aborted && error === signal.reason) throw error;
      finish('failed', error);
      throw new IngestStageError(stage, error);
    }
  }

  /** Stored vectors for these chunk hashes, same model and size only. A failed lookup means no reuse, never a failed file. */
  private async findStored(hashes: string[], signal?: AbortSignal): Promise<Map<string, number[]>> {
    const stored = new Map<string, number[]>();
    const distinct = [...new Set(hashes)];
    try {
      for (let start = 0; start < distinct.length; start += REUSE_LOOKUP_BATCH) {
        const found = await this.repo.findEmbeddings(distinct.slice(start, start + REUSE_LOOKUP_BATCH), this.embedder.model);
        for (const [hash, vector] of found) {
          if (vector.length === this.embedder.dimensions) stored.set(hash, vector);
        }
      }
    } catch (error) {
      if (signal?.aborted) throw error;
      this.logger.warn({ op: 'reuse_lookup', outcome: 'skipped', chunks: hashes.length }, 'Reuse lookup failed, embedding every chunk');
      return new Map();
    }
    return stored;
  }

  /** Ingests files one at a time. `onEvent` receives `file_start`, `progress`, `file_done` and `file_failed` in order. */
  async batch(files: IngestCommandRequest[], signal?: AbortSignal, onEvent?: (event: IngestSseEvent) => void): Promise<BatchSummary<IngestFileResult>> {
    const succeeded: IngestFileResult[] = [];
    const failed: IngestFailure[] = [];
    for (const [index, file] of files.entries()) {
      if (signal?.aborted) break;
      onEvent?.({ event: 'file_start', data: { source_path: file.source_path, index, total_files: files.length } });
      try {
        const result = await this.ingest(file, signal, {
          progress: (progress) => onEvent?.({ event: 'progress', data: { source_path: file.source_path, ...progress } }),
          retry: (retry) => onEvent?.({ event: 'retry', data: { source_path: file.source_path, group: retry.group, attempt: retry.attempt, max_attempts: retry.maxAttempts, wait_ms: retry.waitMs, cause: retry.cause } }),
          quotaWait: (wait) => onEvent?.({ event: 'quota_wait', data: { source_path: file.source_path, group: wait.group, wait_ms: wait.waitMs } }),
        });
        succeeded.push(result);
        onEvent?.({ event: 'file_done', data: result });
      } catch (error) {
        if (signal?.aborted) break;
        const failure = toIngestFailure(error, file.source_path);
        failed.push(failure);
        onEvent?.({ event: 'file_failed', data: failure });
      }
    }
    return { succeeded, failed, has_failures: failed.length > 0 };
  }

  async delete(path: string): Promise<DeleteFileResult> {
    const identity = await new FileIdentityResolver().resolve(path);
    const deletedChunks = await this.repo.delete(identity.file_id);
    if (!deletedChunks) throw validationError('No document found for path');
    return { file_id: identity.file_id, source_path: identity.source_path, deleted_chunks: deletedChunks };
  }

  /** One stored document with its text and chunk ranges. An unknown path is NOT_FOUND. */
  async document(path: string): Promise<DocumentText> {
    if (!path.trim()) throw validationError('source_path must be a non-empty string');
    const identity = await new FileIdentityResolver().resolve(path);
    const found = await this.repo.document(identity.file_id);
    if (!found) throw notFoundError('No document found for path');
    return { ...found, text_hash: found.content === null ? null : await sha256Hex(found.content) };
  }

  async tag(path: string, tag: string | null): Promise<SetTagResult> {
    const identity = await new FileIdentityResolver().resolve(path);
    const normalizedTag = tag === null ? null : normalizeTag(tag);
    await this.repo.tag(identity.file_id, normalizedTag);
    return { file_id: identity.file_id, source_path: identity.source_path, tag: normalizedTag };
  }

  async setDate(path: string, eventDate: string | null | undefined, dateKind?: unknown): Promise<SetDateResult> {
    if (eventDate === undefined) throw validationError('event_date must be a string or null');
    // The row editor clears with `{ event_date: null, date_kind: null }`; a real kind with no date would label nothing.
    if (eventDate === null && dateKind !== undefined && dateKind !== null) throw validationError('date_kind requires an event_date');
    const update = eventDate === null ? dateUpdateFrom({ event_date: null }) : dateUpdateFrom({ event_date: eventDate, date_kind: dateKind });
    const identity = await new FileIdentityResolver().resolve(path);
    const dates = await this.repo.setDate(identity.file_id, update);
    return { file_id: identity.file_id, source_path: identity.source_path, event_date: dates.event_date, date_kind: dates.date_kind };
  }

  async chat(question: string, topK = DEFAULT_TOP_K, signal?: AbortSignal, range?: DateRange, ask?: ChatAsk): Promise<ChatGenerationResult> {
    return (await this.retrieve(question, topK, signal, range, ask)).result;
  }

  /** Retrieves excerpts. `applied` is the range actually used: the explicit one, else one read from the question. */
  private async retrieve(question: string, topK: number, signal: AbortSignal | undefined, range: DateRange | undefined, ask: ChatAsk | undefined): Promise<{ result: ChatGenerationResult; applied?: DateRange }> {
    if (!question.trim()) throw validationError('question must be non-empty string');
    // An explicit From / To always wins, and then the question is not read at all.
    let applied = range;
    let questionRange: QuestionRange | undefined;
    let searchText = question;
    if (!range && ask?.inferRange !== false) {
      const parsed = parseQuestionRange(question, ask?.today ?? this.today());
      questionRange = parsed.question_range;
      if (questionRange?.status === 'applied') {
        applied = { ...(questionRange.from ? { from: questionRange.from } : {}), ...(questionRange.to ? { to: questionRange.to } : {}) };
        searchText = parsed.search_text;
      }
    }
    const [queryEmbedding] = await this.embedder.embed([searchText], { signal, priority: 'interactive' });
    const hits = await (applied ? this.repo.search(queryEmbedding, topK, applied) : this.repo.search(queryEmbedding, topK));
    const sources: ChatSource[] = hits.map((hit) => ({
      file_id: hit.file_id,
      source_path: hit.source_path,
      chunk_index: hit.chunk_index,
      similarity: Number(hit.similarity),
      snippet: hit.text.slice(0, 240),
      event_date: hit.event_date ?? null,
      date_kind: hit.date_kind ?? null,
    }));
    const empty = questionRange?.status === 'applied' ? describeEmptyQuestionRange(questionRange)
      : applied ? describeEmptyRange(applied)
      : 'No matching documents found in the knowledge base.';
    return {
      applied,
      result: {
        answer: hits.length ? hits.map((hit) => hit.text).join('\n\n').slice(0, 1800) : empty,
        sources,
        ...(questionRange ? { question_range: questionRange } : {}),
      },
    };
  }

  /**
   * One non streamed generation call for the follow up helpers. No retry; stops after `auxTimeoutMs`.
   * Rethrows the abort reason when the client went away, and throws `AuxCallError` for every other failure.
   */
  private async auxGenerate(op: 'rewrite' | 'summarize', prompt: string, maxOutputTokens: number, signal: AbortSignal | undefined, session: ChatSession): Promise<string> {
    const key = this.geminiKey;
    if (!key) throw new AuxCallError('provider');
    const timer = new AbortController();
    const timeout = setTimeout(() => timer.abort(), this.auxTimeoutMs);
    const startedAt = performance.now();
    let cause: AuxCause = 'provider';
    try {
      const model = process.env.GEMINI_GENERATION_MODEL ?? 'gemini-3.5-flash-lite';
      const response = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(key)}`,
        {
          method: 'POST',
          signal: signal ? AbortSignal.any([signal, timer.signal]) : timer.signal,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ contents: [{ parts: [{ text: prompt }] }], generationConfig: { temperature: 0, maxOutputTokens } }),
        },
      );
      if (!response.ok) { void response.body?.cancel().catch(() => undefined); throw new AuxCallError('provider'); }
      const candidate = ((await response.json()) as GeminiGenerationResponse).candidates?.[0];
      const text = (candidate?.content?.parts ?? []).map((part) => typeof part.text === 'string' ? part.text : '').join('');
      const reason = candidate?.finishReason;
      const accepted = reason === undefined || reason === 'STOP' || (op === 'summarize' && reason === 'MAX_TOKENS');
      if (!candidate || !text.trim() || !accepted) throw new AuxCallError('invalid_output');
      return text;
    } catch (error) {
      if (signal?.aborted) throw signal.reason ?? error;
      if (error instanceof AuxCallError) cause = error.cause;
      else if (timer.signal.aborted) cause = 'timeout';
      else if (error instanceof SyntaxError) cause = 'invalid_output';
      this.logger.warn({
        op, cause, outcome: 'failed', elapsed_ms: Math.round(performance.now() - startedAt),
        session_bytes: sessionBytes(session), turns: session.turns.length,
      }, 'Follow up helper call failed');
      throw new AuxCallError(cause);
    } finally {
      clearTimeout(timeout);
    }
  }

  /** Summarizes the existing summary plus the oldest turns. Returns the new summary text. */
  private async summarize(session: ChatSession, signal: AbortSignal | undefined): Promise<string> {
    const folded: ChatSession = { summary: session.summary, turns: session.turns.slice(0, -SESSION_KEEP_TURNS) };
    const prompt = `${SUMMARY_PROMPT}\n\n${folded.summary?.trim() ? `Existing summary:\n${folded.summary}\n\n` : ''}Conversation:\n${turnLines(folded)}`;
    const text = (await this.auxGenerate('summarize', prompt, 800, signal, session)).trim().slice(0, MAX_SUMMARY_CHARS);
    if (!text) throw new AuxCallError('invalid_output');
    return text;
  }

  /** Rewrites a follow up into one standalone question. */
  private async rewrite(question: string, session: ChatSession, signal: AbortSignal | undefined): Promise<string> {
    const prompt = `${REWRITE_PROMPT}\n\n${session.summary?.trim() ? `Summary:\n${session.summary}\n\n` : ''}Conversation:\n${turnLines(session, REWRITE_ANSWER_CHARS)}\n\nFollow up: ${question}`;
    const cleaned = cleanRewrite(await this.auxGenerate('rewrite', prompt, 256, signal, session));
    if (!cleaned) {
      this.logger.warn({ op: 'rewrite', cause: 'invalid_output', outcome: 'failed', elapsed_ms: 0, session_bytes: sessionBytes(session), turns: session.turns.length }, 'Follow up helper call failed');
      throw new AuxCallError('invalid_output');
    }
    return cleaned;
  }

  async *chatEvents(question: string, topK = DEFAULT_TOP_K, signal?: AbortSignal, range?: DateRange, ask?: ChatAsk, session?: ChatSession): AsyncGenerator<SseEvent> {
    // Follow up memory: summarize when large, rewrite into one standalone question, then report both.
    let searchQuestion = question;
    let working: ChatSession | undefined;
    if (isFollowUp(session)) {
      working = session;
      const notices: ChatNotice[] = [];
      let summary: string | undefined;
      let folded: number | undefined;
      if (!this.geminiKey) {
        notices.push({ code: 'FOLLOW_UP_NOT_REWRITTEN', message: 'Follow up memory needs a generation key; searched with your question as typed.' });
      } else {
        try {
          if (sessionBytes(session) > this.sessionSummaryBytes && session.turns.length > SESSION_KEEP_TURNS) {
            try {
              summary = await this.summarize(session, signal);
              folded = session.turns.length - SESSION_KEEP_TURNS;
              working = { summary, turns: session.turns.slice(-SESSION_KEEP_TURNS) };
            } catch (error) {
              if (!(error instanceof AuxCallError)) throw error;
              notices.push({ code: 'SESSION_NOT_SUMMARIZED', message: "Couldn't summarize earlier messages; using them as they are." });
            }
          }
          try {
            searchQuestion = await this.rewrite(question, working, signal);
          } catch (error) {
            if (!(error instanceof AuxCallError)) throw error;
            notices.push({ code: 'FOLLOW_UP_NOT_REWRITTEN', message: "Couldn't rewrite your follow up; searched with it as typed." });
          }
        } catch {
          return; // the client went away during a helper call
        }
      }
      if (signal?.aborted) return;
      for (const notice of notices) yield { event: 'notice', data: { ...notice } };
      yield { event: 'session', data: { search_question: searchQuestion, ...(summary === undefined ? {} : { summary, folded_turns: folded }) } };
    }

    let fallback: ChatGenerationResult;
    let applied: DateRange | undefined;
    try {
      ({ result: fallback, applied } = await this.retrieve(searchQuestion, topK, signal, range, ask));
    } catch {
      if (signal?.aborted) return;
      yield {
        event: 'error',
        data: {
          code: 'EMBEDDING_PROVIDER_ERROR',
          message: 'Unable to retrieve relevant documents. Please try again.',
        },
      };
      return;
    }
    if (signal?.aborted) return;
    yield { event: 'sources', data: { sources: fallback.sources, ...(fallback.question_range ? { question_range: fallback.question_range } : {}) } };

    // A range that matched nothing (explicit, or read from the question) never reaches generation.
    if (applied && !fallback.sources.length) {
      yield { event: 'token', data: { text: fallback.answer } };
      yield { event: 'done', data: { finish_reason: 'stop' } };
      return;
    }

    if (!this.geminiKey) {
      yield { event: 'token', data: { text: fallback.answer } };
      yield { event: 'done', data: { finish_reason: 'stop' } };
      return;
    }

    // The timer controller aborts the provider request; `timedOut` says which deadline fired.
    const timer = new AbortController();
    const joined = signal ? AbortSignal.any([signal, timer.signal]) : timer.signal;
    const startedAt = performance.now();
    let timedOut: 'first_token' | 'idle' | undefined;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    const arm = (phase: 'first_token' | 'idle', ms: number) => {
      clearTimeout(timeout);
      timeout = setTimeout(() => { timedOut = phase; timer.abort(); }, ms);
    };
    const disarm = () => clearTimeout(timeout);

    let emitted = false;
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    try {
      const rangeLine = fallback.question_range?.status === 'applied' ? `Time range: ${fallback.question_range.label}.\n` : '';
      const excerpts = `Answer only from excerpts:\n${fallback.sources.map((source, index) => `[${index + 1}] ${excerptPrefix(source)}${source.snippet}`).join('\n')}\n`;
      const conversation = working ? `Conversation so far (context only, not a source of facts):\n${working.summary?.trim() ? `Summary: ${working.summary}\n` : ''}${turnLines(working)}\n` : '';
      const asked = searchQuestion.trim() !== question.trim() ? `\nAsked as: ${question}` : '';
      const prompt = `${excerpts}${conversation}${rangeLine}Question: ${searchQuestion}${asked}`;
      const model = process.env.GEMINI_GENERATION_MODEL ?? 'gemini-3.5-flash-lite';
      arm('first_token', this.firstTokenTimeoutMs);
      const response = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/${model}:streamGenerateContent?alt=sse&key=${encodeURIComponent(this.geminiKey)}`,
        {
          method: 'POST',
          signal: joined,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            contents: [{ parts: [{ text: prompt }] }],
            generationConfig: { maxOutputTokens: 1000 },
          }),
        },
      );
      if (!response.ok || !response.body) throw new Error(`Generation provider failed (${response.status})`);

      reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      while (true) {
        // The idle timer runs only while waiting on the provider, never while the consumer writes.
        if (emitted) arm('idle', this.idleTimeoutMs);
        const { done, value } = await reader.read();
        if (emitted) disarm();
        if (done) break;

        // Normalize only after appending: the network may split a CRLF sequence
        // across two chunks (for example, `\r` then `\n`).
        buffer += decoder.decode(value, { stream: true });
        buffer = buffer.replace(/\r\n/g, '\n');
        const frames = buffer.split('\n\n');
        buffer = frames.pop() ?? '';
        for (const frame of frames) {
          const raw = frame.split('\n').find((line) => line.startsWith('data: '))?.slice(6);
          if (!raw) continue;
          const payload = JSON.parse(raw) as GeminiGenerationResponse;
          const text = (payload.candidates?.[0]?.content?.parts ?? [])
            .map((part) => typeof part.text === 'string' ? part.text : '')
            .join('');
          if (text) {
            if (!emitted) disarm();
            emitted = true;
            yield { event: 'token', data: { text } };
          }
        }
      }
      yield { event: 'done', data: { finish_reason: 'stop' } };
    } catch (error) {
      if (signal?.aborted) return;
      if (timedOut) {
        const timeoutMs = timedOut === 'first_token' ? this.firstTokenTimeoutMs : this.idleTimeoutMs;
        this.logger.warn({
          op: 'generate', phase: timedOut, attempt: 1, cause: 'timeout', outcome: 'timeout',
          elapsed_ms: Math.round(performance.now() - startedAt),
        }, 'Gemini generation timed out');
        if (timedOut === 'first_token') {
          yield { event: 'notice', data: {
            code: 'GENERATION_PROVIDER_ERROR',
            message: 'Generation timed out; showing retrieved excerpts instead.',
            reason: `No response from the generation provider within ${timeoutMs / 1000}s.`,
          } };
          yield { event: 'token', data: { text: fallback.answer } };
          yield { event: 'done', data: { finish_reason: 'fallback' } };
        } else {
          yield { event: 'error', data: {
            code: 'GENERATION_PROVIDER_ERROR',
            message: `The answer stopped because the generation provider stopped responding (no data for ${timeoutMs / 1000}s).`,
          } };
        }
      } else if (!emitted) {
        yield { event: 'notice', data: { code: 'GENERATION_PROVIDER_ERROR', message: 'Generation failed; showing retrieved excerpts instead.' } };
        yield { event: 'token', data: { text: fallback.answer } };
        yield { event: 'done', data: { finish_reason: 'fallback' } };
      } else {
        yield {
          event: 'error',
          data: { code: 'GENERATION_PROVIDER_ERROR', message: error instanceof Error ? error.message : 'Generation failed' },
        };
      }
    } finally {
      disarm();
      void reader?.cancel().catch(() => undefined);
    }
  }

  async documents(): Promise<DocumentSummary[]> {
    return this.repo.documents();
  }
}
