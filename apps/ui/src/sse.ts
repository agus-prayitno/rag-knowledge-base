/** Called for each complete frame. Return `false` to stop reading (for example when the view has moved on). */
export type SseHandler = (event: string, data: any) => boolean | void;

/**
 * Reads a server sent event body. Network chunks can end anywhere (inside a frame, between `\r` and `\n`),
 * so the text is joined, normalized to `\n`, and cut only at a blank line.
 */
export async function readSse(body: ReadableStream<Uint8Array>, onEvent: SseHandler): Promise<void> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  while (true) {
    const { done, value } = await reader.read();
    if (done) return;
    buffer = (buffer + decoder.decode(value, { stream: true })).replace(/\r\n/g, '\n');
    const frames = buffer.split('\n\n');
    buffer = frames.pop() ?? '';
    for (const frame of frames) {
      const kind = frame.match(/^event: (.+)$/m)?.[1];
      const raw = frame.match(/^data: (.+)$/m)?.[1];
      if (!kind || !raw) continue; // heartbeat comments and unknown lines
      if (onEvent(kind, JSON.parse(raw)) === false) { await reader.cancel().catch(() => undefined); return; }
    }
  }
}
