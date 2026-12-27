/**
 * @fileoverview Exercise MOF feed merging, portable pages and native yield staging.
 * @module tests/integration/boj-jgb-yields
 */
import { createCanvasService, type DataCanvas } from '@cyanheads/mcp-ts-core/canvas';
import { parseConfig, resetConfig } from '@cyanheads/mcp-ts-core/config';
import { createMockContext, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { bojDataframeDescribe } from '@/mcp-server/tools/definitions/boj-dataframe-describe.tool.js';
import { bojDataframeDrop } from '@/mcp-server/tools/definitions/boj-dataframe-drop.tool.js';
import { bojDataframeQuery } from '@/mcp-server/tools/definitions/boj-dataframe-query.tool.js';
import { bojGetJgbYields } from '@/mcp-server/tools/definitions/boj-get-jgb-yields.tool.js';
import { setBojCanvas, stageBojWindow } from '@/services/boj-canvas.js';
import { jgbYields } from '@/services/jgb-yields.js';
import { expectToolError, resultPayload } from '../helpers/boj-fixtures.js';

const tenant = { tenantId: 'yield-analyst' };
const header =
  'Interest Rate,,,,,,,,,,,,,,,(Unit : %)\r\nDate,1Y,2Y,3Y,4Y,5Y,6Y,7Y,8Y,9Y,10Y,15Y,20Y,25Y,30Y,40Y\r\n';
const row = (date: string, ten: string) =>
  `${date},-0.02,0,0.3,0.4,0.5,0.6,0.7,0.8,0.9,${ten},1.5,2,2.5,3,4\r\n`;
let history: string;
let latest: string;
let canvas: DataCanvas | undefined;
let now = Date.UTC(2026, 11, 27);

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  now += 86_400_000;
  vi.setSystemTime(now);
  history = header + row('2024/2/28', '-') + row('2024/2/29', '-0.001') + row('2024/3/1', '2');
  latest =
    header +
    row('2024/3/1', '1.25') +
    row('2024/3/4', '1.5') +
    ',,,,,,,,,,,,,,,\r\n"  ※If you cannot download the latest csv data, clear the cache.",,,,,,,,,,,,,,,\r\n';
  vi.stubGlobal(
    'fetch',
    vi.fn(
      (url: URL | string) =>
        new Response(String(url).endsWith('/jgbcme_all.csv') ? history : latest),
    ),
  );
});
afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  setBojCanvas(undefined);
  await canvas?.shutdown(createMockContext(tenant));
  canvas = undefined;
  resetConfig();
});

const read = async (input: Record<string, unknown>) =>
  resultPayload(
    await runToolContract(bojGetJgbYields, input, { context: tenant }),
    bojGetJgbYields.output.parse,
  );

it('merges by date, prefers current quotes and retains counts for hidden gaps', async () => {
  const result = await read({});
  expect(result.series).toEqual([
    expect.objectContaining({
      code: '10Y',
      unit: '%',
      frequency: 'D',
      db: 'MOF',
      window_count: 4,
      null_count: 1,
      returned_count: 3,
      observations: [
        { date: '2024-02-29', value: -0.001 },
        { date: '2024-03-01', value: 1.25 },
        { date: '2024-03-04', value: 1.5 },
      ],
    }),
  ]);
  expect(result.attribution).toContain('Ministry of Finance');
  expect(result.attribution).not.toContain('Bank of Japan');
  expect(result.sources).toEqual([
    'https://www.mof.go.jp/english/policy/jgbs/reference/interest_rate/historical/jgbcme_all.csv',
    'https://www.mof.go.jp/english/policy/jgbs/reference/interest_rate/jgbcme.csv',
  ]);
  expect(
    await read({
      maturities: ['1Y', '40Y'],
      start_date: '2024-q1',
      end_date: '2024-02',
      limit: 1001,
    }),
  ).toMatchObject({
    notice: expect.stringContaining('1000'),
    applied_limit: 1000,
    series: [
      { observations: [{ value: -0.02 }, { value: -0.02 }] },
      { observations: [{ value: 4 }, { value: 4 }] },
    ],
  });
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(await read({ start_date: '2025' })).toMatchObject({
    series: [{ window_count: 0, observations: [] }],
    next_cursor: null,
  });
});

it('pages per maturity through earlier quotes without applying null filtering to the window', async () => {
  const request = {
    maturities: [' 10-year ', '2y', '10Y'],
    stage: true,
    limit: 1,
    include_nulls: true,
    end_date: '2024-03-01',
  };
  const first = await read(request);
  expect(first).toMatchObject({
    canvas_hint: expect.stringContaining('duckdb'),
    series: [
      { code: '10Y', observations: [{ value: 1.25 }] },
      { code: '2Y', observations: [{ value: 0 }] },
    ],
  });
  const second = await read({ ...request, cursor: first.next_cursor });
  expect(second.series[0]?.observations).toEqual([{ date: '2024-02-29', value: -0.001 }]);
  expect(await read({ ...request, cursor: second.next_cursor })).toMatchObject({
    next_cursor: null,
    series: [
      { observations: [{ date: '2024-02-28', value: null }] },
      { observations: [{ value: 0 }] },
    ],
  });
  for (const cursor of [first.next_cursor, 'broken']) {
    expectToolError(
      await runToolContract(bojGetJgbYields, { ...request, limit: 2, cursor }, { context: tenant }),
      'invalid_cursor',
    );
  }
  now += 86_400_000;
  vi.setSystemTime(now);
  latest = header + row('2024/3/1', '3');
  expectToolError(
    await runToolContract(
      bojGetJgbYields,
      { ...request, cursor: first.next_cursor },
      { context: tenant },
    ),
    'cursor_expired',
  );
});

it('rejects impossible dates, unknown maturities and a bad canvas before downloading', async () => {
  for (const input of [
    { maturities: ['11Y'] },
    { maturities: [''] },
    { maturities: ['10Y', '30M'] },
    { start_date: '2024-03', end_date: '2024-02' },
    { end_date: '2025-02-29' },
    { limit: 0 },
  ]) {
    expect((await runToolContract(bojGetJgbYields, input)).isError).toBe(true);
  }
  canvas = createCanvasService(parseConfig({ CANVAS_PROVIDER_TYPE: 'duckdb' }));
  setBojCanvas(canvas);
  expectToolError(
    await runToolContract(bojGetJgbYields, { canvas_id: '0000000000' }, { context: tenant }),
    'canvas_not_found',
  );
  expect(fetch).not.toHaveBeenCalled();
});

it.each([
  '',
  '<html>unavailable</html>',
  header,
  header + row('2024/2/30', '1'),
  header + row('2024/3/1', 'oops'),
  `${header}2024/3/1,1,2`,
  `${header}${row('2024/3/1', '1')}corrupt\n${row('2024/3/2', '2')}`,
])(
  'fails on an unreadable or incomplete feed %# and retries a corrected snapshot',
  async (broken) => {
    latest = broken;
    expectToolError(await runToolContract(bojGetJgbYields, {}), 'jgb_unavailable', 'Retry');
    latest = header + row('2024/3/1', '1');
    expect((await read({})).series[0]?.observations.at(-1)?.value).toBe(1);
  },
);

it('rejects a gap of an entire month between files during rollover', async () => {
  history = header + row('2024/1/31', '1');
  expectToolError(await runToolContract(bojGetJgbYields, {}), 'jgb_unavailable', 'Retry');
  history += row('2024/2/29', '0.9');
  expect((await read({})).series[0]?.window_count).toBe(4);
});

it('shares a download while allowing each caller to cancel independently', async () => {
  const caller = new AbortController();
  const pending = Promise.withResolvers<Response>();
  vi.mocked(fetch).mockImplementationOnce(() => pending.promise);
  const first = jgbYields(createMockContext({ signal: caller.signal }));
  const other = read({ maturities: ['２年', '2yr', '30 years'] });
  const cancelled = expect(first).rejects.toMatchObject({ name: 'AbortError' });
  caller.abort();
  pending.resolve(new Response(latest));
  await cancelled;
  expect((await other).series.map(({ code }) => code)).toEqual(['2Y', '30Y']);
  expect(fetch).toHaveBeenCalledTimes(2);
});

it('keeps an unavailable historical file distinct from a date with no quote', async () => {
  vi.mocked(fetch)
    .mockResolvedValueOnce(new Response(latest))
    .mockResolvedValueOnce(new Response(null, { status: 404 }));
  expectToolError(await runToolContract(bojGetJgbYields, {}), 'jgb_unavailable', 'Retry');
  expect(fetch).toHaveBeenCalledTimes(2);
  expect((await read({ maturities: [], include_nulls: true })).series[0]?.observations[0]).toEqual({
    date: '2024-02-28',
    value: null,
  });
});

it('credits the sources on the canvas before a drop and updates credits afterward', async () => {
  canvas = createCanvasService(parseConfig({ CANVAS_PROVIDER_TYPE: 'duckdb' }));
  setBojCanvas(canvas);
  const { staged, next_cursor } = await read({ stage: true, limit: 1 });
  if (!staged) throw new Error('Missing JGB table');
  expect(next_cursor).toBeNull();
  const { canvas_id, table_name } = staged;
  const describe = async () =>
    resultPayload(
      await runToolContract(bojDataframeDescribe, { canvas_id }, { context: tenant }),
      bojDataframeDescribe.output.parse,
    );
  const query = async (sql: string) =>
    resultPayload(
      await runToolContract(bojDataframeQuery, { canvas_id, sql }, { context: tenant }),
      bojDataframeQuery.output.parse,
    );
  const drop = async (name: string) =>
    resultPayload(
      await runToolContract(bojDataframeDrop, { canvas_id, table_name: name }, { context: tenant }),
      bojDataframeDrop.output.parse,
    );
  const listed = await describe();
  expect(listed.attribution).toContain('Ministry of Finance');
  expect(listed.attribution).not.toContain('Bank of Japan');
  expect(listed.tables[0]?.series[0]).toMatchObject({
    db: 'MOF',
    code: '10Y',
    row_count: 4,
    null_count: 1,
  });
  expect(
    await query(`SELECT period,value FROM ${table_name} ORDER BY period LIMIT 1`),
  ).toMatchObject({
    rows: [{ period: '2024-02-28', value: null }],
    attribution: listed.attribution,
  });
  const id = { db: 'FM01', code: 'STRDCLUCON', name: 'Daily rate', unit: '%', frequency: 'D' };
  const other = await stageBojWindow(
    {
      canvasId: canvas_id,
      rows: (async function* () {
        yield { ...id, period: '2024-03-01', value: 0.3 };
      })(),
      series: [
        {
          ...id,
          recorded_start: null,
          recorded_end: null,
          last_update: null,
          staged_start: '2024-03-01',
          staged_end: '2024-03-01',
          row_count: 1,
          null_count: 0,
        },
      ],
    },
    createMockContext(tenant),
  );
  if (other.status !== 'staged') throw new Error('Missing BOJ table');
  const mixed = (await describe()).attribution;
  expect(mixed).toContain('Bank of Japan');
  expect(mixed).toContain('Ministry of Finance');
  expect(
    await query(
      `SELECT j.value AS yield_pct, b.value AS rate FROM ${table_name} j JOIN ${other.handle.table_name} b USING (period_start,period_end)`,
    ),
  ).toMatchObject({ rows: [{ yield_pct: 1.25, rate: 0.3 }], attribution: mixed });
  expect(await drop(other.handle.table_name)).toMatchObject({ removed: true, attribution: mixed });
  expect((await describe()).attribution).toBe(listed.attribution);
  expect(await drop(table_name)).toMatchObject({ removed: true, attribution: listed.attribution });
});
