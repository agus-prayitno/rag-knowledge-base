import {
  MAX_SUMMARY_CHARS, MAX_TURN_ANSWER_CHARS, MAX_TURN_QUESTION_CHARS, MAX_TURN_SOURCE_PATHS,
  type ChatSession, type ChatTurn, type DateKind, type QuestionRange,
} from '@rag/domain';

export const CHAT_STORE_KEY = 'rag.chat';
/** UTF-8 length cap for one write of the whole record. It only guards the browser's own quota. */
export const MAX_SAVED_CHAT_BYTES = 1_000_000;
/** The most turns `CHAT_SESSION_MAX_TURNS` accepts; a saved session over this cannot be sent to the server. */
const MAX_SAVED_TURNS = 100;
const MAX_SAVED_TEXT_CHARS = 200_000;
const MAX_SOURCE_PATH_CHARS = 4096;
export const EMPTY_SESSION: ChatSession = { summary: null, turns: [] };

export interface ChatSource {
  file_id: string;
  source_path?: string;
  chunk_index: number;
  similarity: number;
  snippet: string;
  event_date?: string | null;
  date_kind?: DateKind | null;
}

export interface ChatNotice {
  code: string;
  message: string;
  reason?: string;
}

export interface ChatMessage {
  id: string;
  role: 'user' | 'assistant';
  text: string;
  sources?: ChatSource[];
  /** Every notice for this answer, in the order it arrived. */
  notices: ChatNotice[];
  /** On an answer: the text the server actually searched with. */
  searchQuestion?: string;
  /** On a question: quiet dividers shown above it (summarized, dropped, expired). */
  notes?: string[];
  range?: string;
  /** The range the server read from the question, kept so older answers keep their note. */
  questionRange?: QuestionRange;
  /** On an answer: the question it replies to, so "Search all dates" can ask it again. */
  question?: string;
  /** On a question: it was sent with no date range at all. */
  allDates?: boolean;
}

/** What `localStorage` holds under `rag.chat`. Anything else in the key is dropped on load. */
export interface SavedChat {
  version: 1;
  active_at: number;
  saved_at: number;
  session: ChatSession;
  messages: ChatMessage[];
  draft: string;
  range_from: string;
  range_to: string;
}

export type LoadCleanup = 'none' | 'remove' | 'clear_conversation';

export interface LoadedChat {
  messages: ChatMessage[];
  session: ChatSession;
  activeAt: number | null;
  draft: string;
  rangeFrom: string;
  rangeTo: string;
  /** The expired copy held at least one message, so the empty chat explains itself. */
  expired: boolean;
  cleanup: LoadCleanup;
}

const encoder = new TextEncoder();
const byteLength = (value: string) => encoder.encode(value).length;

/** `window.localStorage`, or `null` when the browser blocks access to it. */
export function browserStorage(): Storage | null {
  try { return typeof window === 'undefined' ? null : window.localStorage ?? null; } catch { return null; }
}

/** "24 hours", "1 hour", "90 minutes", "1 minute". Whole hours read as hours, never days. */
export function formatIdle(minutes: number): string {
  if (minutes >= 60 && minutes % 60 === 0) { const hours = minutes / 60; return `${hours} ${hours === 1 ? 'hour' : 'hours'}`; }
  return `${minutes} ${minutes === 1 ? 'minute' : 'minutes'}`;
}

/** Strict `YYYY-MM-DD` shape with a real calendar day; anything else is not a usable saved date. */
function isSavedDate(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [year, month, day] = value.split('-').map(Number);
  const parsed = new Date(Date.UTC(year, month - 1, day));
  return year >= 1000 && parsed.getUTCFullYear() === year && parsed.getUTCMonth() === month - 1 && parsed.getUTCDate() === day;
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const isString = (value: unknown): value is string => typeof value === 'string';
const isOptional = (value: unknown, check: (v: unknown) => boolean) => value === undefined || check(value);
const isStringArray = (value: unknown): value is string[] => Array.isArray(value) && value.every(isString);

function readTurn(value: unknown): ChatTurn | null {
  if (!isObject(value)) return null;
  const { question, answer, source_paths: paths } = value;
  if (!isString(question) || question.length < 1 || question.length > MAX_TURN_QUESTION_CHARS) return null;
  if (!isString(answer) || answer.length > MAX_TURN_ANSWER_CHARS) return null;
  if (!isStringArray(paths) || paths.length > MAX_TURN_SOURCE_PATHS || paths.some((p) => p.length < 1 || p.length > MAX_SOURCE_PATH_CHARS)) return null;
  return { question, answer, source_paths: paths };
}

function readSession(value: unknown): ChatSession | null {
  if (!isObject(value)) return null;
  const { summary, turns } = value;
  if (summary !== null && (!isString(summary) || summary.length > MAX_SUMMARY_CHARS)) return null;
  if (!Array.isArray(turns) || turns.length > MAX_SAVED_TURNS) return null;
  const read: ChatTurn[] = [];
  for (const turn of turns) { const ok = readTurn(turn); if (!ok) return null; read.push(ok); }
  return { summary, turns: read };
}

function validSource(value: unknown): boolean {
  return isObject(value) && isString(value.source_path) && isString(value.snippet)
    && isOptional(value.chunk_index, (v) => typeof v === 'number') && isOptional(value.similarity, (v) => typeof v === 'number');
}

/** A range note renders `label` or `phrases`, so a saved one must carry what its status needs. */
function validQuestionRange(value: unknown): value is QuestionRange {
  if (!isObject(value)) return false;
  if (value.status === 'applied') return isString(value.label);
  if (value.status === 'ambiguous') return isStringArray(value.phrases);
  return value.status === 'invalid' && isString(value.phrase);
}

function readNotice(value: unknown): ChatNotice | null {
  if (!isObject(value) || !isString(value.code) || !isString(value.message) || !isOptional(value.reason, isString)) return null;
  return { code: value.code, message: value.message, ...(value.reason !== undefined ? { reason: value.reason as string } : {}) };
}

function readMessage(value: unknown): ChatMessage | null {
  if (!isObject(value)) return null;
  if (!isString(value.id) || (value.role !== 'user' && value.role !== 'assistant')) return null;
  if (!isString(value.text) || value.text.length > MAX_SAVED_TEXT_CHARS || !Array.isArray(value.notices)) return null;
  const notices: ChatNotice[] = [];
  for (const raw of value.notices) { const notice = readNotice(raw); if (!notice) return null; notices.push(notice); }
  if (!isOptional(value.sources, (v) => Array.isArray(v) && v.every(validSource))) return null;
  if (!isOptional(value.notes, isStringArray)) return null;
  if (!isOptional(value.range, isString) || !isOptional(value.searchQuestion, isString) || !isOptional(value.question, isString)) return null;
  if (!isOptional(value.allDates, (v) => typeof v === 'boolean') || !isOptional(value.questionRange, validQuestionRange)) return null;
  return {
    id: value.id, role: value.role, text: value.text, notices,
    ...(value.sources !== undefined ? { sources: value.sources as ChatSource[] } : {}),
    ...(value.searchQuestion !== undefined ? { searchQuestion: value.searchQuestion as string } : {}),
    ...(value.notes !== undefined ? { notes: value.notes as string[] } : {}),
    ...(value.range !== undefined ? { range: value.range as string } : {}),
    ...(value.questionRange !== undefined ? { questionRange: value.questionRange as QuestionRange } : {}),
    ...(value.question !== undefined ? { question: value.question as string } : {}),
    ...(value.allDates !== undefined ? { allDates: value.allDates as boolean } : {}),
  };
}

/** Parses and validates a stored value. Returns `null` for anything that is not a good version 1 record. */
function readRecord(raw: string | null): SavedChat | null {
  if (raw === null) return null;
  let value: unknown;
  try { value = JSON.parse(raw); } catch { return null; }
  if (!isObject(value) || value.version !== 1) return null;
  const { active_at: activeAt, saved_at: savedAt, draft, range_from: from, range_to: to } = value;
  if (typeof activeAt !== 'number' || !Number.isFinite(activeAt) || typeof savedAt !== 'number' || !Number.isFinite(savedAt)) return null;
  if (!isString(draft) || !isString(from) || !isString(to)) return null;
  const session = readSession(value.session);
  if (!session || !Array.isArray(value.messages)) return null;
  const messages: ChatMessage[] = [];
  for (const raw of value.messages) { const message = readMessage(raw); if (!message) return null; messages.push(message); }
  return { version: 1, active_at: activeAt, saved_at: savedAt, session, messages, draft, range_from: from, range_to: to };
}

function readStored(storage: Storage | null): SavedChat | null {
  if (!storage) return null;
  try { return readRecord(storage.getItem(CHAT_STORE_KEY)); } catch { return null; }
}

const emptyLoad = (cleanup: LoadCleanup): LoadedChat => ({ messages: [], session: EMPTY_SESSION, activeAt: null, draft: '', rangeFrom: '', rangeTo: '', expired: false, cleanup });

/** Reads and checks the saved copy. Never throws and never writes; `applyLoadCleanup` does the tidying. */
export function loadChat(storage: Storage | null, now: number, idleMs: number): LoadedChat {
  if (!storage) return emptyLoad('none');
  let raw: string | null;
  try { raw = storage.getItem(CHAT_STORE_KEY); } catch { return emptyLoad('none'); }
  if (raw === null) return emptyLoad('none');
  const record = readRecord(raw);
  if (!record) return emptyLoad('remove');
  // A clock that moved back leaves a time in the future; count it as now.
  const activeAt = Math.min(record.active_at, now);
  const savedAt = Math.min(record.saved_at, now);
  const draftFresh = now - savedAt <= idleMs;
  const conversationFresh = now - activeAt <= idleMs;
  const hadConversation = record.messages.length > 0 || record.session.turns.length > 0 || record.session.summary !== null;
  return {
    messages: conversationFresh ? record.messages : [],
    session: conversationFresh ? record.session : EMPTY_SESSION,
    activeAt: conversationFresh && record.messages.length > 0 ? activeAt : null,
    draft: draftFresh ? record.draft : '',
    rangeFrom: draftFresh && isSavedDate(record.range_from) ? record.range_from : '',
    rangeTo: draftFresh && isSavedDate(record.range_to) ? record.range_to : '',
    expired: !conversationFresh && record.messages.length > 0,
    cleanup: !conversationFresh && hadConversation ? 'clear_conversation' : 'none',
  };
}

/** Writes the tidy up `loadChat` asked for. Call it once, from a mount effect. */
export function applyLoadCleanup(storage: Storage | null, load: LoadedChat): void {
  if (!storage || load.cleanup === 'none') return;
  try {
    if (load.cleanup === 'remove') { storage.removeItem(CHAT_STORE_KEY); return; }
    const record = readStored(storage);
    if (!record) return;
    // Only the conversation goes. The draft and dates keep their own clock, so saved_at stays and they are written as loaded.
    write(storage, { ...record, messages: [], session: EMPTY_SESSION, draft: load.draft, range_from: load.rangeFrom, range_to: load.rangeTo });
  } catch { /* storage unavailable: the chat still works in memory */ }
}

/** Whole record size as the browser stores it, in UTF-8 bytes. */
const recordBytes = (record: SavedChat) => byteLength(JSON.stringify(record));

/** Drops messages from the front until the first one left is a question (never an answer without its question). */
function dropOldestPair(messages: ChatMessage[]): ChatMessage[] {
  let rest = messages.slice(1);
  while (rest.length > 0 && rest[0].role !== 'user') rest = rest.slice(1);
  return rest;
}

/** The newest `ceil(n / 2)` pairs, where `n` is the number of questions; `null` when there is none to keep. */
function newestHalf(messages: ChatMessage[]): ChatMessage[] | null {
  const starts = messages.flatMap((m, i) => (m.role === 'user' ? [i] : []));
  if (starts.length === 0) return null;
  return messages.slice(starts[starts.length - Math.ceil(starts.length / 2)]);
}

/** Writes one whole record, trimming the oldest saved pairs to the byte budget. A failing write is tried once more with the newest half; if that fails too the old copy stays. */
function write(storage: Storage, record: SavedChat): void {
  let messages = record.messages;
  while (messages.length > 0 && recordBytes({ ...record, messages }) > MAX_SAVED_CHAT_BYTES) messages = dropOldestPair(messages);
  try {
    storage.setItem(CHAT_STORE_KEY, JSON.stringify({ ...record, messages }));
  } catch {
    const half = newestHalf(messages);
    if (!half) return;
    try { storage.setItem(CHAT_STORE_KEY, JSON.stringify({ ...record, messages: half })); } catch { /* keep the old copy */ }
  }
}

/** Reads the stored record, lets `change` edit its own fields, and writes the whole record back with a fresh `saved_at`. */
function update(storage: Storage | null, now: number, change: (record: SavedChat) => SavedChat): void {
  if (!storage) return;
  try {
    const base: SavedChat = readStored(storage) ?? { version: 1, active_at: now, saved_at: now, session: EMPTY_SESSION, messages: [], draft: '', range_from: '', range_to: '' };
    write(storage, { ...change(base), saved_at: now });
  } catch { /* storage unavailable: the chat still works in memory */ }
}

/** Saves the conversation part (a finished stream). The draft and dates stay as stored. */
export function saveConversation(storage: Storage | null, now: number, value: { messages: ChatMessage[]; session: ChatSession; activeAt: number }): void {
  update(storage, now, (record) => ({ ...record, messages: value.messages, session: value.session, active_at: value.activeAt }));
}

/** Saves the unsent question and the From / To fields. The conversation and its clock stay as stored. */
export function saveDraft(storage: Storage | null, now: number, value: { draft: string; rangeFrom: string; rangeTo: string }): void {
  update(storage, now, (record) => ({ ...record, draft: value.draft, range_from: value.rangeFrom, range_to: value.rangeTo }));
}

/** Reset: empty messages and session and an empty draft; the dates stay. */
export function clearConversation(storage: Storage | null, now: number): void {
  update(storage, now, (record) => ({ ...record, messages: [], session: EMPTY_SESSION, draft: '' }));
}
