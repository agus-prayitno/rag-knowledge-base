/** Same origin API root. Credentials never reach the browser. */
export const API_BASE = '/api/rag';

/** Seconds a refused (429) request should wait: the body hint, else the `Retry-After` header, else 5. */
export async function retryHintSeconds(res: Response): Promise<number> {
  const body = await res.json().catch(() => null) as { error?: { retry_after_seconds?: unknown } } | null;
  const fromBody = body?.error?.retry_after_seconds;
  if (typeof fromBody === 'number' && fromBody > 0) return Math.ceil(fromBody);
  const header = Number(res.headers.get('Retry-After'));
  return Number.isFinite(header) && header > 0 ? Math.ceil(header) : 5;
}

export const busyMessage = (seconds: number) => `The server is busy. Try again in ${seconds} seconds.`;
