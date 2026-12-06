import {
  DEFAULT_TOP_K,
  FileIdentityResolver,
  chunkText,
  deriveTag,
  describeEmptyQuestionRange,
  describeEmptyRange,
  normalizeTag,
  parseDateKind,
  parseEventDate,
  parseQuestionRange,
  sha256Hex,
  unsupportedMediaTypeError,
  validationError,
  type BatchSummary,
  type ChatGenerationResult,
  type ChatSource,
  type DateRange,
  type DeleteFileResult,
  type DocumentSummary,
  type IngestCommandRequest,
  type IngestFileResult,
  type QuestionRange,
  type SetDateResult,
  type SetTagResult,
  type SseEvent,
} from '@rag/domain';
import { PrioritySemaphore, type Priority } from './concurrency.js';
import { ProviderError, noopLogger, sleep, type ProviderLogger } from './provider.js';
import type { DateUpdate, Point, Repository } from './repository.js';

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
}

export interface RagServiceOptions {
  firstTokenTimeoutMs?: number;
  idleTimeoutMs?: number;
  logger?: ProviderLogger;
  /** Today as `YYYY-MM-DD`, used to read time phrases when the caller sends no `today`. Defaults to the UTC date. */
  today?: () => string;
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
  logger?: ProviderLogger;
}

export interface Embedder {
  readonly dimensions: number;
  readonly configured: boolean;
  embed(texts: string[], options?: EmbedOptions): Promise<number[][]>;
}

interface GeminiEmbeddingResponse {
  embedding?: { values?: unknown };
}

interface GeminiGenerationResponse {
  candidates?: Array<{ content?: { parts?: Array<{ text?: unknown }> } }>;
}

type AttemptResult =
  | { ok: true; values: number[] }
  | { ok: false; cause: 'timeout' | 'status' | 'network'; status?: number; retryable: boolean; retryAfter?: string | null };

const MAX_RETRY_AFTER_MS = 5000;

export function retryDelayMs(retryAfter: string | null | undefined): number {
  if (retryAfter && /^\d+$/.test(retryAfter.trim())) {
    return Math.min(Number(retryAfter.trim()) * 1000, MAX_RETRY_AFTER_MS);
  }
  return 500 + Math.random() * 500;
}

export class GeminiEmbedder implements Embedder {
  readonly dimensions = 1536;
  private readonly key: string | undefined;
  private readonly timeoutMs: number;
  private readonly logger: ProviderLogger;
  private readonly slots: PrioritySemaphore;

  constructor(options: GeminiEmbedderOptions = {}) {
    this.key = 'key' in options ? options.key : process.env.GEMINI_API_KEY;
    this.timeoutMs = options.timeoutMs ?? 15000;
    this.logger = options.logger ?? noopLogger;
    this.slots = new PrioritySemaphore(options.concurrency ?? 4);
  }

  get configured(): boolean {
    return Boolean(this.key);
  }

  async embed(texts: string[], options: EmbedOptions = {}): Promise<number[][]> {
    const key = this.key;
    if (!key) throw new Error('GEMINI_API_KEY not configured');

    // One controller per call: the first final failure cancels the sibling texts.
    const sibling = new AbortController();
    const signal = options.signal ? AbortSignal.any([options.signal, sibling.signal]) : sibling.signal;
    const priority = options.priority ?? 'bulk';
    let failure: unknown;
    // Runs while the failing attempt still holds its slot, so no queued text can start first.
    const fail = (error: ProviderError) => {
      if (failure !== undefined) return;
      failure = error;
      sibling.abort(error);
    };

    const settled = await Promise.allSettled(texts.map((text) => this.embedText(key, text, priority, signal, fail)));

    const vectors: number[][] = [];
    for (const result of settled) {
      if (result.status === 'fulfilled') vectors.push(result.value);
    }
    if (vectors.length === texts.length) return vectors;
    if (failure !== undefined) throw failure;
    throw options.signal?.reason ?? new Error('Embedding cancelled');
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
          : new ProviderError(result.status === 429 ? 'rate_limited' : 'failed', 'embed');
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
  readonly configured = true;

  constructor(readonly dimensions = 8) {}

  async embed(texts: string[], _options?: EmbedOptions): Promise<number[][]> {
    return texts.map((text) => {
      const embedding = Array<number>(this.dimensions).fill(0);
      for (const character of text) embedding[character.charCodeAt(0) % this.dimensions] += 1;
      return embedding;
    });
  }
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
    this.logger = options.logger ?? noopLogger;
    this.today = options.today ?? (() => new Date().toISOString().slice(0, 10));
  }

  private readonly today: () => string;
  private readonly firstTokenTimeoutMs: number;
  private readonly idleTimeoutMs: number;
  private readonly logger: ProviderLogger;

  async ingest(request: IngestCommandRequest, signal?: AbortSignal): Promise<IngestFileResult> {
    if (!request.content?.trim()) throw validationError('content must be non-empty string');
    if (!/\.(md|markdown|txt|text)$/i.test(request.source_path)) {
      throw unsupportedMediaTypeError('Only markdown and text files are supported');
    }

    // Validate the date before any embedding call or database work.
    const dateUpdate = dateUpdateFrom(request);
    const identity = await new FileIdentityResolver().resolve(request.source_path, request.source_name);
    const tag = request.tag === undefined
      ? deriveTag(identity.source_path)
      : request.tag === null ? null : normalizeTag(request.tag);
    const chunks = chunkText(request.content).chunks;
    const embeddings = await this.embedder.embed(chunks.map((chunk) => chunk.text), { signal });
    // A cancelled document must never reach the database transaction.
    signal?.throwIfAborted();
    const points: Point[] = await Promise.all(chunks.map(async (chunk, index) => ({
      point_id: await sha256Hex(`${identity.file_id}:${chunk.index}:${chunk.text}`),
      file_id: identity.file_id,
      chunk_index: chunk.index,
      content_hash: await sha256Hex(chunk.text),
      text: chunk.text,
      embedding: embeddings[index],
      source_path: identity.source_path,
      source_name: identity.source_name,
      tag,
      content_size: Buffer.byteLength(request.content),
    })));

    const dates = (await this.repo.replace(points, dateUpdate)) ?? { event_date: null, date_kind: null };
    return { ...identity, chunk_count: chunks.length, updated_at: new Date().toISOString(), tag, event_date: dates.event_date, date_kind: dates.date_kind };
  }

  async batch(files: IngestCommandRequest[], signal?: AbortSignal): Promise<BatchSummary<IngestFileResult>> {
    const succeeded: IngestFileResult[] = [];
    const failed: Array<{ source_path: string; error: string }> = [];
    for (const file of files) {
      if (signal?.aborted) break;
      try {
        succeeded.push(await this.ingest(file, signal));
      } catch (error) {
        if (signal?.aborted) break;
        failed.push({ source_path: file.source_path, error: error instanceof Error ? error.message : String(error) });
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

  async *chatEvents(question: string, topK = DEFAULT_TOP_K, signal?: AbortSignal, range?: DateRange, ask?: ChatAsk): AsyncGenerator<SseEvent> {
    let fallback: ChatGenerationResult;
    let applied: DateRange | undefined;
    try {
      ({ result: fallback, applied } = await this.retrieve(question, topK, signal, range, ask));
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
      const prompt = `Answer only from excerpts:\n${fallback.sources.map((source, index) => `[${index + 1}] ${excerptPrefix(source)}${source.snippet}`).join('\n')}\n${rangeLine}Question: ${question}`;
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
