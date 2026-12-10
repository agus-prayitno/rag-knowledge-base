// Fixed ingest limits, shared by the API (the authority) and the browser (which checks first).
export const INGEST_MAX_FILE_BYTES = 1_048_576;
export const INGEST_MAX_CHUNKS_PER_FILE = 2_000;
export const INGEST_MAX_FILES_PER_BATCH = 50;
export const INGEST_MAX_BATCH_BYTES = 4_194_304;
/** Body size for the ingest routes: 2 x the batch cap + 1 MiB, headroom for JSON escaping. */
export const INGEST_BODY_LIMIT_BYTES = 9_437_184;

const MIB = 1_048_576;

export type IngestLimit = 'file_bytes' | 'file_chunks' | 'batch_files' | 'batch_bytes';
export interface LimitViolation { limit: IngestLimit; actual: number; max: number }

/** UTF-8 length of a string without allocating; a lone surrogate counts 3 (it encodes as U+FFFD). */
export function utf8ByteLength(text: string): number {
  let bytes = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length && (text.charCodeAt(i + 1) & 0xfc00) === 0xdc00) { bytes += 4; i += 1; }
    else bytes += 3;
  }
  return bytes;
}

export const fileBytesViolation = (content: string): LimitViolation | null => {
  const actual = utf8ByteLength(content);
  return actual > INGEST_MAX_FILE_BYTES ? { limit: 'file_bytes', actual, max: INGEST_MAX_FILE_BYTES } : null;
};

export const fileChunksViolation = (chunkCount: number): LimitViolation | null =>
  chunkCount > INGEST_MAX_CHUNKS_PER_FILE ? { limit: 'file_chunks', actual: chunkCount, max: INGEST_MAX_CHUNKS_PER_FILE } : null;

/** The request as a whole: file count first, then total content bytes. */
export function batchViolation(contents: readonly string[]): LimitViolation | null {
  if (contents.length > INGEST_MAX_FILES_PER_BATCH) return { limit: 'batch_files', actual: contents.length, max: INGEST_MAX_FILES_PER_BATCH };
  const actual = contents.reduce((sum, content) => sum + utf8ByteLength(content), 0);
  return actual > INGEST_MAX_BATCH_BYTES ? { limit: 'batch_bytes', actual, max: INGEST_MAX_BATCH_BYTES } : null;
}

/** MiB rounded up to one decimal, so a value just over a limit never reads equal to it. */
function mib(bytes: number): string {
  const tenths = Math.ceil((bytes * 10) / MIB);
  return tenths % 10 === 0 ? `${tenths / 10} MiB` : `${(tenths / 10).toFixed(1)} MiB`;
}
const count = (n: number) => n.toLocaleString('en-US');

export function describeLimitViolation(v: LimitViolation): string {
  switch (v.limit) {
    case 'file_bytes': return `File is ${mib(v.actual)}; the limit is ${mib(v.max)} per file.`;
    case 'file_chunks': return `File makes ${count(v.actual)} chunks; the limit is ${count(v.max)} per file.`;
    case 'batch_files': return `Request has ${count(v.actual)} files; the limit is ${count(v.max)} per request.`;
    case 'batch_bytes': return `Request content is ${mib(v.actual)}; the limit is ${mib(v.max)} per request.`;
  }
}

/** Splits file indices, in order, into groups of at most 50 files and 4 MiB. Sizes must be at most the file cap. */
export function planIngestGroups(byteSizes: readonly number[]): number[][] {
  const groups: number[][] = [];
  let current: number[] = [];
  let bytes = 0;
  byteSizes.forEach((size, index) => {
    if (current.length > 0 && (current.length >= INGEST_MAX_FILES_PER_BATCH || bytes + size > INGEST_MAX_BATCH_BYTES)) { groups.push(current); current = []; bytes = 0; }
    current.push(index); bytes += size;
  });
  if (current.length > 0) groups.push(current);
  return groups;
}
