import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CHAT_STORE_KEY, MAX_SAVED_CHAT_BYTES, applyLoadCleanup, browserStorage, clearConversation, formatIdle, loadChat, saveConversation, saveDraft,
  type ChatMessage, type SavedChat,
} from './chat-store.js';

const H = 3_600_000;
const NOW = Date.UTC(2026, 5, 1, 12, 0, 0);
const IDLE = 24 * H;

/** A Storage double that can be told to fail. */
class FakeStorage {
  data = new Map<string, string>();
  sets: string[] = [];
  failSets = 0;
  failAlways = false;
  getItem(key: string) { return this.data.get(key) ?? null; }
  setItem(key: string, value: string) {
    if (this.failAlways || this.failSets > 0) { this.failSets -= 1; throw new Error('QuotaExceededError'); }
    this.sets.push(value); this.data.set(key, value);
  }
  removeItem(key: string) { this.data.delete(key); }
}
const make = () => { const fake = new FakeStorage(); return { fake, storage: fake as unknown as Storage }; };
const stored = (fake: FakeStorage): SavedChat => JSON.parse(fake.data.get(CHAT_STORE_KEY)!);

const turn = (n: number) => ({ question: `q${n}`, answer: `a${n}`, source_paths: ['a.md'] });
const message = (id: string, role: 'user' | 'assistant', text = id): ChatMessage => ({ id, role, text, notices: [] });
const pairs = (n: number, text = 'x'): ChatMessage[] => Array.from({ length: n }, (_, i) => [message(`u${i}`, 'user', text), message(`a${i}`, 'assistant', text)]).flat();
const record = (over: Partial<SavedChat> = {}): SavedChat => ({
  version: 1, active_at: NOW - H, saved_at: NOW - H, session: { summary: null, turns: [turn(1)] }, messages: pairs(1), draft: '', range_from: '', range_to: '', ...over,
});
const seed = (fake: FakeStorage, value: unknown) => fake.data.set(CHAT_STORE_KEY, typeof value === 'string' ? value : JSON.stringify(value));

describe('formatIdle (AC-11)', () => {
  it('reads whole hours as hours and everything else as minutes', () => {
    expect(formatIdle(1440)).toBe('24 hours');
    expect(formatIdle(60)).toBe('1 hour');
    expect(formatIdle(90)).toBe('90 minutes');
    expect(formatIdle(1)).toBe('1 minute');
    expect(formatIdle(43200)).toBe('720 hours');
  });
});

describe('loadChat (AC-1, AC-5, AC-7, AC-9)', () => {
  it('starts empty and writes nothing when there is no saved copy or no storage', () => {
    const { fake, storage } = make();
    expect(loadChat(storage, NOW, IDLE)).toMatchObject({ messages: [], activeAt: null, draft: '', expired: false, cleanup: 'none' });
    expect(loadChat(null, NOW, IDLE).cleanup).toBe('none');
    expect(fake.sets).toEqual([]);
  });

  it('restores messages, memory, draft and dates from a fresh record', () => {
    const { fake, storage } = make();
    seed(fake, record({ draft: 'half typed', range_from: '2026-01-01', range_to: '2026-02-01' }));
    const loaded = loadChat(storage, NOW, IDLE);
    expect(loaded.messages).toEqual(pairs(1));
    expect(loaded.session.turns).toEqual([turn(1)]);
    expect(loaded).toMatchObject({ activeAt: NOW - H, draft: 'half typed', rangeFrom: '2026-01-01', rangeTo: '2026-02-01', expired: false, cleanup: 'none' });
  });

  it('expires the conversation but keeps a recent draft, and says so only when a message was lost', () => {
    const { fake, storage } = make();
    seed(fake, record({ active_at: NOW - 25 * H, saved_at: NOW - H, draft: 'keep me' }));
    expect(loadChat(storage, NOW, IDLE)).toMatchObject({ messages: [], session: { summary: null, turns: [] }, draft: 'keep me', expired: true, cleanup: 'clear_conversation' });
    seed(fake, record({ active_at: NOW - 25 * H, saved_at: NOW - 25 * H, messages: [], session: { summary: null, turns: [] }, draft: 'old' }));
    expect(loadChat(storage, NOW, IDLE)).toMatchObject({ draft: '', expired: false, cleanup: 'none' });
  });

  it('counts a time in the future as now, and keeps a record exactly at the limit', () => {
    const { fake, storage } = make();
    seed(fake, record({ active_at: NOW + 5 * H, saved_at: NOW + 5 * H }));
    expect(loadChat(storage, NOW, IDLE)).toMatchObject({ messages: pairs(1), activeAt: NOW, expired: false });
    seed(fake, record({ active_at: NOW - IDLE, saved_at: NOW - IDLE }));
    expect(loadChat(storage, NOW, IDLE).messages).toHaveLength(2);
  });

  it('drops a draft past its own clock and any date that is not a real YYYY-MM-DD', () => {
    const { fake, storage } = make();
    seed(fake, record({ saved_at: NOW - 25 * H, active_at: NOW - H, draft: 'old', range_from: '2026-01-01' }));
    expect(loadChat(storage, NOW, IDLE)).toMatchObject({ draft: '', rangeFrom: '' });
    seed(fake, record({ range_from: '2026-02-30', range_to: '01/02/2026' }));
    expect(loadChat(storage, NOW, IDLE)).toMatchObject({ rangeFrom: '', rangeTo: '' });
  });

  const bad: Array<[string, unknown]> = [
    ['not JSON', '{oops'],
    ['an array', []],
    ['version 2', record({ version: 2 as never })],
    ['no session', { ...record(), session: undefined }],
    ['answer of 4001 characters', record({ session: { summary: null, turns: [{ ...turn(1), answer: 'x'.repeat(4001) }] } })],
    ['empty turn question', record({ session: { summary: null, turns: [{ ...turn(1), question: '' }] } })],
    ['21 source paths', record({ session: { summary: null, turns: [{ ...turn(1), source_paths: Array.from({ length: 21 }, (_, i) => `${i}.md`) }] } })],
    ['summary of 4001 characters', record({ session: { summary: 'x'.repeat(4001), turns: [] } })],
    ['101 turns', record({ session: { summary: null, turns: Array.from({ length: 101 }, (_, i) => turn(i + 1)) } })],
    ['a message with no id', record({ messages: [{ role: 'user', text: 'x', notices: [] } as never] })],
    ['a notice with a number code', record({ messages: [{ ...message('a', 'assistant'), notices: [{ code: 7, message: 'm' }] } as never] })],
    ['a bad role', record({ messages: [{ ...message('a', 'user'), role: 'system' } as never] })],
    ['a source with no snippet', record({ messages: [{ ...message('a', 'assistant'), sources: [{ source_path: 'a.md' }] } as never] })],
    ['notes that are not strings', record({ messages: [{ ...message('a', 'user'), notes: [1] } as never] })],
    ['an allDates that is not a boolean', record({ messages: [{ ...message('a', 'user'), allDates: 'yes' } as never] })],
    ['a question range with no label', record({ messages: [{ ...message('a', 'assistant'), questionRange: { status: 'applied' } } as never] })],
    ['a non number timestamp', { ...record(), active_at: 'now' }],
  ];
  it.each(bad)('removes a saved copy with %s and starts fresh', (_name, value) => {
    const { fake, storage } = make();
    seed(fake, value);
    expect(loadChat(storage, NOW, IDLE)).toMatchObject({ messages: [], draft: '', expired: false, cleanup: 'remove' });
    applyLoadCleanup(storage, loadChat(storage, NOW, IDLE));
    expect(fake.data.has(CHAT_STORE_KEY)).toBe(false);
  });

  it('keeps 21 turns, an unknown notice code, messages in any order, and drops unknown fields', () => {
    const { fake, storage } = make();
    const odd = [message('u1', 'user'), message('u2', 'user'), { ...message('a1', 'assistant'), notices: [{ code: 'BRAND_NEW', message: 'm', reason: 'r' }], extra: 'x' } as ChatMessage];
    seed(fake, record({ session: { summary: 's', turns: Array.from({ length: 21 }, (_, i) => turn(i + 1)) }, messages: odd }));
    const loaded = loadChat(storage, NOW, IDLE);
    expect(loaded.session.turns).toHaveLength(21);
    expect(loaded.messages).toHaveLength(3);
    expect(loaded.messages[2].notices[0].code).toBe('BRAND_NEW');
    expect(loaded.messages[2]).not.toHaveProperty('extra');
  });

  it('never throws when reading storage fails', () => {
    const storage = { getItem() { throw new Error('blocked'); } } as unknown as Storage;
    expect(loadChat(storage, NOW, IDLE)).toMatchObject({ messages: [], cleanup: 'none' });
  });
});

describe('applyLoadCleanup (AC-5)', () => {
  it('clears only the conversation, keeps the draft clock, and does nothing for none', () => {
    const { fake, storage } = make();
    seed(fake, record({ active_at: NOW - 25 * H, saved_at: NOW - H, draft: 'keep', range_from: '2026-01-01' }));
    const loaded = loadChat(storage, NOW, IDLE);
    applyLoadCleanup(storage, loaded);
    expect(stored(fake)).toMatchObject({ messages: [], session: { summary: null, turns: [] }, draft: 'keep', range_from: '2026-01-01', saved_at: NOW - H });
    fake.sets.length = 0;
    applyLoadCleanup(storage, { ...loaded, cleanup: 'none' });
    applyLoadCleanup(null, loaded);
    expect(fake.sets).toEqual([]);
  });

  it('does not throw when storage fails', () => {
    const storage = { getItem() { throw new Error('blocked'); }, removeItem() { throw new Error('blocked'); } } as unknown as Storage;
    expect(() => applyLoadCleanup(storage, { ...loadChat(null, NOW, IDLE), cleanup: 'remove' })).not.toThrow();
    expect(() => applyLoadCleanup(storage, { ...loadChat(null, NOW, IDLE), cleanup: 'clear_conversation' })).not.toThrow();
  });
});

describe('writes (AC-3, AC-4, AC-8, AC-12)', () => {
  it('saves the conversation with exactly the listed keys and moves both clocks', () => {
    const { fake, storage } = make();
    saveConversation(storage, NOW, { messages: pairs(1), session: { summary: 's', turns: [turn(1)] }, activeAt: NOW });
    const saved = stored(fake);
    expect(Object.keys(saved).sort()).toEqual(['active_at', 'draft', 'messages', 'range_from', 'range_to', 'saved_at', 'session', 'version']);
    expect(saved).toMatchObject({ version: 1, active_at: NOW, saved_at: NOW, session: { summary: 's' }, draft: '' });
  });

  it('saving a draft leaves the conversation and active_at alone, and a conversation save leaves the draft alone', () => {
    const { fake, storage } = make();
    saveConversation(storage, NOW, { messages: pairs(1), session: { summary: null, turns: [turn(1)] }, activeAt: NOW });
    saveDraft(storage, NOW + H, { draft: 'typing', rangeFrom: '2026-01-01', rangeTo: '' });
    expect(stored(fake)).toMatchObject({ active_at: NOW, saved_at: NOW + H, draft: 'typing', range_from: '2026-01-01', messages: pairs(1) });
    saveConversation(storage, NOW + 2 * H, { messages: pairs(2), session: { summary: null, turns: [turn(1), turn(2)] }, activeAt: NOW + 2 * H });
    expect(stored(fake)).toMatchObject({ draft: 'typing', range_from: '2026-01-01', active_at: NOW + 2 * H });
  });

  it('Reset empties messages, memory and draft but keeps the dates', () => {
    const { fake, storage } = make();
    seed(fake, record({ draft: 'd', range_from: '2026-01-01', range_to: '2026-02-01' }));
    clearConversation(storage, NOW);
    expect(stored(fake)).toMatchObject({ messages: [], session: { summary: null, turns: [] }, draft: '', range_from: '2026-01-01', range_to: '2026-02-01' });
  });

  it('replaces a damaged stored value instead of building on it', () => {
    const { fake, storage } = make();
    seed(fake, '{oops');
    saveDraft(storage, NOW, { draft: 'd', rangeFrom: '', rangeTo: '' });
    expect(stored(fake)).toMatchObject({ draft: 'd', messages: [] });
  });

  it('does nothing without storage, and swallows a read failure', () => {
    expect(() => saveDraft(null, NOW, { draft: '', rangeFrom: '', rangeTo: '' })).not.toThrow();
    expect(() => clearConversation(null, NOW)).not.toThrow();
    const storage = { getItem() { throw new Error('blocked'); } } as unknown as Storage;
    expect(() => saveConversation(storage, NOW, { messages: [], session: { summary: null, turns: [] }, activeAt: NOW })).not.toThrow();
  });
});

describe('size budget and failures (AC-10)', () => {
  const size = (fake: FakeStorage) => new TextEncoder().encode(fake.data.get(CHAT_STORE_KEY)!).length;
  const big = (n: number) => pairs(n, 'y'.repeat(150_000));

  it('leaves the oldest pairs out of the saved messages until the record fits, and keeps the memory whole', () => {
    const { fake, storage } = make();
    const session = { summary: null, turns: [turn(1), turn(2)] };
    saveConversation(storage, NOW, { messages: big(10), session, activeAt: NOW });
    const saved = stored(fake);
    expect(size(fake)).toBeLessThanOrEqual(MAX_SAVED_CHAT_BYTES);
    expect(saved.messages.length).toBeLessThan(20);
    expect(saved.messages.length % 2).toBe(0);
    expect(saved.messages[0].id).not.toBe('u0');
    expect(saved.messages.at(-1)?.id).toBe('a9');
    expect(saved.session).toEqual(session);
  });

  it('trims by the UTF-8 length, not the character count', () => {
    const { fake, storage } = make();
    saveConversation(storage, NOW, { messages: pairs(6, '€'.repeat(60_000)), session: { summary: null, turns: [] }, activeAt: NOW });
    expect(size(fake)).toBeLessThanOrEqual(MAX_SAVED_CHAT_BYTES);
    expect(stored(fake).messages.length).toBeLessThan(12);
  });

  it('never splits a kept answer from its question when the list is in odd order', () => {
    const { fake, storage } = make();
    const odd = [message('u1', 'user', 'y'.repeat(600_000)), message('u2', 'user', 'y'.repeat(600_000)), message('a2', 'assistant', 'y'.repeat(600_000)), message('u3', 'user', 'z'), message('a3', 'assistant', 'z')];
    saveConversation(storage, NOW, { messages: odd, session: { summary: null, turns: [] }, activeAt: NOW });
    const ids = stored(fake).messages.map((m) => m.id);
    expect(ids).toEqual(['u3', 'a3']);
  });

  it('retries once with the newest half of the pairs when a write throws', () => {
    const { fake, storage } = make();
    fake.failSets = 1;
    saveConversation(storage, NOW, { messages: pairs(5), session: { summary: null, turns: [] }, activeAt: NOW });
    expect(stored(fake).messages.map((m) => m.id)).toEqual(['u2', 'a2', 'u3', 'a3', 'u4', 'a4']);
  });

  it('keeps the old copy when the retry fails too, and skips the retry when there are no pairs', () => {
    const { fake, storage } = make();
    saveConversation(storage, NOW, { messages: pairs(1), session: { summary: null, turns: [] }, activeAt: NOW });
    const before = fake.data.get(CHAT_STORE_KEY);
    fake.failAlways = true;
    expect(() => saveConversation(storage, NOW + H, { messages: pairs(3), session: { summary: null, turns: [] }, activeAt: NOW + H })).not.toThrow();
    expect(fake.data.get(CHAT_STORE_KEY)).toBe(before);
    expect(() => saveDraft(storage, NOW, { draft: 'd', rangeFrom: '', rangeTo: '' })).not.toThrow();
  });
});

describe('browserStorage (AC-10)', () => {
  afterEach(() => { vi.unstubAllGlobals(); });

  it('is null when there is no window', () => {
    expect(browserStorage()).toBeNull();
  });

  it('returns window.localStorage when it is there', () => {
    const { storage } = make();
    vi.stubGlobal('window', { localStorage: storage });
    expect(browserStorage()).toBe(storage);
  });

  it('is null when the browser blocks access to localStorage', () => {
    vi.stubGlobal('window', { get localStorage(): Storage { throw new Error('SecurityError'); } });
    expect(browserStorage()).toBeNull();
  });
});

describe('edge cases found while verifying (AC-5, AC-9)', () => {
  it('clears an expired session that has no visible messages, without showing the expiry line', () => {
    const { fake, storage } = make();
    // Trimming for size can leave memory with no messages; it still expires with the conversation.
    seed(fake, record({ active_at: NOW - 25 * H, saved_at: NOW - H, messages: [], session: { summary: 'older', turns: [turn(1)] } }));
    const loaded = loadChat(storage, NOW, IDLE);
    expect(loaded).toMatchObject({ messages: [], session: { summary: null, turns: [] }, expired: false, cleanup: 'clear_conversation' });
    applyLoadCleanup(storage, loaded);
    expect(stored(fake).session).toEqual({ summary: null, turns: [] });
  });

  it('does nothing on cleanup when the stored record has gone or turned bad in between', () => {
    const { fake, storage } = make();
    seed(fake, record({ active_at: NOW - 25 * H }));
    const loaded = loadChat(storage, NOW, IDLE);
    fake.data.delete(CHAT_STORE_KEY);
    applyLoadCleanup(storage, loaded);
    expect(fake.data.has(CHAT_STORE_KEY)).toBe(false);
    seed(fake, '{oops');
    applyLoadCleanup(storage, loaded);
    expect(fake.data.get(CHAT_STORE_KEY)).toBe('{oops');
  });
});
