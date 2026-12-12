import { RagError, type IngestFailureReason } from '@rag/domain';

export interface ProviderLogger {
  warn(details: Record<string, unknown>, message: string): void;
  info(details: Record<string, unknown>, message: string): void;
}

export interface DeferredLogger extends ProviderLogger {
  bind(log: ProviderLogger | undefined): void;
}

export const noopLogger: ProviderLogger = { warn() {}, info() {} };

/** A logger that does nothing until the real (Fastify) logger exists. */
export function createDeferredLogger(): DeferredLogger {
  let target: ProviderLogger | undefined;
  return {
    warn(details, message) { target?.warn(details, message); },
    info(details, message) { target?.info(details, message); },
    bind(log) { target = log; },
  };
}

export type ProviderErrorKind = Exclude<IngestFailureReason, 'text_not_stored'>;

function messageFor(kind: ProviderErrorKind, op: 'embed' | 'generate', timeoutMs?: number): string {
  const subject = op === 'embed' ? 'Embedding' : 'Generation';
  if (kind === 'not_configured') return `${subject} provider is not configured`;
  if (kind === 'timeout') return `${subject} provider timed out after ${(timeoutMs ?? 0) / 1000}s`;
  if (kind === 'daily_quota') return `${subject} provider daily quota is used up, try again later`;
  if (kind === 'rate_limited') return `${subject} provider rate limited the request`;
  return `${subject} provider request failed`;
}

export interface ProviderErrorDetail {
  /** How many attempts the failing request made. */
  attempts?: number;
  /** Whether trying the whole file again may help. */
  retryable?: boolean;
}

export class ProviderError extends RagError {
  readonly attempts?: number;
  readonly retryable: boolean;

  constructor(
    readonly kind: ProviderErrorKind,
    readonly op: 'embed' | 'generate',
    readonly timeoutMs?: number,
    detail: ProviderErrorDetail = {},
  ) {
    super(
      op === 'embed' ? 'EMBEDDING_PROVIDER_ERROR' : 'GENERATION_PROVIDER_ERROR',
      messageFor(kind, op, timeoutMs),
      502,
      kind,
    );
    this.attempts = detail.attempts;
    this.retryable = detail.retryable ?? false;
  }
}

/** Resolves after `ms`; rejects with the abort reason as soon as `signal` aborts. */
export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(signal.reason);
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => { clearTimeout(timer); reject(signal?.reason); };
    const timer = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(); }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}
