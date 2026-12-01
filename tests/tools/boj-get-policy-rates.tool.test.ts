/** Realized-rate summaries and basic-rate change pagination at the tool boundary. */
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { bojGetPolicyRates } from '@/mcp-server/tools/definitions/boj-get-policy-rates.tool.js';
import { bojListReference } from '@/mcp-server/tools/definitions/boj-list-reference.tool.js';
import { dataResponse, dataRow, expectToolError, resultPayload } from '../helpers/boj-fixtures.js';

let monotonic = 0;
const shortHistory = () =>
  dataRow(
    'MADR1Z@D',
    'DAILY',
    [20260101, 20260102, 20260103, 20260104, 20260105, 20260106, 20260107],
    [0.25, 0.25, null, 0.5, 0.5, 0.75, null],
  );
let basic = shortHistory();
let noData = false;
let pre2010Basic: ReturnType<typeof dataRow> | undefined;
let dailyPageTwo: ReturnType<typeof dataRow>[];
const requests: URL[] = [];

beforeEach(() => {
  monotonic += 61_000;
  basic = shortHistory();
  noData = false;
  pre2010Basic = undefined;
  dailyPageTwo = [
    dataRow('STRDCLUCONH', 'DAILY', [20260728, 20260729], [0.51, null]),
    dataRow('STRDCLUCONL', 'DAILY', [20260729, 20260730], [0.2, null]),
  ];
  requests.length = 0;
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-11-30T00:00:00Z'));
  vi.spyOn(performance, 'now').mockImplementation(() => monotonic);
  vi.stubGlobal(
    'fetch',
    vi.fn((url: URL) => {
      requests.push(url);
      monotonic += 2_000;
      switch (url.searchParams.get('db')) {
        case 'FM01':
          if (url.searchParams.get('startDate')) {
            return dataResponse(
              url,
              [
                dataRow('STRDCLUCON', 'DAILY', [20261030], [null]),
                dataRow('STRDCLUCONH', 'DAILY', [20261030], [null]),
                dataRow('STRDCLUCONL', 'DAILY', [20261030], [null]),
              ],
              { MESSAGEID: 'M181030I' },
            );
          }
          if (url.searchParams.get('startPosition') === '2') {
            return dataResponse(url, dailyPageTwo);
          }
          return dataResponse(url, [dataRow('STRDCLUCON', 'DAILY', [20260730], [0.4])], {
            NEXTPOSITION: 2,
          });
        case 'FM02':
          return dataResponse(url, [
            dataRow('STRACLUCON', 'MONTHLY', [202609, 202610], [0.35, null]),
          ]);
        case 'IR01':
          if (url.searchParams.get('endDate') === '200912') {
            return pre2010Basic
              ? dataResponse(url, [pre2010Basic])
              : dataResponse(
                  url,
                  [
                    {
                      ...dataRow('MADR1Z@D', 'DAILY', [null], [null]),
                      LAST_UPDATE: basic.LAST_UPDATE,
                    },
                  ],
                  {
                    MESSAGEID: 'M181030I',
                  },
                );
          }
          return dataResponse(url, [basic], noData ? { MESSAGEID: 'M181030I' } : {});
        default:
          throw new Error('Unexpected policy fixture request');
      }
    }),
  );
});

it.each([
  ['repeats the average', ['STRDCLUCON', 'STRDCLUCONL']],
  ['omits the high', ['STRDCLUCONL']],
  ['reverses the expected series', ['STRDCLUCONL', 'STRDCLUCONH']],
])('rejects a continuation that %s', async (_scenario, codes) => {
  dailyPageTwo = codes.map((code) => dataRow(code, 'DAILY', [20260730], [0.4]));
  const result = await runToolContract(bojGetPolicyRates, {});
  expectToolError(result, 'invalid_upstream_response');
});

it('carries the last non-null basic rate across daily history partitions', async () => {
  pre2010Basic = dataRow('MADR1Z@D', 'DAILY', [20091230, 20091231], [0.25, null]);
  basic = dataRow('MADR1Z@D', 'DAILY', [20100101, 20100102, 20100103], [0.25, 0.5, null]);
  expect(await read({})).toMatchObject({
    baseline: { date: '2009-12-30', value: 0.25 },
    changes: [{ date: '2010-01-02', value: 0.5 }],
    total: 1,
    has_more: false,
    next_cursor: null,
    rates: expect.arrayContaining([
      expect.objectContaining({ code: 'MADR1Z@D', date: '2010-01-02', value: 0.5 }),
    ]),
  });
  expect(
    requests
      .filter((url) => url.searchParams.get('db') === 'IR01')
      .map((url) => [url.searchParams.get('startDate'), url.searchParams.get('endDate')]),
  ).toEqual([
    ['185001', '200912'],
    ['201001', '205012'],
  ]);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const read = async (input: Parameters<typeof runToolContract<typeof bojGetPolicyRates>>[1]) =>
  resultPayload(await runToolContract(bojGetPolicyRates, input), bojGetPolicyRates.output.parse);

it('preserves the entries for non-policy reference topics', async () => {
  const reference = resultPayload(
    await runToolContract(bojListReference, { topic: 'frequencies', limit: 1 }),
    bojListReference.output.parse,
  );
  expect(reference.entries).toEqual([{ code: 'CY', name: 'Calendar year', format: 'YYYY' }]);
});

it('returns the same qualified identifiers on policy rows and paged reference entries', async () => {
  const expected = [
    "FM01'STRDCLUCON",
    "FM01'STRDCLUCONH",
    "FM01'STRDCLUCONL",
    "FM02'STRACLUCON",
    "IR01'MADR1Z@D",
  ];
  const rates = await read({ limit: 1 });
  const reference = async (cursor?: string) =>
    resultPayload(
      await runToolContract(bojListReference, { topic: 'policy_rates', limit: 3, cursor }),
      bojListReference.output.parse,
    );
  const first = await reference();
  expect(first).toMatchObject({ total: 5, has_more: true, truncated: true });
  const last = await reference(first.next_cursor ?? undefined);
  expect(last).toMatchObject({ total: 5, has_more: false, next_cursor: null });
  expect(rates.rates).toMatchObject(expected.map((qualified_code) => ({ qualified_code })));
  expect([...first.entries, ...last.entries]).toMatchObject(
    expected.map((qualified_code) => ({ qualified_code })),
  );
});

it('falls back through paged daily history and compresses the basic rate into effective changes', async () => {
  const first = await read({ limit: 1 });
  expect(first).toMatchObject({
    rates: [
      { code: 'STRDCLUCON', date: '2026-07-30', value: 0.4, unit: 'Percent per annum' },
      { code: 'STRDCLUCONH', date: '2026-07-28', value: 0.51 },
      { code: 'STRDCLUCONL', date: '2026-07-29', value: 0.2 },
      { code: 'STRACLUCON', date: '2026-09', value: 0.35, frequency: 'M' },
      { code: 'MADR1Z@D', date: '2026-01-06', value: 0.75, last_update: '20261130' },
    ],
    baseline: { date: '2026-01-01', value: 0.25 },
    changes: [{ date: '2026-01-06', value: 0.75 }],
    total: 2,
    has_more: true,
    guideline: expect.stringContaining('has no guideline series'),
  });
  expect(await read({ limit: 1, cursor: first.next_cursor ?? '' })).toMatchObject({
    baseline: first.baseline,
    total: 2,
    changes: [{ date: '2026-01-04', value: 0.5 }],
    next_cursor: null,
    has_more: false,
  });
  expect(await read({ limit: 1, cursor: ' ' })).toEqual(first);
  expect(
    requests.map((url) => [
      url.searchParams.get('db'),
      url.searchParams.get('startDate'),
      url.searchParams.get('startPosition'),
    ]),
  ).toEqual([
    ['FM01', '202608', '1'],
    ['FM01', null, '1'],
    ['FM01', null, '2'],
    ['FM02', '202608', '1'],
    ['IR01', '185001', '1'],
    ['IR01', '201001', '1'],
  ]);
  expectToolError(
    await runToolContract(bojGetPolicyRates, {
      limit: 2,
      cursor: first.next_cursor ?? '',
    }),
    'invalid_cursor',
  );
});

it('reports an empty history and null latest basic rate without inventing a baseline', async () => {
  basic = dataRow('MADR1Z@D', 'DAILY', [null], [null]);
  noData = true;
  expect(await read({ limit: 101 })).toMatchObject({
    baseline: null,
    changes: [],
    total: 0,
    has_more: false,
    next_cursor: null,
    rates: expect.arrayContaining([
      expect.objectContaining({ code: 'MADR1Z@D', date: null, value: null }),
    ]),
    notice: expect.stringContaining('100'),
  });
});

it('pages at the 100-change cap and rejects a cursor after a basic-rate revision', async () => {
  const offsets = Array.from({ length: 102 }, (_, index) => index);
  basic = dataRow(
    'MADR1Z@D',
    'DAILY',
    offsets.map((offset) =>
      new Date(Date.UTC(2026, 0, 1 + offset)).toISOString().slice(0, 10).replaceAll('-', ''),
    ),
    offsets.map((offset) => offset % 2),
  );
  const first = await read({ limit: 101 });
  expect(first).toMatchObject({
    total: 101,
    has_more: true,
    baseline: { date: '2026-01-01', value: 0 },
  });
  expect(first.changes).toHaveLength(100);
  const continueInput = { limit: 100, cursor: first.next_cursor ?? '' };
  expect(await read(continueInput)).toMatchObject({
    changes: [{ date: '2026-01-02', value: 1 }],
    has_more: false,
    next_cursor: null,
  });
  basic.LAST_UPDATE = 20261201;
  monotonic += 61_000;
  expectToolError(await runToolContract(bojGetPolicyRates, continueInput), 'invalid_cursor');
});
