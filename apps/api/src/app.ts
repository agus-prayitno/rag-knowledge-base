import Fastify from 'fastify';
import staticPlugin from '@fastify/static';
import pressure from '@fastify/under-pressure';
import {
  DEFAULT_SESSION_IDLE_MINUTES, INGEST_BODY_LIMIT_BYTES, INGEST_MAX_CHUNKS_PER_FILE, INGEST_MAX_FILE_BYTES, batchViolation, describeLimitViolation, limitExceededError, DEFAULT_SESSION_MAX_BYTES, DEFAULT_SESSION_MAX_TURNS, MAX_SUMMARY_CHARS, MAX_TURN_ANSWER_CHARS, MAX_TURN_QUESTION_CHARS, MAX_TURN_SOURCE_PATHS,
  parseDateRange, parseEventDate, rateLimitedError, RateLimitError, sessionBytes, toErrorEnvelope, tooManyStreamsError, validationError, type ChatSession, type IngestSseEvent, type PublicConfig,
} from '@rag/domain';
import { SlotPool } from './concurrency.js';
import { IngestStageError, toIngestFailure } from './ingest-failure.js';
import { DEFAULT_REQUEST_LIMITS, FixedWindowCounter, type RequestLimits } from './rate-limit.js';
import type { ChatAsk, RagService } from './service.js';

const sourcePathSchema = { type: 'string', minLength: 1, maxLength: 4096 } as const;
const tagSchema = { anyOf: [{ type: 'string', maxLength: 64 }, { type: 'null' }] } as const;
// Not `anyOf` with string first: Fastify type coercion would turn `null` into `""`. Values are validated in the service.
const nullableTextSchema = (maxLength: number) => ({ type: ['string', 'null'], maxLength }) as const;
const ingestFileSchema = {
  type: 'object', additionalProperties: false, required: ['source_path', 'content'],
  properties: { source_path: sourcePathSchema, source_name: { type: 'string', minLength: 1, maxLength: 255 }, content: { type: 'string' }, tag: { ...tagSchema, description: 'Omit to keep the stored tag; null clears it' }, event_date: nullableTextSchema(32), date_kind: nullableTextSchema(32), expected_text_hash: { type: 'string', pattern: '^[0-9a-f]{64}$', description: 'Save only if the stored text still has this text_hash (from get_document); otherwise fails with EDIT_CONFLICT' } },
} as const;

const ingestBodySchema = { type: 'object', additionalProperties: false, required: ['files'], properties: { files: { type: 'array', minItems: 1, items: ingestFileSchema } } } as const;

const INGEST_ROUTES: readonly string[] = ['/api/rag/ingest', '/api/rag/ingest/stream'];

const toolDefinitions = {
  search_knowledge_base: { description: 'Search the knowledge base and return retrieved excerpts.', inputSchema: { type: 'object', additionalProperties: false, required: ['question'], properties: { question: { type: 'string', minLength: 1, maxLength: 20_000 }, top_k: { type: 'integer', minimum: 1, maximum: 20 }, date_from: nullableTextSchema(10), date_to: nullableTextSchema(10), today: nullableTextSchema(10), infer_range: { type: 'boolean' } } } },
  ingest_document: { description: `Ingest a Markdown or plain-text document (up to ${INGEST_MAX_FILE_BYTES / 1_048_576} MiB of UTF-8 content and ${INGEST_MAX_CHUNKS_PER_FILE.toLocaleString('en-US')} chunks). Omit tag to keep the stored tag; send null to clear it. Pass expected_text_hash (the text_hash from get_document) to save an edit only if nobody changed the text meanwhile; otherwise it fails with EDIT_CONFLICT and nothing is stored.`, inputSchema: ingestFileSchema },
  set_document_tag: { description: 'Set or remove a document tag.', inputSchema: { type: 'object', additionalProperties: false, required: ['source_path', 'tag'], properties: { source_path: sourcePathSchema, tag: tagSchema } } },
  set_document_date: { description: 'Set or clear the closure or occurrence date of a document.', inputSchema: { type: 'object', additionalProperties: false, required: ['source_path', 'event_date'], properties: { source_path: sourcePathSchema, event_date: nullableTextSchema(32), date_kind: nullableTextSchema(32) } } },
  delete_document: { description: 'Delete a document and all its chunks.', inputSchema: { type: 'object', additionalProperties: false, required: ['source_path'], properties: { source_path: sourcePathSchema } } },
  get_document: { description: 'Read the full stored text and metadata of one document by source_path. Line endings are LF. Carries text_hash, the fingerprint to pass as expected_text_hash when saving an edit. Fails with TEXT_NOT_STORED when the document was ingested before text was stored.', inputSchema: { type: 'object', additionalProperties: false, required: ['source_path'], properties: { source_path: sourcePathSchema } } },
} as const;
const tools = Object.entries(toolDefinitions).map(([name, definition]) => ({ name, ...definition }));
type ToolName = keyof typeof toolDefinitions;

/** Thrown by the MCP `get_document` handler only: REST answers the same case with 200 and `has_text: false`. */
class TextNotStoredError extends Error {
  readonly code = 'TEXT_NOT_STORED';
  constructor(path: string) { super(`The text of ${path} is not stored. Re ingest the file to read it.`); }
}

function isRecord(value: unknown): value is Record<string, unknown> { return Boolean(value) && typeof value === 'object' && !Array.isArray(value); }
function requireString(value: unknown, name: string): string { if (typeof value !== 'string' || !value.trim()) throw validationError(`${name} must be a non-empty string`); return value; }
function rejectUnexpectedArguments(args: Record<string, unknown>, allowed: readonly string[]): void { for (const key of Object.keys(args)) if (!allowed.includes(key)) throw validationError(`Unexpected argument: ${key}`); }
/** Checks the optional `today` and `infer_range` of a chat or search request. `infer_range` must be a real boolean. */
function chatAsk(today: unknown, inferRange: unknown): ChatAsk {
  if (inferRange !== undefined && typeof inferRange !== 'boolean') throw validationError('infer_range must be a boolean');
  return { ...(today === undefined || today === null ? {} : { today: parseEventDate(today, 'today') }), ...(inferRange === undefined ? {} : { inferRange }) };
}
function parseMcpArguments(name: ToolName, args: unknown): Record<string, unknown> {
  if (!isRecord(args)) throw validationError('Tool arguments must be an object');
  switch (name) {
    case 'search_knowledge_base':
      rejectUnexpectedArguments(args, ['question', 'top_k', 'date_from', 'date_to', 'today', 'infer_range']); requireString(args.question, 'question');
      if (args.top_k !== undefined && (!Number.isInteger(args.top_k) || (args.top_k as number) < 1 || (args.top_k as number) > 20)) throw validationError('top_k must be an integer between 1 and 20');
      parseDateRange(args.date_from, args.date_to); chatAsk(args.today, args.infer_range);
      return args;
    case 'ingest_document':
      rejectUnexpectedArguments(args, ['source_path', 'source_name', 'content', 'tag', 'event_date', 'date_kind', 'expected_text_hash']); requireString(args.source_path, 'source_path'); requireString(args.content, 'content');
      if (args.source_name !== undefined) requireString(args.source_name, 'source_name');
      if (args.tag !== undefined && args.tag !== null && typeof args.tag !== 'string') throw validationError('tag must be a string or null');
      if (args.event_date !== undefined && args.event_date !== null && typeof args.event_date !== 'string') throw validationError('event_date must be a string or null');
      if (args.date_kind !== undefined && args.date_kind !== null && typeof args.date_kind !== 'string') throw validationError('date_kind must be a string or null');
      return args;
    case 'set_document_date':
      rejectUnexpectedArguments(args, ['source_path', 'event_date', 'date_kind']); requireString(args.source_path, 'source_path');
      if (!Object.hasOwn(args, 'event_date') || (args.event_date !== null && typeof args.event_date !== 'string')) throw validationError('event_date must be a string or null');
      if (args.date_kind !== undefined && args.date_kind !== null && typeof args.date_kind !== 'string') throw validationError('date_kind must be a string or null');
      return args;
    case 'set_document_tag':
      rejectUnexpectedArguments(args, ['source_path', 'tag']); requireString(args.source_path, 'source_path');
      if (!Object.hasOwn(args, 'tag') || (args.tag !== null && typeof args.tag !== 'string')) throw validationError('tag must be a string or null');
      return args;
    case 'delete_document':
    case 'get_document':
      rejectUnexpectedArguments(args, ['source_path']); requireString(args.source_path, 'source_path'); return args;
  }
}

interface SseSocket { write(text: string): boolean; once(event: 'drain', listener: () => void): unknown; off(event: 'drain', listener: () => void): unknown; destroyed: boolean; writableEnded: boolean }

/**
 * A writer that never hangs on a closed socket: it writes nothing once the request aborted or the socket is gone,
 * and a wait for `drain` also ends when the request aborts.
 */
function abortSafeWriter(raw: SseSocket, signal: AbortSignal): (text: string) => Promise<void> {
  return async (text) => {
    if (signal.aborted || raw.destroyed || raw.writableEnded) return;
    if (raw.write(text)) return;
    await new Promise<void>((resolve) => {
      const finish = () => { raw.off('drain', finish); signal.removeEventListener('abort', finish); resolve(); };
      raw.once('drain', finish);
      signal.addEventListener('abort', finish, { once: true });
    });
  };
}

/** Aborts when the client goes away before the response finished. Call `dispose` when the handler settles. */
function watchDisconnect(raw: { writableEnded: boolean; on(event: 'close', listener: () => void): unknown; off(event: 'close', listener: () => void): unknown }) {
  const controller = new AbortController();
  const onClose = () => { if (!raw.writableEnded) controller.abort(); };
  raw.on('close', onClose);
  return { signal: controller.signal, dispose: () => { raw.off('close', onClose); } };
}

export function jiraBaseUrlFromEnv(env: NodeJS.ProcessEnv): string | null {
  const value = env.JIRA_BASE_URL?.trim();
  if (!value) return null;
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) return null;
    return url.toString().replace(/\/+$/, '');
  } catch {
    return null;
  }
}

/** The hard caps on the session a chat request may carry. The browser reads the same values from `/api/rag/config`. */
export interface ChatSessionLimits { maxBytes: number; maxTurns: number; idleMinutes: number }

const sessionSchema = (limits: ChatSessionLimits) => ({
  type: 'object', additionalProperties: false, required: ['turns'],
  properties: {
    summary: nullableTextSchema(MAX_SUMMARY_CHARS),
    turns: { type: 'array', maxItems: limits.maxTurns, items: {
      type: 'object', additionalProperties: false, required: ['question', 'answer', 'source_paths'],
      properties: { question: { type: 'string', minLength: 1, maxLength: MAX_TURN_QUESTION_CHARS }, answer: { type: 'string', maxLength: MAX_TURN_ANSWER_CHARS }, source_paths: { type: 'array', maxItems: MAX_TURN_SOURCE_PATHS, items: sourcePathSchema } },
    } },
  },
}) as const;

export function buildApp(service: RagService, staticRoot?: string, env: NodeJS.ProcessEnv = process.env, sessionLimits: ChatSessionLimits = { maxBytes: DEFAULT_SESSION_MAX_BYTES, maxTurns: DEFAULT_SESSION_MAX_TURNS, idleMinutes: DEFAULT_SESSION_IDLE_MINUTES }, requestLimits: RequestLimits = DEFAULT_REQUEST_LIMITS) {
  // Trust exactly one hop (the Ingress): `request.ip` is the address that proxy appended to `X-Forwarded-For`, so a value a caller adds in front is ignored.
  // A direct call has no header and uses the socket address. Side effect: `request.host` and `request.protocol` also honor `X-Forwarded-Host` and `X-Forwarded-Proto` from that proxy (nothing reads them today). (A hop count of 1 did not behave this way in the Fastify version in use, so a function is used.)
  const app = Fastify({ logger: true, bodyLimit: 5_100_000, trustProxy: (_address, hop) => hop < 1 });
  const windowMs = requestLimits.windowSeconds * 1000;
  const chatCounter = new FixedWindowCounter(requestLimits.chatPerWindow, windowMs);
  const ingestCounter = new FixedWindowCounter(requestLimits.ingestPerWindow, windowMs);
  const mcpCounter = new FixedWindowCounter(requestLimits.mcpPerWindow, windowMs);
  const chatPool = new SlotPool(requestLimits.chatSlots);
  const ingestPool = new SlotPool(requestLimits.ingestSlots);
  app.addHook('onClose', async () => { chatCounter.close(); ingestCounter.close(); mcpCounter.close(); });
  type LimitLog = { routeOptions: { url?: string }; log: { warn: (o: object, m: string) => void } };
  // Logs carry the route and the limit, never the client address or any content.
  const logRefusal = (request: LimitLog, op: 'rate_limited' | 'streams_busy', limit: string, max: number) => request.log.warn({ op, route: request.routeOptions.url, limit, max }, op === 'rate_limited' ? 'Request over rate limit' : 'Too many open streams');
  /** Counts the call on arrival (before the body is read) and refuses it when the key is over its budget. */
  const spendBudget = (request: LimitLog & { ip: string }, counter: FixedWindowCounter, limit: string) => {
    const decision = counter.hit(request.ip);
    if (decision.allowed) return;
    logRefusal(request, 'rate_limited', limit, counter.max);
    throw rateLimitedError(decision.retryAfterSeconds);
  };
  const limitRate = (counter: FixedWindowCounter, limit: string) => async (request: LimitLog & { ip: string }) => { spendBudget(request, counter, limit); };
  /** Takes a slot or refuses at once. The caller must call the returned release exactly as the first thing in its `finally`. */
  const takeSlot = (request: LimitLog, pool: SlotPool, limit: string, busySeconds: number) => {
    const release = pool.tryAcquire();
    if (release) return release;
    logRefusal(request, 'streams_busy', limit, pool.size);
    throw tooManyStreamsError(busySeconds);
  };
  if (staticRoot) { app.register(staticPlugin, { root: staticRoot, wildcard: false }); app.get<{ Params: { '*': string } }>('/assets/*', async (request, reply) => reply.sendFile(`assets/${request.params['*']}`)); }
  app.register(pressure, { healthCheck: async () => { await service.documents(); return true; }, healthCheckInterval: 5_000, exposeStatusRoute: '/ready' });
  // Runs after schema validation and before the stream route hijacks the reply, so a too big request is a plain 413.
  const ingestRequestLimits = async (request: { body?: unknown; log: { warn: (o: object, m: string) => void } }) => {
    const files = (request.body as { files: { content: string }[] }).files;
    const violation = batchViolation(files.map((file) => file.content));
    if (!violation) return;
    request.log.warn({ op: 'ingest_limit', limit: violation.limit, actual: violation.actual, max: violation.max }, 'Ingest request over limit');
    throw limitExceededError(describeLimitViolation(violation));
  };
  const ingestRoute = { schema: { body: ingestBodySchema }, bodyLimit: INGEST_BODY_LIMIT_BYTES, onRequest: limitRate(ingestCounter, 'ingest'), preHandler: ingestRequestLimits };
  app.setErrorHandler((error, request, reply) => {
    if ((error as { code?: string }).code === 'FST_ERR_CTP_BODY_TOO_LARGE' && INGEST_ROUTES.includes(request.routeOptions.url ?? '')) {
      reply.code(413).send({ error: { code: 'LIMIT_EXCEEDED', message: `Request body is larger than ${request.routeOptions.bodyLimit / 1_048_576} MiB.` } }); return;
    }
    const envelope = toErrorEnvelope(error);
    if (error instanceof RateLimitError) reply.header('Retry-After', String(error.retryAfterSeconds));
    reply.code(envelope.status).send({ error: envelope.error });
  });
  // Liveness intentionally does not depend on PostgreSQL or Gemini.
  app.get('/health', { config: { pressureHandler: () => null } }, async () => ({ status: 'ok' }));
  app.get('/api/rag/health', async () => ({ status: 'ok', embeddingConfigured: Boolean(process.env.GEMINI_API_KEY) }));
  app.get('/api/rag/config', async (): Promise<PublicConfig> => ({ jiraBaseUrl: jiraBaseUrlFromEnv(env), chatSession: { maxBytes: sessionLimits.maxBytes, maxTurns: sessionLimits.maxTurns, idleMinutes: sessionLimits.idleMinutes } }));
  app.get('/api/rag/documents', async () => ({ documents: await service.documents() }));
  // Never limited and never given a slot, like the listing. The text is not cached, so a Back navigation cannot show a version from before a re ingest.
  app.get<{ Querystring: { source_path: string } }>('/api/rag/document', { // Ajv would silently drop an unknown parameter, so refuse it before validation.
    preValidation: async (request) => { for (const key of Object.keys(request.query as object)) if (key !== 'source_path') throw validationError(`Unexpected parameter: ${key}`); },
    schema: { querystring: { type: 'object', additionalProperties: false, required: ['source_path'], properties: { source_path: sourcePathSchema } } } }, async (request, reply) => { reply.header('Cache-Control', 'no-store'); return service.document(request.query.source_path); });
  app.post<{ Body: { files: unknown[] } }>('/api/rag/ingest', ingestRoute, async (request, reply) => { const release = takeSlot(request, ingestPool, 'ingest_slots', requestLimits.ingestBusyRetrySeconds); let watch: ReturnType<typeof watchDisconnect> | undefined; try { watch = watchDisconnect(reply.raw); const result = await service.batch(request.body.files as Parameters<RagService['batch']>[0], watch.signal); reply.code(result.has_failures ? 207 : 200); return result; } finally { release(); watch?.dispose(); } });
  app.post<{ Body: { files: unknown[] } }>('/api/rag/ingest/stream', ingestRoute, async (request, reply) => {
    // The body is already validated, so a bad request got its normal 400 before this point. A full pool is a normal 429, still before the hijack.
    const release = takeSlot(request, ingestPool, 'ingest_slots', requestLimits.ingestBusyRetrySeconds);
    let heartbeat: NodeJS.Timeout | undefined; let watch: ReturnType<typeof watchDisconnect> | undefined;
    // Events are written in order; the engine does not wait for the socket.
    let pending: Promise<void> = Promise.resolve();
    try {
      reply.hijack(); reply.raw.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
      const active = watch = watchDisconnect(reply.raw);
      const write = abortSafeWriter(reply.raw, active.signal);
      const send = (event: IngestSseEvent) => write(`event: ${event.event}\ndata: ${JSON.stringify(event.data)}\n\n`);
      heartbeat = setInterval(() => { void write(': heartbeat\n\n'); }, 15_000);
      try {
        const summary = await service.batch(request.body.files as Parameters<RagService['batch']>[0], active.signal, (event) => { pending = pending.then(() => send(event)); });
        await pending;
        await send({ event: 'done', data: summary });
      } catch (error) {
        if (!active.signal.aborted && !reply.raw.destroyed) { request.log.error({ err: error }, 'Ingest stream failed'); await pending.catch(() => undefined); await send({ event: 'error', data: { code: 'INTERNAL_ERROR', message: 'The upload could not be completed. Please try again.' } }); }
      }
    } finally { release(); clearInterval(heartbeat); watch?.dispose(); reply.raw.end(); }
  });
  app.post<{ Body: { source_path: string } }>('/api/rag/delete', { schema: { body: { type: 'object', additionalProperties: false, required: ['source_path'], properties: { source_path: sourcePathSchema } } } }, async (request) => service.delete(request.body.source_path));
  app.post<{ Body: { source_path: string; tag: string | null } }>('/api/rag/tag', { schema: { body: { type: 'object', additionalProperties: false, required: ['source_path', 'tag'], properties: { source_path: sourcePathSchema, tag: tagSchema } } } }, async (request) => service.tag(request.body.source_path, request.body.tag));
  app.post<{ Body: { source_path: string; event_date: string | null; date_kind?: string | null } }>('/api/rag/date', { schema: { body: { type: 'object', additionalProperties: false, required: ['source_path', 'event_date'], properties: { source_path: sourcePathSchema, event_date: nullableTextSchema(32), date_kind: nullableTextSchema(32) } } } }, async (request) => service.setDate(request.body.source_path, request.body.event_date, request.body.date_kind));
  app.post<{ Body: { question: string; top_k?: number; date_from?: string | null; date_to?: string | null; today?: string | null; infer_range?: unknown; session?: { summary?: string | null; turns: ChatSession['turns'] } } }>('/api/rag/chat', { onRequest: limitRate(chatCounter, 'chat'), schema: { body: { type: 'object', additionalProperties: false, required: ['question'], properties: { question: { type: 'string', minLength: 1, maxLength: 20_000 }, top_k: { type: 'integer', minimum: 1, maximum: 20 }, date_from: nullableTextSchema(10), date_to: nullableTextSchema(10), today: nullableTextSchema(10), infer_range: {}, session: sessionSchema(sessionLimits) } } } }, async (request, reply) => {
    // A bad range is a normal 400, so parse it before the stream is opened.
    const range = parseDateRange(request.body.date_from, request.body.date_to);
    const ask = chatAsk(request.body.today, request.body.infer_range);
    const session: ChatSession | undefined = request.body.session ? { summary: request.body.session.summary ?? null, turns: request.body.session.turns } : undefined;
    // Checked before the stream opens, so it is a normal 400.
    if (session && sessionBytes(session) > sessionLimits.maxBytes) throw validationError(`session must be at most ${sessionLimits.maxBytes} bytes`);
    // Only now, after every check that can fail with a normal 400, take a slot. A full pool is a normal 429.
    const release = takeSlot(request, chatPool, 'chat_slots', requestLimits.chatBusyRetrySeconds);
    let heartbeat: NodeJS.Timeout | undefined; let watch: ReturnType<typeof watchDisconnect> | undefined;
    try {
      reply.hijack(); reply.raw.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
      const active = watch = watchDisconnect(reply.raw);
      const write = abortSafeWriter(reply.raw, active.signal);
      heartbeat = setInterval(() => { void write(': heartbeat\n\n'); }, 15_000);
      try {
        for await (const event of service.chatEvents(request.body.question, request.body.top_k, active.signal, range, ask, session)) { await write(`event: ${event.event}\ndata: ${JSON.stringify(event.data)}\n\n`); if (event.event === 'error' || active.signal.aborted) break; }
      } catch (error) {
        if (!active.signal.aborted && !reply.raw.destroyed) { request.log.error({ err: error }, 'Chat stream failed'); await write('event: error\ndata: {"code":"INTERNAL_ERROR","message":"The chat request could not be completed. Please try again."}\n\n'); }
      }
    } finally { release(); clearInterval(heartbeat); watch?.dispose(); reply.raw.end(); }
  });
  app.post<{ Body: { jsonrpc: string; id?: string | number | null; method: string; params?: Record<string, unknown> } }>('/mcp', { schema: { body: { type: 'object', additionalProperties: false, required: ['jsonrpc', 'method'], properties: { jsonrpc: { const: '2.0' }, id: {}, method: { type: 'string', minLength: 1 }, params: { type: 'object' } } } } }, async (request, reply) => {
    const body = request.body;
    if (Object.hasOwn(body, 'id') && body.id !== null && typeof body.id !== 'string' && typeof body.id !== 'number') {
      reply.code(400);
      return { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid request ID' } };
    }
    if (body.method === 'notifications/initialized') {
      reply.code(202).send();
      return;
    }
    if (body.method === 'tools/list') return { jsonrpc: '2.0', id: body.id, result: { tools } };
    if (body.method === 'ping') return { jsonrpc: '2.0', id: body.id, result: {} };
    if (body.method === 'initialize') return { jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'rag-knowledge-base', version: '1.0.0' } } };
    if (body.method === 'tools/call') {
      let watch: ReturnType<typeof watchDisconnect> | undefined; let release: (() => void) | undefined;
      try {
        // Counted on arrival, so an unknown tool or bad arguments use budget too.
        spendBudget(request, mcpCounter, 'mcp');
        const name = body.params?.name; if (typeof name !== 'string' || !Object.hasOwn(toolDefinitions, name)) throw validationError(`Unknown tool: ${typeof name === 'string' ? name : ''}`);
        const args = parseMcpArguments(name as ToolName, body.params?.arguments); let result: unknown;
        if (name === 'search_knowledge_base') release = takeSlot(request, chatPool, 'chat_slots', requestLimits.chatBusyRetrySeconds);
        if (name === 'ingest_document') release = takeSlot(request, ingestPool, 'ingest_slots', requestLimits.ingestBusyRetrySeconds);
        if (name === 'search_knowledge_base' || name === 'ingest_document') watch = watchDisconnect(reply.raw);
        switch (name as ToolName) { case 'search_knowledge_base': result = await service.chat(args.question as string, args.top_k as number | undefined, watch?.signal, parseDateRange(args.date_from, args.date_to), chatAsk(args.today, args.infer_range)); break; case 'ingest_document': result = await service.ingest(args as unknown as Parameters<RagService['ingest']>[0], watch?.signal); break; case 'set_document_date': result = await service.setDate(args.source_path as string, args.event_date as string | null, args.date_kind); break; case 'set_document_tag': result = await service.tag(args.source_path as string, args.tag as string | null); break; case 'delete_document': result = await service.delete(args.source_path as string); break; case 'get_document': { const { chunks: _chunks, ...document } = await service.document(args.source_path as string); if (!document.has_text) throw new TextNotStoredError(document.source_path); result = document; break; } }
        return { jsonrpc: '2.0', id: body.id, result: { content: [{ type: 'text', text: JSON.stringify(result) }], isError: false } };
      } catch (error) {
        const content: Array<{ type: 'text'; text: string }> = [{ type: 'text', text: error instanceof Error ? error.message : String(error) }];
        if (error instanceof TextNotStoredError) content.push({ type: 'text', text: JSON.stringify({ code: error.code }) });
        if (error instanceof RateLimitError) content.push({ type: 'text', text: JSON.stringify({ code: error.code, retry_after_seconds: error.retryAfterSeconds }) });
        if (error instanceof IngestStageError) { const { code, stage, retryable, attempts, reason } = toIngestFailure(error, ''); content.push({ type: 'text', text: JSON.stringify({ code, stage, retryable, ...(attempts === undefined ? {} : { attempts }), ...(reason === undefined ? {} : { reason }) }) }); }
        return { jsonrpc: '2.0', id: body.id, result: { content, isError: true } };
      } finally { release?.(); watch?.dispose(); }
    }
    reply.code(404); return { jsonrpc: '2.0', id: body.id, error: { code: -32601, message: 'Method not found' } };
  });
  if (staticRoot) app.setNotFoundHandler((request, reply) => request.method === 'GET' && !request.url.startsWith('/api/') && request.url !== '/mcp' ? reply.sendFile('index.html') : reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'Not found' } }));
  return app;
}
