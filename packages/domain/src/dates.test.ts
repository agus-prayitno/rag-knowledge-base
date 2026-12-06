import { describe, expect, it } from 'vitest';
import { describeEmptyRange, describeRange, formatDateLabel, parseDateKind, parseDateRange, parseEventDate } from './index.js';

describe('date rules', () => {
  it('accepts real days and rejects everything else', () => {
    expect(parseEventDate('2026-03-14', 'event_date')).toBe('2026-03-14');
    expect(parseEventDate('2024-02-29', 'event_date')).toBe('2024-02-29');
    for (const bad of ['2026-02-30', '2026-3-1', '2026-13-01', '0999-01-01', '', 20260314, null, '2026-03-14T00:00']) {
      expect(() => parseEventDate(bad, 'event_date')).toThrow();
    }
  });
  it('parses kinds', () => {
    expect(parseDateKind('closed')).toBe('closed');
    expect(parseDateKind(null)).toBeNull();
    expect(() => parseDateKind('resolved')).toThrow();
    expect(() => parseDateKind(undefined)).toThrow();
  });
  it('parses ranges with open ends and rejects bad ones', () => {
    expect(parseDateRange()).toBeUndefined();
    expect(parseDateRange(null, null)).toBeUndefined();
    expect(parseDateRange('2026-03-01')).toEqual({ from: '2026-03-01' });
    expect(parseDateRange(undefined, '2026-03-31')).toEqual({ to: '2026-03-31' });
    expect(parseDateRange('2026-03-01', '2026-03-01')).toEqual({ from: '2026-03-01', to: '2026-03-01' });
    expect(() => parseDateRange('')).toThrow();
    expect(() => parseDateRange(undefined, '2026-13-01')).toThrow();
    expect(() => parseDateRange('2026-04-01', '2026-03-01')).toThrow(/after/);
  });
  it('formats labels and ranges', () => {
    expect(formatDateLabel('2026-03-14', 'closed')).toBe('closed 2026-03-14');
    expect(formatDateLabel('2026-03-14', null)).toBe('2026-03-14');
    expect(describeRange({ from: '2026-03-01', to: '2026-03-31' })).toBe('2026-03-01 to 2026-03-31');
    expect(describeRange({ from: '2026-03-01' })).toBe('since 2026-03-01');
    expect(describeRange({ to: '2026-03-31' })).toBe('up to 2026-03-31');
    expect(describeEmptyRange({ from: '2026-03-01', to: '2026-03-31' })).toBe('No matching documents found between 2026-03-01 and 2026-03-31.');
    expect(describeEmptyRange({ from: '2026-03-01' })).toBe('No matching documents found since 2026-03-01.');
    expect(describeEmptyRange({ to: '2026-03-31' })).toBe('No matching documents found up to 2026-03-31.');
  });
});

describe('date boundaries', () => {
  it('accepts the first and last supported days and leap days that exist', () => {
    for (const ok of ['1000-01-01', '9999-12-31', '2000-02-29', '2024-02-29']) expect(parseEventDate(ok, 'd')).toBe(ok);
  });
  it('rejects days that do not exist, years out of range, and stray characters', () => {
    for (const bad of ['1900-02-29', '2026-04-31', '2026-00-10', '2026-01-00', '0001-01-01', ' 2026-03-14', '2026-03-14 ', '2026/03/14', '２０２６-03-14']) {
      expect(() => parseEventDate(bad, 'd')).toThrow();
    }
  });
  it('names the field in the message so callers know which input was wrong', () => {
    expect(() => parseEventDate('nope', 'date_from')).toThrow(/date_from/);
    expect(() => parseDateRange(undefined, 'nope')).toThrow(/date_to/);
  });
  it('treats kinds as case sensitive and rejects non strings other than null', () => {
    for (const bad of ['Closed', 'CLOSED', '', 1, undefined, {}]) expect(() => parseDateKind(bad)).toThrow();
  });
  it('orders range ends as plain strings and never reorders them for the caller', () => {
    expect(parseDateRange('2026-03-31', '2026-03-31')).toEqual({ from: '2026-03-31', to: '2026-03-31' });
    expect(() => parseDateRange('2026-03-31', '2026-03-30')).toThrow();
    expect(parseDateRange('1000-01-01', '9999-12-31')).toEqual({ from: '1000-01-01', to: '9999-12-31' });
  });
});

