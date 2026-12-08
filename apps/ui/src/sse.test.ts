import { describe, expect, it } from 'vitest';
import { readSse } from './sse.js';

const encoder = new TextEncoder();

/** A body made of the given network chunks, so a test decides exactly where each one ends. */
function bodyOf(...chunks: string[]): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  });
}

async function collect(body: ReadableStream<Uint8Array>) {
  const seen: Array<[string, unknown]> = [];
  await readSse(body, (event, data) => { seen.push([event, data]); });
  return seen;
}

describe('readSse', () => {
  it('delivers each complete frame with its event name and parsed data', async () => {
    const seen = await collect(bodyOf('event: a\ndata: {"n":1}\n\nevent: b\ndata: {"n":2}\n\n'));
    expect(seen).toEqual([['a', { n: 1 }], ['b', { n: 2 }]]);
  });

  it('waits for the rest of a frame that is cut in the middle of a line', async () => {
    const seen = await collect(bodyOf('event: pro', 'gress\ndata: {"chunks_ready"', ':5}\n\n'));
    expect(seen).toEqual([['progress', { chunks_ready: 5 }]]);
  });

  it('handles a CRLF pair split between two chunks', async () => {
    const seen = await collect(bodyOf('event: a\r', '\ndata: {"ok":true}\r', '\n\r', '\n'));
    expect(seen).toEqual([['a', { ok: true }]]);
  });

  it('skips heartbeat comments and frames with no event or no data', async () => {
    const seen = await collect(bodyOf(': heartbeat\n\n', 'data: {"orphan":1}\n\n', 'event: lonely\n\n', 'event: real\ndata: {"x":1}\n\n'));
    expect(seen).toEqual([['real', { x: 1 }]]);
  });

  it('never delivers a frame that has not ended with a blank line', async () => {
    const seen = await collect(bodyOf('event: a\ndata: {"n":1}\n\nevent: b\ndata: {"n":2}\n'));
    expect(seen).toEqual([['a', { n: 1 }]]);
  });

  it('stops reading and cancels the body when the handler returns false', async () => {
    let cancelled = false;
    let pulls = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls += 1;
        controller.enqueue(encoder.encode(`event: tick\ndata: {"n":${pulls}}\n\n`));
      },
      cancel() { cancelled = true; },
    });
    const seen: unknown[] = [];

    await readSse(body, (_event, data) => { seen.push(data); return false; });

    expect(seen).toEqual([{ n: 1 }]);
    expect(cancelled).toBe(true);
  });

  it('lets an error thrown by the handler reach the caller', async () => {
    await expect(readSse(bodyOf('event: error\ndata: {"message":"nope"}\n\n'), () => { throw new Error('handler failed'); })).rejects.toThrow('handler failed');
  });

  it('passes a read failure on to the caller instead of swallowing it', async () => {
    const body = new ReadableStream<Uint8Array>({ pull(controller) { controller.error(new TypeError('network error')); } });
    await expect(readSse(body, () => undefined)).rejects.toThrow('network error');
  });
});
