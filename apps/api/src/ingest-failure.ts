import { RagError, type IngestFailure, type IngestStage, type RagErrorCode } from '@rag/domain';
import { ProviderError } from './provider.js';

/** Wraps whatever an ingest step threw, keeping its message, and remembers which step it was. */
export class IngestStageError extends Error {
  constructor(readonly stage: IngestStage, readonly causeError: unknown) {
    super(causeError instanceof Error ? causeError.message : String(causeError));
  }
}

/** Turns an ingest error into the failure every surface reports (stream, JSON route, MCP). */
export function toIngestFailure(error: unknown, sourcePath: string): IngestFailure {
  const stage: IngestStage = error instanceof IngestStageError ? error.stage : 'validate';
  const cause = error instanceof IngestStageError ? error.causeError : error;
  const error_ = cause instanceof Error ? cause.message : String(cause);
  const base = { source_path: sourcePath, error: error_, stage };

  // A store step refusal that is not a database fault (EDIT_CONFLICT, NOT_FOUND) keeps its own code; trying again cannot help.
  if (stage === 'store' && cause instanceof RagError && cause.code !== 'REPOSITORY_ERROR') return { ...base, code: cause.code, retryable: false };
  if (stage === 'store') return { ...base, code: 'REPOSITORY_ERROR', retryable: true };
  if (cause instanceof ProviderError && stage === 'embed') {
    return { ...base, code: cause.code, retryable: cause.retryable, ...(cause.attempts === undefined ? {} : { attempts: cause.attempts }) };
  }
  if (cause instanceof RagError && stage !== 'embed') return { ...base, code: cause.code, retryable: false };
  const code: RagErrorCode = cause instanceof RagError ? cause.code : 'INTERNAL_ERROR';
  return { ...base, code, retryable: false };
}
