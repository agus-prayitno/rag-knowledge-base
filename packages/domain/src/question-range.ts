import { parseEventDate } from './dates.js';

export type QuestionRange =
  | { status: 'applied'; phrase: string; from?: string; to?: string; label: string; today: string }
  | { status: 'ambiguous'; phrases: string[]; today: string }
  | { status: 'invalid'; phrase: string; today: string };

export interface QuestionRangeResult {
  /** Absent when the question holds no recognized time phrase. */
  question_range?: QuestionRange;
  /** The text to embed: the phrase (and a preposition before it) is cut out when a range was applied. */
  search_text: string;
}

type AppliedQuestionRange = Extract<QuestionRange, { status: 'applied' }>;

const MONTH_NAMES = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];
const MONTH_RE = 'january|february|march|april|may|june|july|august|september|october|november|december|jan|feb|mar|apr|jun|jul|aug|sept|sep|oct|nov|dec';
const YEAR_RE = '199\\d|20\\d\\d|2100';
const NUMBER_WORDS = ['one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve'];
// A match never starts or ends next to a letter, digit, hyphen, underscore, or slash (ticket IDs like RMG-2025).
const BEFORE = '(?<![\\p{L}\\p{N}_\\-/])';
const AFTER = '(?![\\p{L}\\p{N}_\\-/])';
const MAX_CANDIDATES = 20;
const MAX_LISTED_PHRASES = 5;
const PREPOSITIONS = new Set(['in', 'during', 'on', 'of', 'for']);
const BOUND_WORDS = new Set(['since', 'after', 'before', 'until', 'till', 'through']);

interface Atom {
  start: number;
  end: number;
  from: Date | null;
  to: Date | null;
  /** Rolling windows and unusable ranges never combine with a bound word. */
  rolling: boolean;
  invalid: boolean;
  /** True when the atom needs no cue word before it (for example `last month`). */
  selfCued: boolean;
  /** Set on a month name with no `this`, `last`, or year; holds the month number 1 to 12 (AC-17). */
  bareMonth?: number;
  /** `N units ago` phrases win over an overlapping rolling window (`last 2 years ago`). */
  priority?: boolean;
}

interface Found {
  start: number;
  end: number;
  from?: string;
  to?: string;
  invalid: boolean;
  text: string;
}

// ---------- day math on UTC dates, never the local timezone ----------

function utc(year: number, monthIndex: number, day: number): Date {
  const date = new Date(0);
  date.setUTCFullYear(year, monthIndex, day);
  return date;
}
const addDays = (date: Date, days: number): Date => { const next = new Date(date.getTime()); next.setUTCDate(next.getUTCDate() + days); return next; };
/** Whole months starting at `monthIndex` (0 based, may overflow) of `year`. */
const monthSpan = (year: number, monthIndex: number, months: number) => ({ from: utc(year, monthIndex, 1), to: utc(year, monthIndex + months, 0) });
function addMonthsClamped(date: Date, months: number): Date {
  const target = utc(date.getUTCFullYear(), date.getUTCMonth() + months, 1);
  const last = utc(target.getUTCFullYear(), target.getUTCMonth() + 1, 0).getUTCDate();
  target.setUTCDate(Math.min(date.getUTCDate(), last));
  return target;
}
function toIso(date: Date | null): string | null {
  if (!date) return null;
  const year = date.getUTCFullYear();
  if (year < 1000 || year > 9999) return null;
  return `${String(year).padStart(4, '0')}-${String(date.getUTCMonth() + 1).padStart(2, '0')}-${String(date.getUTCDate()).padStart(2, '0')}`;
}
function monthNumber(word: string): number {
  return MONTH_NAMES.findIndex((name) => name.startsWith(word.toLowerCase().slice(0, 3))) + 1;
}

// ---------- atoms: one calendar period each ----------

function atom(match: RegExpExecArray, from: Date, to: Date, selfCued: boolean, rolling = false): Atom {
  return { start: match.index, end: match.index + match[0].length, from, to, rolling, invalid: false, selfCued };
}
const invalidAtom = (match: RegExpExecArray): Atom => ({ start: match.index, end: match.index + match[0].length, from: null, to: null, rolling: true, invalid: true, selfCued: true });

function relativePeriod(modifier: string, unit: string, today: Date) {
  const offset = modifier === 'last' ? -1 : 0;
  const year = today.getUTCFullYear();
  const month = today.getUTCMonth();
  if (unit === 'week') {
    const start = addDays(today, -((today.getUTCDay() + 6) % 7) + offset * 7); // ISO week, Monday first
    return { from: start, to: addDays(start, 6) };
  }
  if (unit === 'month') return monthSpan(year, month + offset, 1);
  if (unit === 'quarter') return monthSpan(year, (Math.floor(month / 3) + offset) * 3, 3);
  return monthSpan(year + offset, 0, 12);
}

function rollingWindow(count: number, unit: string, today: Date): Atom['from'] {
  const back = unit === 'day' ? addDays(today, -count) : unit === 'week' ? addDays(today, -7 * count) : addMonthsClamped(today, unit === 'month' ? -count : -12 * count);
  return addDays(back, 1);
}

/** The whole calendar period `count` units back from the period that holds today (AC-16). */
function agoPeriod(count: number, unit: string, today: Date): { from: Date; to: Date } {
  const year = today.getUTCFullYear();
  const month = today.getUTCMonth();
  if (unit === 'day') { const day = addDays(today, -count); return { from: day, to: day }; }
  if (unit === 'week') {
    const start = addDays(today, -((today.getUTCDay() + 6) % 7) - 7 * count);
    return { from: start, to: addDays(start, 6) };
  }
  if (unit === 'month') return monthSpan(year, month - count, 1);
  if (unit === 'quarter') return monthSpan(year, (Math.floor(month / 3) - count) * 3, 3);
  return monthSpan(year - count, 0, 12);
}

function parseCount(raw: string): number {
  const word = NUMBER_WORDS.indexOf(raw.toLowerCase());
  return word >= 0 ? word + 1 : Number(raw);
}

function collectAtoms(text: string, today: Date): Atom[] {
  const atoms: Atom[] = [];
  const year = today.getUTCFullYear();
  const month = today.getUTCMonth() + 1;
  const quarter = Math.floor((month - 1) / 3) + 1;
  const numbers = `\\d{1,3}|${NUMBER_WORDS.join('|')}`;
  const agoNumbers = `\\d{1,3}|${NUMBER_WORDS.join('|')}|(?<![^\\s"'“‘(])an?`;
  const patterns: Array<[string, (match: RegExpExecArray) => Atom | null]> = [
    [`${BEFORE}(today|yesterday)${AFTER}`, (m) => { const day = addDays(today, m[1].toLowerCase() === 'today' ? 0 : -1); return atom(m, day, day, true); }],
    [`${BEFORE}(this|last)\\s+(week|month|quarter|year)${AFTER}`, (m) => { const p = relativePeriod(m[1].toLowerCase(), m[2].toLowerCase(), today); return atom(m, p.from, p.to, true); }],
    [`${BEFORE}(${agoNumbers})\\s+(day|week|month|quarter|year)s?\\s+ago${AFTER}`, (m) => {
      const raw = m[1].toLowerCase();
      const count = raw === 'a' || raw === 'an' ? 1 : parseCount(raw);
      if (count < 1) return null;
      // `2 years and 3 months ago`, `2 to 3 years ago`: a wrong half reading must never filter.
      if (/(?:\d{1,3}|\b(?:one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve))(?:\s+(?:day|week|month|quarter|year)s?)?\s*(?:,|\b(?:and|to|or)\b)\s*$/i.test(text.slice(Math.max(0, m.index - 40), m.index))) return null;
      const period = agoPeriod(count, m[2].toLowerCase(), today);
      if (!toIso(period.from) || !toIso(period.to)) return invalidAtom(m);
      return { ...atom(m, period.from, period.to, true), priority: true };
    }],
    [`${BEFORE}(?:last|past)\\s+(${numbers})\\s+(day|week|month|year)s?${AFTER}`, (m) => {
      const count = parseCount(m[1]);
      if (count < 1) return null;
      const from = rollingWindow(count, m[2].toLowerCase(), today);
      return toIso(from) ? atom(m, from as Date, today, true, true) : invalidAtom(m);
    }],
    [`${BEFORE}past\\s+(day|week|month|year)${AFTER}`, (m) => { const from = rollingWindow(1, m[1].toLowerCase(), today); return atom(m, from as Date, today, true, true); }],
    [`${BEFORE}(\\d{4})-(\\d{2})-(\\d{2})${AFTER}`, (m) => {
      try { parseEventDate(m[0], 'date'); } catch { return null; }
      const day = utc(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
      return atom(m, day, day, true);
    }],
    [`${BEFORE}(?:(this|last)\\s+)?q([1-4])(?:\\s+(?:of\\s+)?(${YEAR_RE}))?${AFTER}`, (m) => {
      const q = Number(m[2]);
      const modifier = m[1]?.toLowerCase();
      const y = m[3] ? Number(m[3]) : modifier === 'this' ? year : modifier === 'last' ? (q < quarter ? year : year - 1) : (q <= quarter ? year : year - 1);
      const span = monthSpan(y, (q - 1) * 3, 3);
      return atom(m, span.from, span.to, true);
    }],
    [`${BEFORE}(?:(this|last)\\s+)?(${MONTH_RE})(?:\\s+(?:of\\s+)?(${YEAR_RE}))?${AFTER}(?!\\s+\\d{1,2}(?!\\d))`, (m) => {
      const n = monthNumber(m[2]);
      const modifier = m[1]?.toLowerCase();
      const y = m[3] ? Number(m[3]) : modifier === 'this' ? year : modifier === 'last' ? (n < month ? year : year - 1) : (n <= month ? year : year - 1);
      const span = monthSpan(y, n - 1, 1);
      const built = atom(m, span.from, span.to, Boolean(modifier || m[3]));
      if (!modifier && !m[3]) built.bareMonth = n;
      return built;
    }],
    [`${BEFORE}(${YEAR_RE})${AFTER}`, (m) => { const span = monthSpan(Number(m[1]), 0, 12); return atom(m, span.from, span.to, false); }],
  ];
  let seen = 0;
  for (const [source, build] of patterns) {
    const pattern = new RegExp(source, 'giu');
    let match: RegExpExecArray | null;
    while (seen < MAX_CANDIDATES && (match = pattern.exec(text))) {
      seen += 1;
      const built = build(match);
      if (built) atoms.push(built);
    }
  }
  return atoms;
}

/** Longest match wins where two atoms overlap (`November 2025` over the bare year inside it). */
function dropOverlaps(atoms: Atom[]): Atom[] {
  const kept: Atom[] = [];
  const byStrength = (a: Atom, b: Atom) => Number(Boolean(b.priority)) - Number(Boolean(a.priority)) || (b.end - b.start) - (a.end - a.start) || a.start - b.start;
  for (const candidate of [...atoms].sort(byStrength)) {
    if (!kept.some((other) => candidate.start < other.end && other.start < candidate.end)) kept.push(candidate);
  }
  return kept.sort((a, b) => a.start - b.start);
}

// ---------- phrases: atoms plus bound words and pairs ----------

function wordBefore(text: string, index: number): { word: string; start: number } | undefined {
  const from = Math.max(0, index - 40);
  const match = /(?<![\p{L}\p{N}_\-/])(\p{L}+)\s+$/u.exec(text.slice(from, index));
  return match ? { word: match[1].toLowerCase(), start: from + match.index } : undefined;
}

const normalize = (text: string) => text.replace(/\s+/g, ' ').toLowerCase();

function found(text: string, start: number, end: number, from: Date | null, to: Date | null, invalid: boolean): Found {
  const fromIso = toIso(from);
  const toIsoValue = toIso(to);
  const bad = invalid || (from !== null && fromIso === null) || (to !== null && toIsoValue === null) || (fromIso !== null && toIsoValue !== null && fromIso > toIsoValue);
  return { start, end, invalid: bad, text: normalize(text.slice(start, end)), ...(fromIso && !bad ? { from: fromIso } : {}), ...(toIsoValue && !bad ? { to: toIsoValue } : {}) };
}

/** AC-17: two bare months never come out reversed; the end follows the bare month rule, the start is the same year or the year before. */
function bareMonthPair(startMonth: number, endMonth: number, today: Date): { from: Date; to: Date } {
  const endYear = endMonth <= today.getUTCMonth() + 1 ? today.getUTCFullYear() : today.getUTCFullYear() - 1;
  const startYear = startMonth <= endMonth ? endYear : endYear - 1;
  return { from: utc(startYear, startMonth - 1, 1), to: utc(endYear, endMonth, 0) };
}

function findPhrases(text: string, today: Date): Found[] {
  const atoms = dropOverlaps(collectAtoms(text, today));
  const used = new Set<number>();
  const phrases: Found[] = [];
  const boundCapable = (item: Atom | undefined): item is Atom => Boolean(item) && !item!.rolling && !item!.invalid;
  atoms.forEach((current, index) => {
    if (used.has(index)) return;
    const before = wordBefore(text, current.start);
    const word = before?.word;
    if (boundCapable(current) && (word === 'between' || word === 'from')) {
      const next = atoms[index + 1];
      const gap = next ? text.slice(current.end, next.start) : '';
      if (word && current.bareMonth && next?.bareMonth && (word === 'between' ? /^\s+and\s+$/i : /^\s+(?:to|until)\s+$/i).test(gap)) {
        const span = bareMonthPair(current.bareMonth, next.bareMonth, today);
        used.add(index + 1);
        phrases.push(found(text, before!.start, next.end, span.from, span.to, false));
        return;
      }
      if (boundCapable(next) && (word === 'between' ? /^\s+and\s+$/i : /^\s+(?:to|until)\s+$/i).test(gap)) {
        used.add(index + 1);
        phrases.push(found(text, before!.start, next.end, current.from, next.to, false));
        return;
      }
    }
    if (boundCapable(current) && word && BOUND_WORDS.has(word)) {
      const [from, to] = word === 'since' ? [current.from, null]
        : word === 'after' ? [addDays(current.to!, 1), null]
        : word === 'before' ? [null, addDays(current.from!, -1)]
        : [null, current.to];
      phrases.push(found(text, before!.start, current.end, from, to, false));
      return;
    }
    if (current.selfCued || (word !== undefined && (PREPOSITIONS.has(word) || word === 'between'))) {
      phrases.push(found(text, current.start, current.end, current.from, current.to, current.invalid));
    }
  });
  return phrases;
}

// ---------- results ----------

function describeLabel(phrase: string, from?: string, to?: string): string {
  if (from && to && from === to && phrase === from) return phrase;
  if (from && to) return from === to ? `${phrase} (${from})` : `${phrase} (${from} to ${to})`;
  return from ? `${phrase} (from ${from})` : `${phrase} (up to ${to})`;
}

/** Cuts the phrases, and one preposition right before each, out of the question; tidies the leftovers. */
function cutPhrases(question: string, phrases: Found[]): string {
  let result = question;
  for (const phrase of [...phrases].sort((a, b) => b.start - a.start)) {
    const before = wordBefore(question, phrase.start);
    const start = before && PREPOSITIONS.has(before.word) ? before.start : phrase.start;
    result = `${result.slice(0, start)} ${result.slice(phrase.end)}`;
  }
  const tidy = result.replace(/\s+/g, ' ').replace(/\s+([,.;:!?])/g, '$1').replace(/([,;:])\s*([.?!])/g, '$2').replace(/^[\s,;:]+/, '').trim();
  return /[\p{L}\p{N}]/u.test(tidy) ? tidy : question;
}

/** Pure: reads English time phrases from a question. `today` is a real `YYYY-MM-DD`; no clock or timezone is used. */
export function parseQuestionRange(question: string, today: string): QuestionRangeResult {
  parseEventDate(today, 'today');
  const [year, month, day] = today.split('-').map(Number);
  const phrases = findPhrases(question, utc(year, month - 1, day));
  if (!phrases.length) return { search_text: question };

  const distinct = new Map<string, Found>();
  for (const phrase of phrases) {
    const key = phrase.invalid ? `invalid:${phrase.text}` : `${phrase.from ?? ''}|${phrase.to ?? ''}`;
    if (!distinct.has(key)) distinct.set(key, phrase);
  }
  if (distinct.size > 1) {
    const listed = [...new Set(phrases.map((phrase) => phrase.text))].slice(0, MAX_LISTED_PHRASES);
    return { question_range: { status: 'ambiguous', phrases: listed, today }, search_text: question };
  }
  const only = phrases[0];
  if (only.invalid) return { question_range: { status: 'invalid', phrase: only.text, today }, search_text: question };
  return {
    question_range: { status: 'applied', phrase: only.text, ...(only.from ? { from: only.from } : {}), ...(only.to ? { to: only.to } : {}), label: describeLabel(only.text, only.from, only.to), today },
    search_text: cutPhrases(question, phrases),
  };
}

export function describeEmptyQuestionRange(range: AppliedQuestionRange): string {
  return `No matching documents found for ${range.label}.`;
}
