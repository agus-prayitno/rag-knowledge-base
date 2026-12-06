import { describe, expect, it } from 'vitest';
import { parseDateRange, parseEventDate } from './dates.js';
import { describeEmptyQuestionRange, parseQuestionRange } from './question-range.js';

const TODAY = '2026-12-06'; // a Sunday

function applied(question: string, today = TODAY) {
  const { question_range: range } = parseQuestionRange(question, today);
  if (range?.status !== 'applied') throw new Error(`expected an applied range for "${question}", got ${JSON.stringify(range)}`);
  return range;
}
const rangeOf = (question: string, today = TODAY) => { const r = applied(question, today); return [r.from, r.to]; };

describe('parseQuestionRange: relative periods (AC-2)', () => {
  it.each([
    ['today', '2026-12-06', '2026-12-06'],
    ['yesterday', '2026-12-05', '2026-12-05'],
    ['this week', '2026-11-30', '2026-12-06'],
    ['last week', '2026-11-23', '2026-11-29'],
    ['this month', '2026-12-01', '2026-12-31'],
    ['last month', '2026-11-01', '2026-11-30'],
    ['this quarter', '2026-10-01', '2026-12-31'],
    ['last quarter', '2026-07-01', '2026-09-30'],
    ['this year', '2026-01-01', '2026-12-31'],
    ['last year', '2025-01-01', '2025-12-31'],
  ])('%s', (phrase, from, to) => {
    expect(rangeOf(`tickets ${phrase}`)).toEqual([from, to]);
  });

  it('keeps the labelled phrase, the date used, and the label shape', () => {
    expect(applied('tickets last month')).toEqual({ status: 'applied', phrase: 'last month', from: '2026-11-01', to: '2026-11-30', label: 'last month (2026-11-01 to 2026-11-30)', today: TODAY });
    expect(applied('yesterday?').label).toBe('yesterday (2026-12-05)');
  });
});

describe('parseQuestionRange: named months, years, quarters (AC-3)', () => {
  it.each([
    ['in November', '2026-11-01', '2026-11-30'],
    ['last November', '2026-11-01', '2026-11-30'],
    ['in December', '2026-12-01', '2026-12-31'],
    ['this December', '2026-12-01', '2026-12-31'],
    ['last December', '2025-12-01', '2025-12-31'],
    ['last March', '2026-03-01', '2026-03-31'],
    ['in March', '2026-03-01', '2026-03-31'],
    ['this January', '2026-01-01', '2026-01-31'],
    ['in Nov', '2026-11-01', '2026-11-30'],
    ['in sept', '2026-09-01', '2026-09-30'],
    ['November 2026', '2026-11-01', '2026-11-30'],
    ['November of 2025', '2025-11-01', '2025-11-30'],
    ['last November 2025', '2025-11-01', '2025-11-30'],
    ['Q3', '2026-07-01', '2026-09-30'],
    ['q4', '2026-10-01', '2026-12-31'],
    ['this Q3', '2026-07-01', '2026-09-30'],
    ['last Q3', '2026-07-01', '2026-09-30'],
    ['last Q4', '2025-10-01', '2025-12-31'],
    ['Q3 2025', '2025-07-01', '2025-09-30'],
    ['Q3 of 2025', '2025-07-01', '2025-09-30'],
    ['in 2025', '2025-01-01', '2025-12-31'],
  ])('%s', (phrase, from, to) => {
    expect(rangeOf(`tickets ${phrase}`)).toEqual([from, to]);
  });
});

describe('parseQuestionRange: false positives (AC-4, AC-1)', () => {
  it.each([
    'you may deploy it',
    'march the ticket forward',
    'changes to march',
    'tickets and may',
    'RMG-2025 status',
    'show Dec-2025',
    'the Mar_report file',
    'status of RMG-Q3',
    'RMG-2026-11-26 closed',
    'since 1500 deploys',
    'last 2025 tickets',
    'in 9999',
    'what happened on November 26',
    'tickets on Nov 5, 2026',
    'top 5 tickets',
    'last 3 deployments',
    'last 0 days',
    'during 2026-02-30',
    'tell me about deployments',
  ])('gives no range for "%s"', (question) => {
    expect(parseQuestionRange(question, TODAY)).toEqual({ search_text: question });
  });

  it('reads a year only after a cue word and inside 1990 to 2100', () => {
    expect(rangeOf('tickets for 2000')).toEqual(['2000-01-01', '2000-12-31']);
    expect(rangeOf('tickets in 2100')).toEqual(['2100-01-01', '2100-12-31']);
    expect(parseQuestionRange('tickets in 2101', TODAY).question_range).toBeUndefined();
  });

  it('reads possessive forms', () => {
    expect(applied("last week's deploys").phrase).toBe('last week');
  });
});

describe('parseQuestionRange: rolling windows (AC-5)', () => {
  it.each([
    ['past 7 days', '2026-11-30', '2026-12-06'],
    ['last 7 days', '2026-11-30', '2026-12-06'],
    ['last 2 weeks', '2026-11-23', '2026-12-06'],
    ['last 3 months', '2026-09-07', '2026-12-06'],
    ['past year', '2025-12-07', '2026-12-06'],
    ['past day', '2026-12-06', '2026-12-06'],
    ['last one week', '2026-11-30', '2026-12-06'],
    ['last 2 week', '2026-11-23', '2026-12-06'],
    ['last 1 months', '2026-11-07', '2026-12-06'],
    ['last twelve months', '2025-12-07', '2026-12-06'],
  ])('%s', (phrase, from, to) => {
    expect(rangeOf(`tickets ${phrase}`)).toEqual([from, to]);
  });

  it('clamps month steps to a shorter month', () => {
    expect(rangeOf('last 1 month', '2026-03-31')).toEqual(['2026-03-01', '2026-03-31']);
    expect(rangeOf('last 1 month', '2026-03-31')).toEqual(['2026-03-01', '2026-03-31']);
  });

  it('is invalid when the start leaves the valid years', () => {
    expect(parseQuestionRange('last 999 years', '1500-01-01').question_range).toEqual({ status: 'invalid', phrase: 'last 999 years', today: '1500-01-01' });
  });

  it('reads past week as rolling and last week as the calendar week', () => {
    expect(rangeOf('past week')).toEqual(['2026-11-30', '2026-12-06']);
    expect(rangeOf('last week')).toEqual(['2026-11-23', '2026-11-29']);
  });
});

describe('parseQuestionRange: explicit dates and bounds (AC-6)', () => {
  it.each([
    ['on 2026-11-26', '2026-11-26', '2026-11-26'],
    ['since October', '2026-10-01', undefined],
    ['after October', '2026-11-01', undefined],
    ['before 2026-11-15', undefined, '2026-11-14'],
    ['before November', undefined, '2026-10-31'],
    ['until November', undefined, '2026-11-30'],
    ['till 2026-11-15', undefined, '2026-11-15'],
    ['through last month', undefined, '2026-11-30'],
    ['between 2026-10-01 and November', '2026-10-01', '2026-11-30'],
    ['from October to November', '2026-10-01', '2026-11-30'],
    ['from October until Q4', '2026-10-01', '2026-12-31'],
    ['since 2025', '2025-01-01', undefined],
  ])('%s', (phrase, from, to) => {
    expect(rangeOf(`tickets ${phrase}`)).toEqual([from, to]);
  });

  it('labels each bound kind', () => {
    expect(applied('since October').label).toBe('since october (from 2026-10-01)');
    expect(applied('before 2026-11-15').label).toBe('before 2026-11-15 (up to 2026-11-14)');
    expect(applied('on 2026-11-26').label).toBe('2026-11-26');
    expect(applied('between 2026-10-01 and 2026-10-05').label).toBe('between 2026-10-01 and 2026-10-05 (2026-10-01 to 2026-10-05)');
  });

  it('does not combine a bound word with a rolling window', () => {
    expect(applied('since last 3 days').phrase).toBe('last 3 days');
  });

  it('does not read a bare from X', () => {
    expect(parseQuestionRange('tickets from October', TODAY).question_range).toBeUndefined();
  });

  it('is invalid for a reversed pair or a bound outside the valid years', () => {
    expect(parseQuestionRange('between December 2026 and October 2026', TODAY).question_range).toEqual({ status: 'invalid', phrase: 'between december 2026 and october 2026', today: TODAY });
    expect(parseQuestionRange('after 9999-12-31', TODAY).question_range?.status).toBe('invalid');
    expect(parseQuestionRange('before 1000-01-01', TODAY).question_range?.status).toBe('invalid');
  });
});

describe('parseQuestionRange: boundaries (AC-7)', () => {
  it('rolls over the year and the quarter', () => {
    expect(rangeOf('last month', '2027-01-15')).toEqual(['2026-12-01', '2026-12-31']);
    expect(rangeOf('last quarter', '2027-02-10')).toEqual(['2026-10-01', '2026-12-31']);
    expect(rangeOf('last year', '2027-01-01')).toEqual(['2026-01-01', '2026-12-31']);
  });
  it('uses ISO weeks that start on Monday', () => {
    expect(rangeOf('last week', '2026-11-30')).toEqual(['2026-11-23', '2026-11-29']); // a Monday
    expect(rangeOf('this week', '2026-11-30')).toEqual(['2026-11-30', '2026-12-06']);
  });
  it('ends a leap February on the 29th', () => {
    expect(rangeOf('this month', '2028-02-10')).toEqual(['2028-02-01', '2028-02-29']);
  });
  it('rejects a today that is not a real day', () => {
    expect(() => parseQuestionRange('last month', '2026-02-30')).toThrow('today');
  });
});

describe('parseQuestionRange: ambiguous and invalid (AC-9)', () => {
  it('applies no range for two different phrases and lists them in order', () => {
    const result = parseQuestionRange('tickets in October and last week', TODAY);
    expect(result.question_range).toEqual({ status: 'ambiguous', phrases: ['october', 'last week'], today: TODAY });
    expect(result.search_text).toBe('tickets in October and last week');
  });
  it('treats a repeated phrase, or two phrases with one range, as one', () => {
    expect(applied('last month tickets, I said last month').phrase).toBe('last month');
    expect(rangeOf('in November and last month')).toEqual(['2026-11-01', '2026-11-30']);
  });
  it('treats before X and after Y as two phrases', () => {
    expect(parseQuestionRange('before October and after November', TODAY).question_range?.status).toBe('ambiguous');
  });
  it('lists at most five phrases', () => {
    const question = 'a yesterday b today c this week d last week e this month f last month g this year';
    const range = parseQuestionRange(question, TODAY).question_range;
    expect(range?.status === 'ambiguous' && range.phrases).toHaveLength(5);
  });
});

describe('parseQuestionRange: embedded text (AC-10)', () => {
  it('cuts the phrase and a preposition before it', () => {
    expect(parseQuestionRange('tell me all Jira tickets start with RMG on last month', TODAY).search_text).toBe('tell me all Jira tickets start with RMG');
    expect(parseQuestionRange('please Jira ticket of deployment for ekyc issue during last November', TODAY).search_text).toBe('please Jira ticket of deployment for ekyc issue');
  });
  it('tidies punctuation and keeps the original case', () => {
    expect(parseQuestionRange('RMG tickets, last month?', TODAY).search_text).toBe('RMG tickets?');
    expect(parseQuestionRange('RMG Tickets on last month?', TODAY).search_text).toBe('RMG Tickets?');
  });
  it('cuts every copy of a repeated phrase', () => {
    expect(parseQuestionRange('last month tickets, I said last month', TODAY).search_text).toBe('tickets, I said');
  });
  it('keeps the full question when nothing is left', () => {
    expect(parseQuestionRange('last month', TODAY).search_text).toBe('last month');
    expect(parseQuestionRange('in last month?', TODAY).search_text).toBe('in last month?');
  });
  it('treats unusual whitespace like a space', () => {
    expect(applied('tickets last  \nmonth').phrase).toBe('last month');
  });
});

describe('parseQuestionRange: limits', () => {
  it('stays fast on a long question full of candidates', () => {
    const question = `${'may in may '.repeat(1800)}last month`;
    const started = performance.now();
    parseQuestionRange(question, TODAY);
    expect(performance.now() - started).toBeLessThan(500);
  });
});

describe('describeEmptyQuestionRange', () => {
  it('names the label', () => {
    expect(describeEmptyQuestionRange(applied('last month'))).toBe('No matching documents found for last month (2026-11-01 to 2026-11-30).');
  });
});

// ---------- an independent calendar oracle (epoch day numbers, no Date month math) ----------

const DAY_MS = 86_400_000;
const isoOfDay = (dayNumber: number) => new Date(dayNumber * DAY_MS).toISOString().slice(0, 10);
const dayOfIso = (iso: string) => Date.parse(`${iso}T00:00:00Z`) / DAY_MS;
const isLeap = (year: number) => (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
const daysIn = (year: number, month: number) => [31, isLeap(year) ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1];
const pad = (n: number) => String(n).padStart(2, '0');
const everyDay = (from: string, to: string) => { const days: string[] = []; for (let d = dayOfIso(from); d <= dayOfIso(to); d += 1) days.push(isoOfDay(d)); return days; };

describe('parseQuestionRange: calendar sweep against an independent oracle (AC-2, AC-7)', () => {
  const days = everyDay('2024-01-01', '2028-12-31'); // includes leap years and every month end

  it('last month, this month, last year, this year', () => {
    for (const today of days) {
      const [y, m] = today.split('-').map(Number);
      const [py, pm] = m === 1 ? [y - 1, 12] : [y, m - 1];
      expect(rangeOf('last month', today), today).toEqual([`${py}-${pad(pm)}-01`, `${py}-${pad(pm)}-${pad(daysIn(py, pm))}`]);
      expect(rangeOf('this month', today), today).toEqual([`${y}-${pad(m)}-01`, `${y}-${pad(m)}-${pad(daysIn(y, m))}`]);
      expect(rangeOf('last year', today), today).toEqual([`${y - 1}-01-01`, `${y - 1}-12-31`]);
      expect(rangeOf('this year', today), today).toEqual([`${y}-01-01`, `${y}-12-31`]);
    }
  });

  it('this week and last week are Monday to Sunday', () => {
    for (const today of days) {
      const monday = dayOfIso(today) - ((dayOfIso(today) + 3) % 7); // 1970-01-01 was a Thursday
      expect(rangeOf('this week', today), today).toEqual([isoOfDay(monday), isoOfDay(monday + 6)]);
      expect(rangeOf('last week', today), today).toEqual([isoOfDay(monday - 7), isoOfDay(monday - 1)]);
    }
  });

  it('this quarter and last quarter cover three whole months', () => {
    for (const today of days) {
      const [y, m] = today.split('-').map(Number);
      const q = Math.floor((m - 1) / 3);
      const [ly, lq] = q === 0 ? [y - 1, 3] : [y, q - 1];
      expect(rangeOf('this quarter', today), today).toEqual([`${y}-${pad(q * 3 + 1)}-01`, `${y}-${pad(q * 3 + 3)}-${pad(daysIn(y, q * 3 + 3))}`]);
      expect(rangeOf('last quarter', today), today).toEqual([`${ly}-${pad(lq * 3 + 1)}-01`, `${ly}-${pad(lq * 3 + 3)}-${pad(daysIn(ly, lq * 3 + 3))}`]);
    }
  });

  it('rolling windows include today and span exactly N days', () => {
    for (const today of days) {
      expect(rangeOf('last 7 days', today), today).toEqual([isoOfDay(dayOfIso(today) - 6), today]);
      expect(rangeOf('last 2 weeks', today), today).toEqual([isoOfDay(dayOfIso(today) - 13), today]);
      expect(rangeOf('yesterday', today), today).toEqual([isoOfDay(dayOfIso(today) - 1), isoOfDay(dayOfIso(today) - 1)]);
    }
  });

  it('a month name with no year is never in the future, and last <month> is always strictly before this month', () => {
    const names = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];
    for (const today of everyDay('2026-01-01', '2026-12-31').filter((_d, i) => i % 5 === 0)) {
      const [y, m] = today.split('-').map(Number);
      names.forEach((name, index) => {
        const n = index + 1;
        const [bareYear] = rangeOf(`in ${name}`, today)[0]!.split('-').map(Number);
        expect(bareYear, `${name} on ${today}`).toBe(n <= m ? y : y - 1);
        const [lastYear] = rangeOf(`last ${name}`, today)[0]!.split('-').map(Number);
        expect(lastYear, `last ${name} on ${today}`).toBe(n < m ? y : y - 1);
      });
    }
  });
});

describe('parseQuestionRange: invariants for every phrase on many days (spec key invariants)', () => {
  const phrases = [
    'today', 'yesterday', 'this week', 'last week', 'this month', 'last month', 'this quarter', 'last quarter', 'this year', 'last year',
    'last 7 days', 'last 3 months', 'past year', 'past week', 'in november', 'last november', 'this december', 'in feb', 'q3', 'last q4', 'q2 2025',
    'in 2025', 'since october', 'after october', 'before 2026-11-15', 'until last month', 'through this year',
    'between october 2025 and march 2026', 'from january 2025 to march 2025', 'between 2023-01-01 and last month', 'on 2026-02-28',
    '3 days ago', '2 weeks ago', '3 months ago', '2 quarters ago', '2 years ago', 'a year ago', 'since 2 years ago', 'before 3 months ago',
    'between october and december', 'between december and february', 'from january to march', 'between march and march', 'between november and october',
  ];
  it('always yields real days, from <= to, a label, and a range that parseDateRange accepts', () => {
    for (const today of everyDay('2024-01-01', '2028-12-31').filter((_d, i) => i % 3 === 0)) {
      for (const phrase of phrases) {
        const range = parseQuestionRange(`tickets ${phrase}`, today).question_range;
        expect(range?.status, `${phrase} on ${today}`).toBe('applied');
        if (range?.status !== 'applied') continue;
        for (const end of [range.from, range.to]) if (end !== undefined) expect(() => parseEventDate(end, 'x'), `${phrase} on ${today}`).not.toThrow();
        expect(range.from !== undefined || range.to !== undefined).toBe(true);
        expect(() => parseDateRange(range.from, range.to), `${phrase} on ${today}`).not.toThrow();
        expect(range.label.startsWith(range.phrase)).toBe(true);
        expect(range.today).toBe(today);
      }
    }
  });
});

describe('parseQuestionRange: more grammar edges', () => {
  it('combines a bound word with a calendar period or year', () => {
    expect(rangeOf('before last month')).toEqual([undefined, '2026-10-31']);
    expect(rangeOf('since last year')).toEqual(['2025-01-01', undefined]);
    expect(rangeOf('until this quarter')).toEqual([undefined, '2026-12-31']);
    expect(rangeOf('after 2026-11-30')).toEqual(['2026-12-01', undefined]);
    expect(rangeOf('through Q3')).toEqual([undefined, '2026-09-30']);
  });

  it('reads number words and refuses numbers outside 1 to 999', () => {
    expect(rangeOf('last three days')).toEqual(['2026-12-04', '2026-12-06']);
    expect(parseQuestionRange('last 1000 days', TODAY).question_range).toBeUndefined();
    expect(parseQuestionRange('last thirteen days', TODAY).question_range).toBeUndefined();
    expect(parseQuestionRange('last 3 hours', TODAY).question_range).toBeUndefined();
    expect(parseQuestionRange('tomorrow', TODAY).question_range).toBeUndefined();
  });

  it('reads a bare between with a month but never a month followed by a day, even with last or this', () => {
    expect(rangeOf('tickets between October')).toEqual(['2026-10-01', '2026-10-31']);
    expect(parseQuestionRange('last November 26', TODAY).question_range).toBeUndefined();
    expect(parseQuestionRange('this Dec 5', TODAY).question_range).toBeUndefined();
  });

  it('keeps ticket IDs and partial dates out', () => {
    expect(parseQuestionRange('in 2025-11', TODAY).question_range).toBeUndefined();
    expect(parseQuestionRange('in 2026/11/26', TODAY).question_range).toBeUndefined();
    expect(parseQuestionRange('RMG-2026-11-26 and RMG-1', TODAY).question_range).toBeUndefined();
    expect(parseQuestionRange('last-month report', TODAY).question_range).toBeUndefined();
  });

  it('returns an empty question as is', () => {
    expect(parseQuestionRange('', TODAY)).toEqual({ search_text: '' });
    expect(parseQuestionRange('   ', TODAY)).toEqual({ search_text: '   ' });
  });

  it('cuts at the right place when upper case letters change length when lowercased', () => {
    const result = parseQuestionRange('İSTANBUL TICKETS ON LAST MONTH', TODAY);
    expect(result.question_range).toMatchObject({ status: 'applied', phrase: 'last month' });
    expect(result.search_text).toBe('İSTANBUL TICKETS');
  });

  it('works across line breaks and still lists only the first five phrases when many differ', () => {
    expect(parseQuestionRange('RMG tickets\non\nlast month\nplease', TODAY).search_text).toBe('RMG tickets please');
    const many = 'yesterday today last week this week last month this month last year this year';
    const range = parseQuestionRange(many, TODAY).question_range;
    expect(range?.status === 'ambiguous' && range.phrases).toEqual(['yesterday', 'today', 'last week', 'this week', 'last month']);
  });

  it('stops after twenty candidate matches without failing or slowing down', () => {
    const result = parseQuestionRange('in may '.repeat(40), TODAY);
    expect(result.question_range).toMatchObject({ status: 'applied', from: '2026-05-01', to: '2026-05-31' });
  });

  it('reads a phrase at the very start and end of the text', () => {
    expect(parseQuestionRange('last month: RMG tickets', TODAY).search_text).toBe('RMG tickets');
    expect(parseQuestionRange('RMG tickets last month.', TODAY).search_text).toBe('RMG tickets.');
  });
});

describe('parseQuestionRange: a month pair with no years (AC-17)', () => {
  const rangeFor = (question: string, today: string) => {
    const r = parseQuestionRange(question, today).question_range;
    return r?.status === 'applied' ? [r.from, r.to] : r?.status;
  };
  it.each([
    ['between October and December', '2026-12-06', ['2026-10-01', '2026-12-31']],
    ['between October and December', '2026-11-15', ['2025-10-01', '2025-12-31']],
    ['from January to March', '2026-02-10', ['2025-01-01', '2025-03-31']],
    ['from January to March', '2026-12-06', ['2026-01-01', '2026-03-31']],
    ['between December and February', '2026-12-06', ['2025-12-01', '2026-02-28']],
    ['between December and October', '2026-12-06', ['2025-12-01', '2026-10-31']],
    ['between March and March', '2026-12-06', ['2026-03-01', '2026-03-31']],
    ['from sept until nov', '2026-12-06', ['2026-09-01', '2026-11-30']],
  ])('%s on %s', (question, today, expected) => {
    expect(rangeFor(question, today)).toEqual(expected);
  });
  it('keeps the independent rules when an end has a year, a modifier, or a date', () => {
    expect(rangeFor('between October 2026 and March', '2026-12-06')).toBe('invalid');
    expect(rangeFor('between October and March 2027', '2026-12-06')).toEqual(['2026-10-01', '2027-03-31']);
  });
});

describe('parseQuestionRange: N units ago (AC-16)', () => {
  const TODAY_AGO = '2026-12-06';
  const rangeFor = (question: string, today = TODAY_AGO) => {
    const r = parseQuestionRange(question, today).question_range;
    return r?.status === 'applied' ? [r.from, r.to] : r?.status;
  };
  it.each([
    ['3 days ago', ['2026-12-03', '2026-12-03']],
    ['2 weeks ago', ['2026-11-16', '2026-11-22']],
    ['3 months ago', ['2026-09-01', '2026-09-30']],
    ['2 quarters ago', ['2026-04-01', '2026-06-30']],
    ['2 years ago', ['2024-01-01', '2024-12-31']],
    ['a year ago', ['2025-01-01', '2025-12-31']],
    ['an month ago', ['2026-11-01', '2026-11-30']],
    ['two months ago', ['2026-10-01', '2026-10-31']],
    ['1 day ago', ['2026-12-05', '2026-12-05']],
    ['1 week ago', ['2026-11-23', '2026-11-29']],
    ['1 month ago', ['2026-11-01', '2026-11-30']],
    ['1 year ago', ['2025-01-01', '2025-12-31']],
    ['since 2 years ago', ['2024-01-01', undefined]],
    ['before 3 months ago', [undefined, '2026-08-31']],
    ['between 2 years ago and last year', ['2024-01-01', '2025-12-31']],
    ['last 2 years ago', ['2024-01-01', '2024-12-31']],
    ['past 3 days ago', ['2026-12-03', '2026-12-03']],
  ])('%s', (question, expected) => {
    expect(rangeFor(question)).toEqual(expected);
  });
  it('crosses year boundaries', () => {
    expect(rangeFor('3 months ago', '2026-01-15')).toEqual(['2025-10-01', '2025-10-31']);
    expect(rangeFor('2 quarters ago', '2026-02-10')).toEqual(['2025-07-01', '2025-09-30']);
  });
  it.each(['0 days ago', '1000 days ago', '5 hours ago', 'Q&A year ago', 'Plan.a day ago', 'RMG-3 days ago', '2 years and 3 months ago', '2 to 3 years ago', 'between 3 months and 2 months ago'])('gives no range for %s', (question) => {
    expect(parseQuestionRange(question, TODAY_AGO).question_range).toBeUndefined();
  });
  it('treats a period before year 1000 as invalid', () => {
    expect(rangeFor('999 years ago', '1500-06-15')).toBe('invalid');
  });
  it('calls two different phrases ambiguous and groups equal ranges', () => {
    expect(rangeFor('2 years ago or last month')).toBe('ambiguous');
    expect(rangeFor('1 day ago and yesterday')).toEqual(['2026-12-05', '2026-12-05']);
  });
  it('cuts the phrase and its preposition, and labels it', () => {
    const result = parseQuestionRange('Jira ticket for deployment 2 years ago', TODAY_AGO);
    expect(result.search_text).toBe('Jira ticket for deployment');
    expect(result.question_range).toMatchObject({ status: 'applied', label: '2 years ago (2024-01-01 to 2024-12-31)' });
    expect(parseQuestionRange('A Year Ago tickets', TODAY_AGO).question_range).toMatchObject({ phrase: 'a year ago' });
  });
});

describe('parseQuestionRange: N units ago and bare month pairs, more edges (AC-16, AC-17)', () => {
  const span = (question: string, today: string) => { const r = parseQuestionRange(question, today).question_range; return r?.status === 'applied' ? [r.from, r.to] : r?.status; };

  it('AC-16: a week back follows the ISO week on a Monday and on a Sunday', () => {
    expect(span('1 week ago', '2026-11-30')).toEqual(['2026-11-23', '2026-11-29']); // Monday
    expect(span('1 week ago', '2026-12-06')).toEqual(['2026-11-23', '2026-11-29']); // Sunday of the next week
    expect(span('1 week ago', '2026-12-07')).toEqual(['2026-11-30', '2026-12-06']);
  });
  it('AC-16: days, months and years cross month ends and leap days', () => {
    expect(span('1 day ago', '2024-03-01')).toEqual(['2024-02-29', '2024-02-29']);
    expect(span('1 month ago', '2026-03-31')).toEqual(['2026-02-01', '2026-02-28']);
    expect(span('2 years ago', '2026-02-28')).toEqual(['2024-01-01', '2024-12-31']);
    expect(span('4 quarters ago', '2026-12-06')).toEqual(['2025-10-01', '2025-12-31']);
  });
  it('AC-16: gives the same range as the matching named phrase', () => {
    for (const [ago, named] of [['1 day ago', 'yesterday'], ['1 week ago', 'last week'], ['1 month ago', 'last month'], ['1 year ago', 'last year'], ['1 quarter ago', 'last quarter']]) {
      for (const today of ['2026-12-06', '2027-01-01', '2024-03-01']) expect(span(ago, today), `${ago} on ${today}`).toEqual(span(named, today));
    }
  });
  it('AC-16: reads number words, case and extra spaces, and a quote before a or an', () => {
    expect(span('TWELVE  Months   AGO', '2026-12-06')).toEqual(['2025-12-01', '2025-12-31']);
    expect(span('"a year ago" tickets', '2026-12-06')).toEqual(['2025-01-01', '2025-12-31']);
    expect(span('(an hour ago) or a day ago', '2026-12-06')).toEqual(['2026-12-05', '2026-12-05']);
  });
  it('AC-16: an identifier next to the phrase is not a phrase', () => {
    for (const question of ['RMG-2 years ago', '2 years ago_x', 'x2 years ago', '2 years ago/old']) expect(parseQuestionRange(question, TODAY).question_range, question).toBeUndefined();
  });
  it('AC-16: compound forms and a comma list never filter', () => {
    for (const question of ['2 years or 3 months ago', '3 weeks, 2 months ago', 'between 2 and 3 months ago']) expect(parseQuestionRange(question, TODAY).question_range, question).toBeUndefined();
  });
  it('AC-16: a plain comma before the phrase still reads it', () => {
    expect(span('RMG tickets, 2 years ago', TODAY)).toEqual(['2024-01-01', '2024-12-31']);
  });
  it('AC-17: both bare ends are needed; a modifier, year or quarter keeps the independent rules', () => {
    expect(span('between last October and December', TODAY)).toEqual(['2026-10-01', '2026-12-31']);
    expect(span('between Q4 and March', TODAY)).toBe('invalid');
    expect(span('between October and last March', TODAY)).toBe('invalid');
  });
  it('AC-17: a pair is never longer than twelve months and never reversed on any day', () => {
    for (const today of everyDay('2025-01-01', '2026-12-31').filter((_d, i) => i % 4 === 0)) {
      for (const pair of ['between january and december', 'between november and october', 'from sep to sept', 'from december until january']) {
        const r = parseQuestionRange(pair, today).question_range;
        expect(r?.status, `${pair} on ${today}`).toBe('applied');
        if (r?.status !== 'applied') continue;
        expect(r.from! <= r.to!, `${pair} on ${today}`).toBe(true);
        expect(dayOfIso(r.to!) - dayOfIso(r.from!), `${pair} on ${today}`).toBeLessThanOrEqual(366);
        expect(r.to! <= today.slice(0, 8) + '99', `${pair} on ${today}`).toBe(true);
      }
    }
  });
});
