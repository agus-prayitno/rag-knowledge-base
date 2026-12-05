import { RagError } from '@rag/domain';

export interface ProviderLogger {
  warn(details: Record<string, unknown>, message: string): void;
}

export interface DeferredLogger extends ProviderLogger {
  bind(log: ProviderLogger | undefined): void;
}

export const noopLogger: ProviderLogger = { warn() {} };

/** A logger that does nothing until the real (Fastify) logger exists. */
export function createDeferredLogger(): DeferredLogger {
  let target: ProviderLogger | undefined;
  return {
    warn(details, message) { target?.warn(details, message); },
    bind(log) { target = log; },
  };
}

export type ProviderErrorKind = 'timeout' | 'rate_limited' | 'failed';

function messageFor(kind: ProviderErrorKind, op: 'embed' | 'generate', timeoutMs?: number): string {
  const subject = op === 'embed' ? 'Embedding' : 'Generation';
  if (kind === 'timeout') return `${subject} provider timed out after ${(timeoutMs ?? 0) / 1000}s`;
  if (kind === 'rate_limited') return `${subject} provider rate limited the request`;
  return `${subject} provider request failed`;
}

export class ProviderError extends RagError {
  constructor(
    readonly kind: ProviderErrorKind,
    readonly op: 'embed' | 'generate',
    readonly timeoutMs?: number,
  ) {
    super(
      op === 'embed' ? 'EMBEDDING_PROVIDER_ERROR' : 'GENERATION_PROVIDER_ERROR',
      messageFor(kind, op, timeoutMs),
      502,
    );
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
