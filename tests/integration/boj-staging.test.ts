/** Observation tools with BOJ wire fixtures, file-backed collection, and native DuckDB. */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCanvasService, type DataCanvas } from '@cyanheads/mcp-ts-core/canvas';
import { parseConfig, resetConfig } from '@cyanheads/mcp-ts-core/config';
import { createMockContext, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { bojDataframeDescribe } from '@/mcp-server/tools/definitions/boj-dataframe-describe.tool.js';
import { bojDataframeQuery } from '@/mcp-server/tools/definitions/boj-dataframe-query.tool.js';
import { bojGetSeriesObservations } from '@/mcp-server/tools/definitions/boj-get-series-observations.tool.js';
import { bojGetTankan } from '@/mcp-server/tools/definitions/boj-get-tankan.tool.js';
import { setBojCanvas } from '@/services/boj-canvas.js';
import { closeObservationSpools } from '@/services/boj-observations.js';
import { closeCatalog } from '@/services/boj-runtime.js';
import {
  dataResponse,
  dataRow,
  expectToolError,
  metadataResponse,
  metadataRow,
  resultPayload,
} from '../helpers/boj-fixtures.js';

const context = { tenantId: 'staging-fixture' };
const options = { context };
const actual = 'TK99F1000601GCQ01000';
const forecast = 'TK99F1000601GCQ11000';
const empty = 'TK99F2000601GCQ01000';
const discontinued = 'TK99F0000616FCQ10010';
const monthly = { codes: ["FM08'USD"] };
const tankan = { industries: ['manufacturers'], horizons: ['actual'] };
const quarterly = {
  FREQUENCY: 'QUARTERLY',
  START_OF_THE_TIME_SERIES: 202601,
  END_OF_THE_TIME_SERIES: 202604,
};
const fixtures = new Map([
  [
    'FM01',
    [
      metadataRow('DAY', {
        FREQUENCY: 'DAILY',
        START_OF_THE_TIME_SERIES: 20260331,
        END_OF_THE_TIME_SERIES: 20260401,
      }),
    ],
  ],
  ['FM08', [metadataRow('USD')]],
  [
    'CO',
    [actual, forecast, empty, discontinued].map((code) =>
      metadataRow(
        code,
        code === empty
          ? { ...quarterly, END_OF_THE_TIME_SERIES: 202601 }
          : code === discontinued
            ? { ...quarterly, NAME_OF_TIME_SERIES: '(Discontinued) Debt' }
            : quarterly,
      ),
    ),
  ],
]);

let directory: string;
let canvas: DataCanvas | undefined;
let clock = 0;

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'boj-staging-test-'));
  vi.stubEnv('BOJ_CATALOG_DIR', directory);
  resetConfig();
  vi.spyOn(Date, 'now');
  canvas = createCanvasService(
    parseConfig({
      CANVAS_PROVIDER_TYPE: 'duckdb',
      CANVAS_TEMP_PATH: directory,
      CANVAS_EXPORT_PATH: directory,
    }),
  );
  if (!canvas) throw new Error('Expected native DuckDB canvas.');
  setBojCanvas(canvas);
  clock += 3_600_000;
  vi.spyOn(performance, 'now').mockImplementation(() => clock);
  const rows = [
    dataRow('DAY', 'DAILY', [20260331, 20260401], [1, 2]),
    dataRow(discontinued, 'QUARTERLY', [202601], [5]),
    dataRow('USD', 'MONTHLY', [202601, 202602, 202603], [150, null, 156]),
    dataRow(actual, 'QUARTERLY', [202601, 202602], [5, 7]),
    dataRow(forecast, 'QUARTERLY', [202601, 202602], [8, 9]),
  ];
  vi.stubGlobal('fetch', async (request: URL) => {
    clock += 2_000;
    const url = new URL(request);
    const db = url.searchParams.get('db') ?? '';
    if (url.pathname.endsWith('/getMetadata')) return metadataResponse(db, fixtures.get(db) ?? []);
    const codes = url.searchParams.get('code')?.split(',');
    if (codes?.length === 1 && codes[0] === empty)
      return dataResponse(url, [], { MESSAGEID: 'M181030I' });
    return dataResponse(
      url,
      rows.filter((row) => codes?.includes(row.SERIES_CODE)),
    );
  });
});

afterEach(async () => {
  setBojCanvas(undefined);
  try {
    await Promise.all([
      closeCatalog(),
      closeObservationSpools(),
      canvas?.shutdown(createMockContext(context)),
    ]);
  } finally {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    resetConfig();
    await rm(directory, { recursive: true, force: true });
  }
});

type ObservationCall = Parameters<typeof runToolContract<typeof bojGetSeriesObservations>>[1];
type TankanCall = Parameters<typeof runToolContract<typeof bojGetTankan>>[1];

async function observe(input: ObservationCall) {
  const result = await runToolContract(bojGetSeriesObservations, input, options);
  expect(result.isError, JSON.stringify(result.structuredContent)).not.toBe(true);
  return resultPayload(result, bojGetSeriesObservations.output.parse);
}

it('rejects missing, expired and foreign canvases before any BOJ request', async () => {
  const fetchCalls = vi.spyOn(globalThis, 'fetch');
  if (!canvas) throw new Error('Expected native DuckDB canvas.');
  const expired = await canvas.acquire(undefined, createMockContext(context));
  const foreign = await canvas.acquire(undefined, createMockContext({ tenantId: 'foreign' }));
  const expectMissing = async (canvas_id: string) => {
    expectToolError(
      await runToolContract(bojGetSeriesObservations, { ...monthly, canvas_id }, options),
      'canvas_not_found',
      'canvas_id',
    );
    expectToolError(
      await runToolContract(bojGetTankan, { ...tankan, canvas_id }, options),
      'canvas_not_found',
      'canvas_id',
    );
  };
  await expectMissing('0000000000');
  await expectMissing(foreign.canvasId);
  vi.mocked(Date.now).mockReturnValue(Date.parse(expired.expiresAt));
  await expectMissing(expired.canvasId);
  expect(fetchCalls).not.toHaveBeenCalled();
  for (const tool of [bojGetSeriesObservations, bojGetTankan])
    expect(tool.errors).toContainEqual(expect.objectContaining({ reason: 'canvas_not_found' }));
});

it('keeps inline results with an explicit ID when the canvas provider is disabled', async () => {
  setBojCanvas(undefined);
  expect(await observe({ ...monthly, canvas_id: '0000000000' })).toMatchObject({
    status: 'ready',
    returned_count: 2,
    canvas_hint: expect.stringContaining('CANVAS_PROVIDER_TYPE=duckdb'),
  });
});

it('keeps inline windows inline and uses canvas on overflow or when given a canvas ID', async () => {
  const inline = await observe(monthly);
  expect(inline).toMatchObject({
    status: 'ready',
    returned_count: 2,
    window_count: 3,
    next_cursor: null,
  });
  expect(inline).not.toHaveProperty('staged');
  const overflow = await observe({ ...monthly, limit: 1 });
  expect(overflow).toMatchObject({
    truncated: true,
    returned_count: 1,
    staged: { row_count: 3, series_count: 1 },
    next_cursor: null,
  });
  const appended = await observe({ ...monthly, canvas_id: overflow.staged?.canvas_id });
  expect(appended.staged).toMatchObject({ canvas_id: overflow.staged?.canvas_id, row_count: 3 });
  expect(appended.staged?.table_name).not.toBe(overflow.staged?.table_name);
});

it('stages a small series and Tankan window on one canvas with joinable values', async () => {
  const observations = await observe({ ...monthly, stage: true });
  expect(observations).toMatchObject({
    status: 'ready',
    truncated: false,
    series: [{ qualified_code: "FM08'USD" }],
    returned_count: 2,
    staged: { row_count: 3, series_count: 1 },
  });
  if (!observations.staged) throw new Error('Expected a staged observation window.');
  const { canvas_id, table_name } = observations.staged;
  const survey = resultPayload(
    await runToolContract(bojGetTankan, { ...tankan, stage: true, canvas_id }, options),
    bojGetTankan.output.parse,
  );
  expect(survey).toMatchObject({
    status: 'ready',
    series: [{ qualified_code: `CO'${actual}` }],
    returned_count: 2,
    staged: { canvas_id, row_count: 2, series_count: 1 },
  });
  if (!survey.staged) throw new Error('Expected a staged Tankan window.');
  const surveyTable = survey.staged.table_name;
  const manifest = resultPayload(
    await runToolContract(bojDataframeDescribe, { canvas_id }, options),
    bojDataframeDescribe.output.parse,
  );
  expect(manifest.tables.map((table) => table.table_name)).toEqual(
    expect.arrayContaining([table_name, surveyTable]),
  );
  expect(manifest.tables.find((table) => table.table_name === table_name)?.series[0]).toMatchObject(
    { qualified_code: "FM08'USD" },
  );
  expect(
    manifest.tables.find((table) => table.table_name === surveyTable)?.series[0],
  ).toMatchObject({ qualified_code: `CO'${actual}` });
  const sql = `SELECT m.db, m.code, m.period, m.value, q.db AS survey_db, q.code AS survey_code, q.value AS survey_value FROM ${table_name} m JOIN ${surveyTable} q ON left(m.period, 4) = left(q.period, 4) AND ceil(cast(right(m.period, 2) AS INTEGER) / 3) = cast(right(q.period, 1) AS INTEGER) ORDER BY m.period`;
  const joined = resultPayload(
    await runToolContract(bojDataframeQuery, { canvas_id, sql }, options),
    bojDataframeQuery.output.parse,
  );
  expect(joined.rows).toEqual(
    [150, null, 156].map((value, index) => ({
      db: 'FM08',
      code: 'USD',
      period: `2026-0${index + 1}`,
      value,
      survey_db: 'CO',
      survey_code: actual,
      survey_value: 5,
    })),
  );
});

it('joins daily dates to complete quarters with the published survey dimensions', async () => {
  const daily = await observe({ codes: ["FM01'DAY"], limit: 1 });
  if (!daily.staged) throw new Error('Expected automatic daily staging');
  const { canvas_id, table_name } = daily.staged;
  const survey = resultPayload(
    await runToolContract(
      bojGetTankan,
      { industries: ['1000'], start_date: '2026-03-31', end_date: '2026-04-01', canvas_id },
      options,
    ),
    bojGetTankan.output.parse,
  );
  const description = resultPayload(
    await runToolContract(bojDataframeDescribe, { canvas_id }, options),
    bojDataframeDescribe.output.parse,
  );
  const dates = ['period_start', 'period_end'].map((name) => ({ name, type: 'DATE' }));
  const labels = [
    'item',
    'series_type',
    'aggregation',
    'industry',
    'size',
    'horizon',
    'detail_item',
  ].map((name) => ({ name, type: 'VARCHAR' }));
  for (const table of description.tables) {
    expect(table.columns.slice(7)).toMatchObject(
      table.table_name === table_name ? dates : [...dates, ...labels],
    );
  }
  const sql = `SELECT q.size, q.horizon, sum(q.value) AS total FROM ${table_name} d JOIN ${survey.staged?.table_name} q ON d.period_start BETWEEN q.period_start AND q.period_end GROUP BY q.size, q.horizon ORDER BY q.horizon`;
  const result = resultPayload(
    await runToolContract(bojDataframeQuery, { canvas_id, sql }, options),
    bojDataframeQuery.output.parse,
  );
  expect(result.rows).toEqual([
    { size: 'Large Enterprises', horizon: 'Actual result', total: 12 },
    { size: 'Large Enterprises', horizon: 'Forecast', total: 17 },
  ]);
});

it('stages absent dimension labels as SQL nulls', async () => {
  const survey = resultPayload(
    await runToolContract(
      bojGetTankan,
      {
        industries: ['0000'],
        item: '616',
        series_type: 'F',
        sizes: ['0'],
        horizons: ['1'],
        detail_item: '010',
        include_discontinued: true,
        stage: true,
      },
      options,
    ),
    bojGetTankan.output.parse,
  );
  if (!survey.staged) throw new Error('Expected explicit staging');
  const { canvas_id, table_name } = survey.staged;
  const sql = `SELECT code, detail_item, horizon FROM ${table_name}`;
  const result = resultPayload(
    await runToolContract(bojDataframeQuery, { canvas_id, sql }, options),
    bojDataframeQuery.output.parse,
  );
  expect(result.rows).toEqual([{ code: discontinued, detail_item: null, horizon: null }]);
  expect(survey.forecast_note).toContain('same quarter');
});

it('binds explicit staging to each roster continuation and stages zero-row series', async () => {
  const input = { stage: true, series_limit: 1, start_date: '2026-Q2' };
  const getPage = async (args: TankanCall) => {
    const result = await runToolContract(bojGetTankan, args, options);
    expect(result.isError, JSON.stringify(result.structuredContent)).not.toBe(true);
    return resultPayload(result, bojGetTankan.output.parse);
  };
  const first = await getPage(input);
  expect(first).toMatchObject({
    unavailable: [{ industry: '2000', horizon: '1' }],
    series: [{ code: actual }],
    next_selection_cursor: expect.any(String),
    staged: { row_count: 1, series_count: 1 },
  });
  const canvas_id = first.staged?.canvas_id;
  if (!canvas_id) throw new Error('Expected a staged Tankan roster page.');
  const next = { ...input, cursor: first.next_selection_cursor, canvas_id };
  expectToolError(
    await runToolContract(bojGetTankan, { ...next, stage: false }, options),
    'cursor_mismatch',
    'without a cursor',
  );
  const second = await getPage(next);
  expect(second).toMatchObject({
    unavailable_count: 1,
    series: [{ code: forecast }],
    next_selection_cursor: expect.any(String),
    staged: { canvas_id, row_count: 1, series_count: 1 },
  });
  const last = await getPage({ ...next, cursor: second.next_selection_cursor });
  expect(last).toMatchObject({
    unavailable_count: 1,
    series: [{ code: empty, observations: [] }],
    next_selection_cursor: null,
    staged: { canvas_id, row_count: 0, series_count: 1 },
  });
  const description = resultPayload(
    await runToolContract(
      bojDataframeDescribe,
      { canvas_id, table_name: last.staged?.table_name },
      options,
    ),
    bojDataframeDescribe.output.parse,
  );
  expect(description.tables[0]?.columns.slice(-1)).toMatchObject([
    { name: 'detail_item', type: 'VARCHAR' },
  ]);
  expect(description.tables[0]?.series).toMatchObject([
    {
      code: empty,
      qualified_code: `CO'${empty}`,
      row_count: 0,
      staged_start: null,
      staged_end: null,
    },
  ]);
});

it('preserves inline continuation when native staging is unavailable', async () => {
  setBojCanvas(undefined);
  const input = { ...monthly, stage: true, include_nulls: true, limit: 1 };
  const first = await observe(input);
  expect(first).toMatchObject({
    series: [{ observations: [{ date: '2026-03', value: 156 }] }],
    canvas_hint: expect.stringContaining('CANVAS_PROVIDER_TYPE=duckdb'),
    next_cursor: expect.any(String),
  });
  expect(first).not.toHaveProperty('staged');
  expectToolError(
    await runToolContract(
      bojGetSeriesObservations,
      { ...input, cursor: first.next_cursor, stage: false },
      options,
    ),
    'cursor_mismatch',
    'without a cursor',
  );
  const second = await observe({ ...input, cursor: first.next_cursor });
  expect(second).toMatchObject({
    series: [{ observations: [{ date: '2026-02', value: null }] }],
    canvas_hint: first.canvas_hint,
    next_cursor: expect.any(String),
  });
  const final = await observe({ ...input, cursor: second.next_cursor });
  expect(final).toMatchObject({
    series: [{ observations: [{ date: '2026-01', value: 150 }] }],
    canvas_hint: first.canvas_hint,
    next_cursor: null,
  });
  const implicit = await observe({ ...monthly, limit: 1 });
  expect(implicit).not.toHaveProperty('canvas_hint');
  const disabled = await observe({
    ...monthly,
    limit: 1,
    cursor: implicit.next_cursor,
    stage: false,
  });
  expect(disabled).toMatchObject({
    series: [{ observations: [{ date: '2026-01', value: 150 }] }],
    next_cursor: null,
  });
  expect(disabled).not.toHaveProperty('canvas_hint');
});

it('waits for all source requests and reuses the staged table on collection replay', async () => {
  const source = globalThis.fetch;
  vi.stubGlobal('fetch', (url: URL, init: RequestInit) => {
    if (!url.pathname.endsWith('/getMetadata')) clock += 8_000;
    return source(url, init);
  });
  const input = { codes: ["FM08'USD", `CO'${actual}`], stage: true, limit: 1001 };
  const pending = await observe(input);
  expect(pending).toMatchObject({
    status: 'collecting',
    pages_collected: 1,
  });
  expect(pending).not.toHaveProperty('staged');
  expectToolError(
    await runToolContract(
      bojGetSeriesObservations,
      { ...input, cursor: pending.cursor, stage: false },
      options,
    ),
    'cursor_mismatch',
    'without a cursor',
  );
  const complete = await observe({ ...input, cursor: pending.cursor });
  expect(complete).toMatchObject({
    status: 'ready',
    requested_limit: 1001,
    applied_limit: 1000,
    returned_count: 4,
    staged: { row_count: 5, series_count: 2 },
  });
  const replay = await observe({ ...input, cursor: pending.cursor });
  expect(replay.staged).toEqual(complete.staged);
});

it('rejects a nonboolean staging argument on both response surfaces', async () => {
  const invalid = { ...monthly, stage: 'sometimes' };
  expect(bojGetSeriesObservations.input.safeParse(invalid).success).toBe(false);
  expectToolError(
    await runToolContract(bojGetSeriesObservations, invalid as unknown as ObservationCall, options),
    'invalid_arguments',
    'stage',
  );
});
