import { describe, expect, it } from 'vitest';
import { RagError, repositoryError, unsupportedMediaTypeError, validationError } from '@rag/domain';
import { IngestStageError, toIngestFailure } from './ingest-failure.js';
import { ProviderError } from './provider.js';

describe('toIngestFailure (AC-9 failure mapping)', () => {
  it('keeps the message of the wrapped cause on the IngestStageError', () => {
    expect(new IngestStageError('embed', new Error('boom')).message).toBe('boom');
    expect(new IngestStageError('store', 'plain text').message).toBe('plain text');
  });

  it('reports a validation error as validate, not retryable, with its own code and message', () => {
    const failure = toIngestFailure(new IngestStageError('validate', unsupportedMediaTypeError('Only markdown and text files are supported')), 'a.pdf');
    expect(failure).toEqual({ source_path: 'a.pdf', error: 'Only markdown and text files are supported', stage: 'validate', code: 'UNSUPPORTED_MEDIA_TYPE', retryable: false });
  });

  it('treats an error that was never wrapped as a validate failure', () => {
    const failure = toIngestFailure(validationError('content must be non-empty string'), 'e.md');
    expect(failure).toMatchObject({ stage: 'validate', code: 'VALIDATION_ERROR', retryable: false });
  });

  it('reports a store failure as REPOSITORY_ERROR and retryable, whatever the cause was', () => {
    const failure = toIngestFailure(new IngestStageError('store', new Error('connection reset')), 'a.md');
    expect(failure).toEqual({ source_path: 'a.md', error: 'connection reset', stage: 'store', code: 'REPOSITORY_ERROR', retryable: true });
    expect(toIngestFailure(new IngestStageError('store', repositoryError('disk full')), 'a.md')).toMatchObject({ code: 'REPOSITORY_ERROR', retryable: true });
  });

  it('carries the attempt count and retryable flag of a provider failure at the embed stage', () => {
    const cause = new ProviderError('rate_limited', 'embed', undefined, { attempts: 4, retryable: true });
    const failure = toIngestFailure(new IngestStageError('embed', cause), 'a.md');
    expect(failure).toEqual({ source_path: 'a.md', error: 'Embedding provider rate limited the request', stage: 'embed', code: 'EMBEDDING_PROVIDER_ERROR', retryable: true, attempts: 4, reason: 'rate_limited' });
  });

  it('leaves attempts out when the provider error has none (for example a missing key)', () => {
    const cause = new ProviderError('not_configured', 'embed');
    const failure = toIngestFailure(new IngestStageError('embed', cause), 'a.md');
    expect(failure).toMatchObject({ code: 'EMBEDDING_PROVIDER_ERROR', retryable: false, error: 'Embedding provider is not configured' });
    expect(failure).not.toHaveProperty('attempts');
  });

  it('never marks a non retryable provider failure as retryable', () => {
    const cause = new ProviderError('provider_failed', 'embed', undefined, { attempts: 1, retryable: false });
    expect(toIngestFailure(new IngestStageError('embed', cause), 'a.md')).toMatchObject({ retryable: false, attempts: 1 });
  });

  it('keeps the code of a RagError at the embed stage but never offers a retry', () => {
    const failure = toIngestFailure(new IngestStageError('embed', new RagError('EMBEDDING_PROVIDER_ERROR', 'bad vector size', 502)), 'a.md');
    expect(failure).toMatchObject({ stage: 'embed', code: 'EMBEDDING_PROVIDER_ERROR', retryable: false });
  });

  it('reports anything unexpected as INTERNAL_ERROR, not retryable, at the stage where it was thrown', () => {
    const failure = toIngestFailure(new IngestStageError('embed', new TypeError('x is undefined')), 'a.md');
    expect(failure).toEqual({ source_path: 'a.md', error: 'x is undefined', stage: 'embed', code: 'INTERNAL_ERROR', retryable: false });
  });

  it('turns a thrown string into a readable message', () => {
    expect(toIngestFailure(new IngestStageError('validate', 'odd'), 'a.md')).toMatchObject({ error: 'odd', code: 'INTERNAL_ERROR' });
  });
});
