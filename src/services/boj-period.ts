/** src/services/boj-period.ts — BOJ frequency and native period conversion. */
import { validationError } from '@cyanheads/mcp-ts-core/errors';

const frequencies = {
  ANNUAL: 'CY',
  'ANNUAL(MAR)': 'FY',
  SEMIANNUAL: 'CH',
  'SEMIANNUAL(SEP)': 'FH',
  QUARTERLY: 'Q',
  MONTHLY: 'M',
  'WEEKLY(SUNDAY)': 'W0',
  'WEEKLY(MONDAY)': 'W1',
  'WEEKLY(TUESDAY)': 'W2',
  'WEEKLY(WEDNESDAY)': 'W3',
  'WEEKLY(THURSDAY)': 'W4',
  'WEEKLY(FRIDAY)': 'W5',
  'WEEKLY(SATURDAY)': 'W6',
  DAILY: 'D',
} as const;

export type NativeFrequency = (typeof frequencies)[keyof typeof frequencies];
export type BranchFrequency = NativeFrequency | 'W';

const byWireFrequency = new Map<string, NativeFrequency>(Object.entries(frequencies));

/** Look up the native code for an exact upstream frequency label, such as ANNUAL(MAR). */
export function wireFrequency(raw: string): NativeFrequency | undefined {
  return byWireFrequency.get(raw.trim().toUpperCase());
}

/** Convert an exact upstream frequency label to its native request identity. */
export function parseFrequency(raw: string): NativeFrequency {
  const frequency = wireFrequency(raw);
  if (!frequency) throw new RangeError(`Unknown BOJ frequency: ${raw}`);
  return frequency;
}

function padded(value: number): string {
  return String(value).padStart(2, '0');
}

function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

function validDay(year: number, month: number, day: number): boolean {
  return month >= 1 && month <= 12 && day >= 1 && day <= daysInMonth(year, month);
}

/** Decode a compact upstream period value, preserving its native calendar convention. */
export function parsePeriod(raw: string | number, frequency: NativeFrequency): string {
  const text = String(raw);
  const year = text.slice(0, 4);
  const slot = Number(text.slice(4, 6));
  if (/^\d{4}$/.test(text) && (frequency === 'CY' || frequency === 'FY')) return year;
  if (/^\d{6}$/.test(text)) {
    if (frequency === 'M' && slot >= 1 && slot <= 12) return `${year}-${padded(slot)}`;
    if (frequency === 'Q' && slot >= 1 && slot <= 4) return `${year}-Q${slot}`;
    if ((frequency === 'FH' || frequency === 'CH') && slot >= 1 && slot <= 2)
      return `${year}-H${slot}`;
  }
  if (/^\d{8}$/.test(text) && (frequency === 'D' || frequency.startsWith('W'))) {
    const day = Number(text.slice(6, 8));
    if (validDay(Number(year), slot, day)) return `${year}-${padded(slot)}-${padded(day)}`;
  }
  throw new RangeError(`Invalid BOJ ${frequency} period: ${text}`);
}

type RecordedPeriod =
  | { status: 'unrecorded'; period: null }
  | { status: 'recorded'; period: string }
  | { status: 'invalid'; period: null; cause: RangeError };

/** Decode a catalog bound and distinguish missing source values from unusable ones. */
export function recordedPeriod(raw: string, frequency: NativeFrequency): RecordedPeriod {
  if (!raw || /^0+$/.test(raw)) return { status: 'unrecorded', period: null };
  try {
    return { status: 'recorded', period: parsePeriod(raw, frequency) };
  } catch (cause) {
    if (!(cause instanceof RangeError)) throw cause;
    return { status: 'invalid', period: null, cause };
  }
}

const boundSyntax = /(\d{4})(?:-(?:(\d{2})(?:-(\d{2}))?|[Qq]([1-4])|[Hh]([1-2])))?/;
const boundMatcher = new RegExp(`^${boundSyntax.source}$`);

/** JSON Schema syntax for raw bounds, including the padding and blanks the tools normalize. */
export const dateBoundPattern = `^\\s*(?:${boundSyntax.source})?\\s*$`;

function calendarDay(value: string, frequency: string, end: boolean) {
  const match = boundMatcher.exec(value);
  if (!match) {
    throw validationError(`Invalid BOJ date bound ${value}.`, { reason: 'invalid_period' });
  }
  const year = Number(match[1]);
  const [, , monthText, dayText, quarter, half] = match;
  const fiscal = frequency === 'FY' || frequency === 'FH';
  let month = end ? 12 : 1;
  let calendarYear = year;
  if (monthText) month = Number(monthText);
  else if (quarter) month = (Number(quarter) - 1) * 3 + (end ? 3 : 1);
  else if (half) month = (Number(half) - 1) * 6 + (end ? 6 : 1);
  if (fiscal && !monthText && !quarter) {
    month += 3;
    if (month > 12) {
      month -= 12;
      calendarYear++;
    }
  }
  const day = dayText ? Number(dayText) : end ? daysInMonth(calendarYear, month) : 1;
  if (!validDay(calendarYear, month, day)) {
    throw validationError(`Invalid calendar date ${value}.`, { reason: 'invalid_period' });
  }
  const periodYear = fiscal && month < 4 ? calendarYear - 1 : calendarYear;
  const isoDay = `${calendarYear}-${padded(month)}-${padded(day)}`;
  return { year, periodYear, month, isoDay };
}

/** Inclusive dates for a decoded native BOJ period, independent of caller date limits. */
export function periodDates(frequency: string, period: string) {
  if (frequency === 'D' || frequency.startsWith('W')) {
    return { period_start: period, period_end: period };
  }
  return {
    period_start: calendarDay(period, frequency, false).isoDay,
    period_end: calendarDay(period, frequency, true).isoDay,
  };
}

function bound(value: string, frequency: BranchFrequency, end: boolean) {
  const { year, periodYear, month, isoDay } = calendarDay(value, frequency, end);
  if (year < 1850 || year > 2050) {
    throw validationError(`BOJ date bound ${value} is outside the supported years 1850 to 2050.`, {
      reason: 'invalid_period',
    });
  }
  if (periodYear < 1850 || periodYear > 2050) {
    throw validationError(`Date ${value} maps outside BOJ's supported ${frequency} years.`, {
      reason: 'invalid_period',
    });
  }
  let requestDate: string;
  switch (frequency) {
    case 'CY':
    case 'FY':
      requestDate = String(periodYear);
      break;
    case 'CH':
      requestDate = `${periodYear}${padded(month <= 6 ? 1 : 2)}`;
      break;
    case 'FH':
      requestDate = `${periodYear}${padded(month >= 4 && month <= 9 ? 1 : 2)}`;
      break;
    case 'Q':
      requestDate = `${periodYear}${padded(Math.ceil(month / 3))}`;
      break;
    default:
      requestDate = `${periodYear}${padded(month)}`;
  }
  const period =
    frequency === 'D' || frequency === 'W' || frequency.startsWith('W')
      ? isoDay
      : parsePeriod(requestDate, frequency);
  return { isoDay, requestDate, period };
}

/** Convert user bounds to upstream request dates and exact native-period trim bounds. */
export function dateWindow(frequency: BranchFrequency, start?: string, end?: string) {
  const first = start === undefined ? undefined : bound(start, frequency, false);
  const last = end === undefined ? undefined : bound(end, frequency, true);
  if (first && last && first.isoDay > last.isoDay) {
    throw validationError('The start date must be on or before the end date.', {
      reason: 'invalid_period',
    });
  }
  return {
    ...(first && { startDate: first.requestDate, startPeriod: first.period }),
    ...(last && { endDate: last.requestDate, endPeriod: last.period }),
  };
}
