import { describe, expect, it } from 'vitest';
import { chunkText, normalizeDocumentText } from './chunker.js';

const sample = (n: number) => Array.from({ length: n }, (_, i) => `Paragraph ${i % 7} says something about 😀 topics and more words. `).join('\n');
const cases: [string, string][] = [
  ['plain', 'one short paragraph'],
  ['leading whitespace', '   \n\t  Indented start. ' + sample(40)],
  ['CRLF', sample(40).replace(/\n/g, '\r\n')],
  ['repeated passages', ('Same sentence again and again. '.repeat(10) + '\n').repeat(30)],
  ['emoji outside the BMP', '😀'.repeat(900) + ' ' + '🎉 party time. '.repeat(120)],
  ['BOM and Unicode spaces', '﻿  Start here. ' + sample(30) + ' '],
  ['trailing whitespace', sample(30) + '   \n\n'],
];

/** The chunker as it was before spec 0010, kept verbatim to prove the chunk text did not change. */
function legacyChunks(text: string, { chunkSize = 1000, chunkOverlap = 200 }: { chunkSize?: number; chunkOverlap?: number }) {
  const clean = text.replace(/\r\n/g, '\n').trim(); const out: { index: number; text: string }[] = [];
  for (let start = 0; start < clean.length;) {
    let end = Math.min(clean.length, start + chunkSize);
    if (end < clean.length) { const boundary = Math.max(clean.lastIndexOf('\n', end), clean.lastIndexOf('. ', end), clean.lastIndexOf(' ', end)); if (boundary > start + Math.floor(chunkSize / 2)) end = boundary + 1; }
    const value = clean.slice(start, end).trim(); if (value) out.push({ index: out.length, text: value });
    if (end >= clean.length) break; start = Math.max(end - chunkOverlap, start + 1);
  }
  return out;
}

describe('chunkText offsets (spec 0010 AC-2)', () => {
  it.each(cases)('every chunk equals its slice of the normalized text: %s', (_name, raw) => {
    const normalized = normalizeDocumentText(raw);
    const { chunks } = chunkText(raw);
    expect(chunks.length).toBeGreaterThan(0);
    for (const chunk of chunks) {
      expect(normalized.slice(chunk.start, chunk.end)).toBe(chunk.text);
      expect(chunk.end).toBeGreaterThan(chunk.start);
    }
  });

  it.each(cases)('keeps chunk text and count the same as the algorithm before offsets existed: %s', (_name, raw) => {
    for (const options of [{}, { chunkSize: 50, chunkOverlap: 10 }]) {
      expect(chunkText(raw, options).chunks.map(({ index, text }) => ({ index, text }))).toEqual(legacyChunks(raw, options));
    }
  });

  it('is idempotent on normalized text and only changes CRLF', () => {
    expect(normalizeDocumentText('a\r\nb\r\n\r\n c ')).toBe('a\nb\n\n c ');
    const once = normalizeDocumentText('x\r\ny');
    expect(normalizeDocumentText(once)).toBe(once);
    expect(normalizeDocumentText('lone\rcr')).toBe('lone\rcr');
  });

  it('holds the slice invariant for 300 seeded random texts, tiny and large chunk sizes (AC-2)', () => {
    let seed = 12345; const next = () => { seed = (seed * 1664525 + 1013904223) % 4294967296; return seed / 4294967296; };
    const pieces = ['word', ' ', ' ', '\n', '\r\n', '. ', '😀', '\t', 'é', '\u00A0', 'repeat repeat ', '\uFEFF'];
    for (let run = 0; run < 300; run++) {
      const raw = Array.from({ length: Math.floor(next() * 400) }, () => pieces[Math.floor(next() * pieces.length)]).join('');
      const normalized = normalizeDocumentText(raw);
      const size = [8, 40, 1000][run % 3];
      for (const chunk of chunkText(raw, { chunkSize: size, chunkOverlap: Math.floor(size / 5) }).chunks) {
        expect(normalized.slice(chunk.start, chunk.end)).toBe(chunk.text);
      }
    }
  });
});
