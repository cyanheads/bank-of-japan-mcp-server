/** Native BOJ period conversion, including fiscal and exact daily boundaries. */
import { expect, it } from 'vitest';
import {
  dateWindow,
  parseFrequency,
  parsePeriod,
  periodDates,
  recordedPeriod,
} from '@/services/boj-period.js';

it.each([
  ['CY', '1849', '1849-01-01', '1849-12-31'],
  ['FY', '2025', '2025-04-01', '2026-03-31'],
  ['CH', '2025-H2', '2025-07-01', '2025-12-31'],
  ['FH', '2025-H1', '2025-04-01', '2025-09-30'],
  ['FH', '2025-H2', '2025-10-01', '2026-03-31'],
  ['Q', '2025-Q2', '2025-04-01', '2025-06-30'],
  ['M', '2024-02', '2024-02-01', '2024-02-29'],
  ['M', '2025-02', '2025-02-01', '2025-02-28'],
  ['W4', '2024-02-29', '2024-02-29', '2024-02-29'],
  ['D', '2024-03-01', '2024-03-01', '2024-03-01'],
])('expands %s %s to inclusive calendar dates', (frequency, period, period_start, period_end) => {
  expect(periodDates(frequency, period)).toEqual({ period_start, period_end });
});

it.each([
  ['ANNUAL', 2025, 'CY', '2025'],
  [' ANNUAL(MAR) ', 2025, 'FY', '2025'],
  ['SEMIANNUAL', 202502, 'CH', '2025-H2'],
  ['SEMIANNUAL(SEP)', 202501, 'FH', '2025-H1'],
  ['QUARTERLY', 202504, 'Q', '2025-Q4'],
  ['MONTHLY', 202507, 'M', '2025-07'],
  ['WEEKLY(THURSDAY)', 20240229, 'W4', '2024-02-29'],
  ['DAILY', 20240229, 'D', '2024-02-29'],
])('parses %s in its native calendar', (wire, date, frequency, expected) => {
  const native = parseFrequency(wire);
  expect(native).toBe(frequency);
  expect(parsePeriod(date, native)).toBe(expected);
  expect(recordedPeriod(String(date), native)).toEqual({ status: 'recorded', period: expected });
});

it('decodes unrecorded bounds and rejects invalid populated ones', () => {
  expect(recordedPeriod('', 'Q')).toEqual({ status: 'unrecorded', period: null });
  expect(recordedPeriod('000000', 'Q')).toEqual({ status: 'unrecorded', period: null });
  expect(recordedPeriod('202605', 'Q')).toEqual({
    status: 'invalid',
    period: null,
    cause: expect.any(RangeError),
  });
});

it('uses monthly daily request bounds while preserving exact day trimming', () => {
  expect(dateWindow('D', '2024-02-29', '2024-03-02')).toEqual({
    startDate: '202402',
    endDate: '202403',
    startPeriod: '2024-02-29',
    endPeriod: '2024-03-02',
  });
});

it('converts a calendar date in January to the preceding fiscal year and half', () => {
  expect(dateWindow('FH', '2025-10-01', '2026-01-01')).toEqual({
    startDate: '202502',
    endDate: '202502',
    startPeriod: '2025-H2',
    endPeriod: '2025-H2',
  });
});

it.each([
  ['2025-02-29', '2025-03-01'],
  ['2024-04-01', '2024-03-31'],
  ['1849', '2024'],
  ['2025-Q5', '2026'],
])('rejects invalid or reversed bounds %s to %s', (first, last) => {
  expect(() => dateWindow('D', first, last)).toThrow(
    expect.objectContaining({ data: { reason: 'invalid_period' } }),
  );
});

it('names the year range only when a well-formed bound falls outside it', () => {
  expect(() => dateWindow('D', '20261101')).toThrow('Invalid BOJ date bound 20261101.');
  expect(() => dateWindow('D', '20261101')).not.toThrow('1850');
  expect(() => dateWindow('D', '2051')).toThrow('outside the supported years 1850 to 2050');
});

it('uses calendar quarters and fiscal halves on both sides of a date window', () => {
  expect(dateWindow('Q', '2026-Q1', '2026-Q2')).toEqual({
    startDate: '202601',
    startPeriod: '2026-Q1',
    endDate: '202602',
    endPeriod: '2026-Q2',
  });
  expect(dateWindow('FH', '2026-H1', '2026-H2')).toEqual({
    startDate: '202601',
    startPeriod: '2026-H1',
    endDate: '202602',
    endPeriod: '2026-H2',
  });
});

it.each([
  ['Q', '2026-q1', '2026-q2', '202601', '202602', '2026-Q1', '2026-Q2'],
  ['FH', '2026-h1', '2026-h2', '202601', '202602', '2026-H1', '2026-H2'],
] as const)(
  'accepts lowercase bounds for %s',
  (frequency, start, end, startDate, endDate, startPeriod, endPeriod) => {
    expect(dateWindow(frequency, start, end)).toEqual({
      startDate,
      endDate,
      startPeriod,
      endPeriod,
    });
  },
);
