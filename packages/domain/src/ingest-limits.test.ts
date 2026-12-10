import { describe, expect, it } from 'vitest';
import {
  INGEST_MAX_BATCH_BYTES, INGEST_MAX_CHUNKS_PER_FILE, INGEST_MAX_FILE_BYTES, INGEST_MAX_FILES_PER_BATCH,
  batchViolation, describeLimitViolation, fileBytesViolation, fileChunksViolation, planIngestGroups, utf8ByteLength,
} from './ingest-limits.js';

describe('utf8ByteLength', () => {
  it('matches Buffer.byteLength for 1, 2, 3 and 4 byte characters', () => {
    for (const sample of ['', 'abc', 'é', '€ uro', '😀 smile', 'mixed é€😀\n']) expect(utf8ByteLength(sample)).toBe(Buffer.byteLength(sample));
  });
  it('counts a lone surrogate as 3 bytes, like its U+FFFD encoding', () => {
    expect(utf8ByteLength('\ud800')).toBe(3);
    expect(utf8ByteLength('\ud800')).toBe(Buffer.byteLength('\ud800'));
  });
});

describe('limit checks', () => {
  it('passes exactly at each limit and fails one over', () => {
    expect(fileBytesViolation('a'.repeat(INGEST_MAX_FILE_BYTES))).toBeNull();
    expect(fileBytesViolation('a'.repeat(INGEST_MAX_FILE_BYTES + 1))).toEqual({ limit: 'file_bytes', actual: INGEST_MAX_FILE_BYTES + 1, max: INGEST_MAX_FILE_BYTES });
    expect(fileChunksViolation(INGEST_MAX_CHUNKS_PER_FILE)).toBeNull();
    expect(fileChunksViolation(INGEST_MAX_CHUNKS_PER_FILE + 1)?.limit).toBe('file_chunks');
    expect(batchViolation(Array(INGEST_MAX_FILES_PER_BATCH).fill('a'))).toBeNull();
    expect(batchViolation(Array(INGEST_MAX_FILES_PER_BATCH + 1).fill('a'))?.limit).toBe('batch_files');
    expect(batchViolation(['a'.repeat(INGEST_MAX_BATCH_BYTES)])).toBeNull();
    expect(batchViolation(['a'.repeat(INGEST_MAX_BATCH_BYTES + 1)])?.limit).toBe('batch_bytes');
  });
  it('reports the file count before the total bytes', () => {
    const files = Array(51).fill('a'.repeat(INGEST_MAX_BATCH_BYTES / 10));
    expect(batchViolation(files)?.limit).toBe('batch_files');
  });
});

describe('describeLimitViolation', () => {
  it('writes the four messages, rounding MiB up', () => {
    expect(describeLimitViolation({ limit: 'file_bytes', actual: 1_468_006, max: INGEST_MAX_FILE_BYTES })).toBe('File is 1.4 MiB; the limit is 1 MiB per file.');
    expect(describeLimitViolation({ limit: 'file_bytes', actual: 1_048_577, max: INGEST_MAX_FILE_BYTES })).toBe('File is 1.1 MiB; the limit is 1 MiB per file.');
    expect(describeLimitViolation({ limit: 'file_bytes', actual: 2_097_152, max: INGEST_MAX_FILE_BYTES })).toBe('File is 2 MiB; the limit is 1 MiB per file.');
    expect(describeLimitViolation({ limit: 'file_chunks', actual: 2400, max: 2000 })).toBe('File makes 2,400 chunks; the limit is 2,000 per file.');
    expect(describeLimitViolation({ limit: 'batch_files', actual: 63, max: 50 })).toBe('Request has 63 files; the limit is 50 per request.');
    expect(describeLimitViolation({ limit: 'batch_bytes', actual: 5_400_000, max: INGEST_MAX_BATCH_BYTES })).toBe('Request content is 5.2 MiB; the limit is 4 MiB per request.');
  });
});

describe('planIngestGroups', () => {
  it('splits on file count, keeping order', () => {
    const groups = planIngestGroups(Array(120).fill(10));
    expect(groups.map((g) => g.length)).toEqual([50, 50, 20]);
    expect(groups.flat()).toEqual(Array.from({ length: 120 }, (_, i) => i));
  });
  it('splits on bytes', () => {
    expect(planIngestGroups([3_000_000, 1_000_000, 1_000_000, 1_048_576])).toEqual([[0, 1], [2, 3]]);
  });
  it('returns no groups for no files', () => { expect(planIngestGroups([])).toEqual([]); });
});
