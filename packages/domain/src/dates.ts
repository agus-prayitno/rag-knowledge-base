import { validationError } from './errors.js';
import type { DateKind } from './types.js';

export const DATE_KINDS = ['closed', 'occurred'] as const;
export interface DateRange { from?: string; to?: string }

/** Accepts only a real calendar day in strict `YYYY-MM-DD` form (years 1000 to 9999). No timezone is involved. */
export function parseEventDate(raw: unknown, field: string): string {
  if (typeof raw !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(raw)) throw validationError(`${field} must be a date in YYYY-MM-DD form`);
  const [year, month, day] = raw.split('-').map(Number);
  const parsed = new Date(Date.UTC(year, month - 1, day));
  if (year < 1000 || parsed.getUTCFullYear() !== year || parsed.getUTCMonth() !== month - 1 || parsed.getUTCDate() !== day) {
    throw validationError(`${field} must be a real calendar day between years 1000 and 9999`);
  }
  return raw;
}

export function parseDateKind(raw: unknown): DateKind | null {
  if (raw === null) return null;
  if (typeof raw === 'string' && (DATE_KINDS as readonly string[]).includes(raw)) return raw as DateKind;
  throw validationError('date_kind must be "closed", "occurred", or null');
}

/** An undefined or null end means no bound; returns undefined when both are absent. */
export function parseDateRange(from?: unknown, to?: unknown): DateRange | undefined {
  const start = from === undefined || from === null ? undefined : parseEventDate(from, 'date_from');
  const end = to === undefined || to === null ? undefined : parseEventDate(to, 'date_to');
  if (start === undefined && end === undefined) return undefined;
  if (start !== undefined && end !== undefined && start > end) throw validationError('date_from must not be after date_to');
  return { ...(start !== undefined ? { from: start } : {}), ...(end !== undefined ? { to: end } : {}) };
}

export function formatDateLabel(date: string, kind: DateKind | null | undefined): string {
  return kind ? `${kind} ${date}` : date;
}

export function describeRange(range: DateRange): string {
  if (range.from && range.to) return `${range.from} to ${range.to}`;
  return range.from ? `since ${range.from}` : `up to ${range.to}`;
}

export function describeEmptyRange(range: DateRange): string {
  if (range.from && range.to) return `No matching documents found between ${range.from} and ${range.to}.`;
  return `No matching documents found ${describeRange(range)}.`;
}
