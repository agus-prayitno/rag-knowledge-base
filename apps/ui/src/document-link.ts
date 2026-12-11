/** The address bar link to a stored document: `#doc=<path>` plus `&chunk=<n>` for one passage. */
export interface DocumentLink {
  path: string;
  /** A whole number of 0 or more, when the link carried one. */
  chunk?: number;
  /** The link carried a `chunk` that is not a whole number of 0 or more. */
  badChunk: boolean;
}

/** Only a real chunk number is ever sent or written into a link. */
export const isChunkNumber = (value: unknown): value is number => typeof value === 'number' && Number.isInteger(value) && value >= 0;

export function documentHash(path: string, chunk?: number): string {
  const params = new URLSearchParams({ doc: path });
  if (isChunkNumber(chunk)) params.set('chunk', String(chunk));
  return `#${params.toString()}`;
}

/** Reads a `location.hash`. No `doc`, or an empty one, means no document. Other parameters are ignored. */
export function parseDocumentHash(hash: string): DocumentLink | null {
  const params = new URLSearchParams(hash.replace(/^#/, ''));
  const path = params.get('doc');
  if (!path) return null;
  const raw = params.get('chunk');
  if (raw === null) return { path, badChunk: false };
  if (!/^\d+$/.test(raw)) return { path, badChunk: true };
  const chunk = Number(raw);
  return Number.isSafeInteger(chunk) ? { path, chunk, badChunk: false } : { path, badChunk: true };
}
