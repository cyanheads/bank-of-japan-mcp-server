/** Dataframe MCP contracts exercised through native DuckDB and real staged windows. */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { disabledTool } from '@cyanheads/mcp-ts-core';
import { createCanvasService, type DataCanvas } from '@cyanheads/mcp-ts-core/canvas';
import { parseConfig, resetConfig } from '@cyanheads/mcp-ts-core/config';
import { createMockContext, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { DuckDBConnection } from '@duckdb/node-api';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { bojDataframeDescribe } from '@/mcp-server/tools/definitions/boj-dataframe-describe.tool.js';
import { createBojDataframeDropTool } from '@/mcp-server/tools/definitions/boj-dataframe-drop.tool.js';
import { bojDataframeQuery } from '@/mcp-server/tools/definitions/boj-dataframe-query.tool.js';
import { type BojCanvasSeries, setBojCanvas, stageBojWindow } from '@/services/boj-canvas.js';
import { encodeBojCanvasCursor } from '@/services/boj-canvas-cursor.js';
import { expectToolError, resultPayload } from '../helpers/boj-fixtures.js';

const tenant = { tenantId: 'dataframe-fixture' };
const identity = { db: 'FM08', code: 'USD', name: 'Spot rate', unit: 'Yen', frequency: 'M' };
const series: BojCanvasSeries[] = [
  {
    ...identity,
    recorded_start: '2020-01',
    recorded_end: '2026-03',
    staged_start: '2026-01',
    staged_end: '2026-03',
    last_update: '20261130',
    row_count: 3,
    null_count: 1,
  },
  {
    ...identity,
    code: 'EMPTY',
    name: 'Empty window',
    recorded_start: '2020-01',
    recorded_end: '2020-02',
    staged_start: null,
    staged_end: null,
    last_update: null,
    row_count: 0,
    null_count: 0,
  },
];

let directory: string;
let canvas: DataCanvas | undefined;

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'boj-dataframe-test-'));
  resetConfig();
  canvas = createCanvasService(
    parseConfig({
      CANVAS_PROVIDER_TYPE: 'duckdb',
      CANVAS_TEMP_PATH: directory,
      CANVAS_EXPORT_PATH: directory,
    }),
  );
  if (!canvas) throw new Error('Test requires a native DuckDB canvas.');
  setBojCanvas(canvas);
});

afterEach(async () => {
  vi.restoreAllMocks();
  setBojCanvas(undefined);
  try {
    await canvas?.shutdown(createMockContext(tenant));
  } finally {
    resetConfig();
    await rm(directory, { recursive: true, force: true });
  }
});

it('streams one original SELECT for the first page and preserves its SQL limit and offset', async () => {
  const { canvas_id, table_name } = await stage();
  const sql = `SELECT period FROM ${table_name} ORDER BY period DESC LIMIT 2 OFFSET 1`;
  const stream = vi.spyOn(DuckDBConnection.prototype, 'startStream');
  const input = { canvas_id, sql, limit: 1 };
  const first = resultPayload(
    await runToolContract(bojDataframeQuery, input, { context: tenant }),
    bojDataframeQuery.output.parse,
  );
  expect(stream.mock.calls).toEqual([[sql]]);
  expect(first).toMatchObject({ rows: [{ period: '2026-02' }], has_more: true });
  const last = resultPayload(
    await runToolContract(
      bojDataframeQuery,
      { ...input, cursor: first.next_cursor },
      { context: tenant },
    ),
    bojDataframeQuery.output.parse,
  );
  expect(stream).toHaveBeenCalledTimes(2);
  expect(last).toMatchObject({ rows: [{ period: '2026-01' }], has_more: false });
  expect(last).not.toHaveProperty('next_cursor');
  expect(
    resultPayload(
      await runToolContract(
        bojDataframeQuery,
        { ...input, sql: `SELECT period FROM ${table_name} ORDER BY period LIMIT 2 OFFSET 4` },
        { context: tenant },
      ),
      bojDataframeQuery.output.parse,
    ),
  ).toMatchObject({ columns: ['period'], rows: [], has_more: false });
});

it('bounds the raw SQL before lexical analysis, including whitespace', async () => {
  const { canvas_id } = await stage();
  const sql = 'SELECT 1 AS value'.padEnd(65_536);
  const stream = vi.spyOn(DuckDBConnection.prototype, 'startStream');
  expectToolError(
    await runToolContract(bojDataframeQuery, { canvas_id, sql: `${sql} ` }, { context: tenant }),
    'sql_too_long',
    '65,536',
  );
  expect(stream).not.toHaveBeenCalled();
  expect(
    resultPayload(
      await runToolContract(bojDataframeQuery, { canvas_id, sql }, { context: tenant }),
      bojDataframeQuery.output.parse,
    ),
  ).toMatchObject({ rows: [{ value: 1 }] });
});

it('returns a recoverable timeout when the SQL deadline expires during streaming', async () => {
  const { canvas_id } = await stage();
  const deadline = new AbortController();
  const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(deadline.signal);
  const original = DuckDBConnection.prototype.startStream;
  const stream = vi
    .spyOn(DuckDBConnection.prototype, 'startStream')
    .mockImplementation(async function (
      this: DuckDBConnection,
      ...args: Parameters<typeof original>
    ) {
      deadline.abort(new DOMException('Deadline elapsed', 'TimeoutError'));
      return original.apply(this, args);
    });
  expectToolError(
    await runToolContract(
      bojDataframeQuery,
      { canvas_id, sql: 'SELECT 1 AS value' },
      { context: tenant },
    ),
    'query_timeout',
    'Narrow the query',
  );
  expect(timeout.mock.calls.filter(([ms]) => ms === 30_000)).toHaveLength(1);
  expect(stream).toHaveBeenCalledTimes(1);
});

it('expires a queued query without releasing the running query’s canvas turn', async () => {
  const { canvas_id } = await stage();
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const original = DuckDBConnection.prototype.startStream;
  const stream = vi.spyOn(DuckDBConnection.prototype, 'startStream');
  stream.mockImplementationOnce(async function (this: DuckDBConnection, sql) {
    started.resolve();
    await release.promise;
    return original.call(this, sql);
  });
  const query = (sql: string) =>
    runToolContract(bojDataframeQuery, { canvas_id, sql }, { context: tenant });
  const first = query('SELECT 1 AS value');
  await started.promise;
  const deadline = new AbortController();
  vi.spyOn(AbortSignal, 'timeout').mockReturnValueOnce(deadline.signal);
  let expired: Awaited<ReturnType<typeof query>> | undefined;
  const second = query('SELECT 2 AS value').then((result) => {
    expired = result;
    return result;
  });
  const third = query('SELECT 3 AS value');
  try {
    await setImmediate();
    deadline.abort(new DOMException('Deadline elapsed', 'TimeoutError'));
    await setImmediate();
    expect(expired).toBeDefined();
    if (expired) expectToolError(expired, 'query_timeout', 'Narrow the query');
    expect(stream.mock.calls).toEqual([['SELECT 1 AS value']]);
  } finally {
    release.resolve();
    await Promise.all([first, second, third]);
  }
  const result = resultPayload(await third, bojDataframeQuery.output.parse);
  expect(result.rows).toEqual([{ value: 3 }]);
  expect(stream.mock.calls).toEqual([['SELECT 1 AS value'], ['SELECT 3 AS value']]);
});

async function stage(canvasId?: string, manifest = series) {
  const rows = async function* () {
    yield { ...identity, period: '2026-01', value: 150 };
    yield { ...identity, period: '2026-02', value: null };
    yield { ...identity, period: '2026-03', value: 156 };
  };
  const staged = await stageBojWindow(
    {
      ...(canvasId && { canvasId }),
      rows: rows(),
      series: manifest,
    },
    createMockContext(tenant),
  );
  if (staged.status !== 'staged') throw new Error(staged.hint);
  return staged.handle;
}

it('describes ordered column types and paginates a manifest containing an empty series', async () => {
  const { canvas_id, table_name } = await stage();
  const input = { canvas_id, table_name, limit: 1 };
  const first = resultPayload(
    await runToolContract(bojDataframeDescribe, input, { context: tenant }),
    bojDataframeDescribe.output.parse,
  );
  expect(first).toMatchObject({
    canvas_id,
    totalCount: 2,
    expires_at: expect.any(String),
    tables: [{ table_name, row_count: 3, series_count: 2, series: [series[0]] }],
  });
  const table = first.tables[0];
  expect(table?.columns.map(({ name, type }) => [name, type])).toEqual([
    ['db', 'VARCHAR'],
    ['code', 'VARCHAR'],
    ['name', 'VARCHAR'],
    ['unit', 'VARCHAR'],
    ['frequency', 'VARCHAR'],
    ['period', 'VARCHAR'],
    ['value', 'DOUBLE'],
    ['period_start', 'DATE'],
    ['period_end', 'DATE'],
  ]);
  const cursor = table?.next_cursor ?? '';
  const last = resultPayload(
    await runToolContract(bojDataframeDescribe, { ...input, cursor }, { context: tenant }),
    bojDataframeDescribe.output.parse,
  );
  expect(last.tables[0]?.series).toEqual([{ ...series[1], qualified_code: "FM08'EMPTY" }]);
  expect(last.tables[0]).not.toHaveProperty('next_cursor');
  expectToolError(
    await runToolContract(
      bojDataframeDescribe,
      { canvas_id, limit: 1, cursor },
      { context: tenant },
    ),
    'invalid_cursor',
    'Pass the table_name',
  );
  expectToolError(
    await runToolContract(
      bojDataframeDescribe,
      { ...input, table_name: 'unknown' },
      { context: tenant },
    ),
    'missing_table',
    'boj_dataframe_describe',
  );
});

it('treats blank table names and cursors as omitted and trims a padded table name', async () => {
  const { canvas_id, table_name } = await stage();
  const describe = async (input: { table_name?: string; cursor?: string }) =>
    resultPayload(
      await runToolContract(
        bojDataframeDescribe,
        { canvas_id, limit: 1, ...input },
        { context: tenant },
      ),
      bojDataframeDescribe.output.parse,
    );
  const listed = await describe({ table_name: ' ', cursor: '' });
  expect(listed.tables.map((table) => table.table_name)).toEqual([table_name]);
  expect(listed.tables[0]?.series).toEqual([{ ...series[0], qualified_code: "FM08'USD" }]);
  expect((await describe({ table_name: ` ${table_name} ` })).tables[0]?.table_name).toBe(
    table_name,
  );
  expect(
    resultPayload(
      await runToolContract(
        bojDataframeQuery,
        {
          canvas_id,
          sql: `SELECT period FROM ${table_name} ORDER BY period`,
          limit: 1,
          cursor: '',
        },
        { context: tenant },
      ),
      bojDataframeQuery.output.parse,
    ),
  ).toMatchObject({ rows: [{ period: '2026-01' }], has_more: true });
});

it('applies the manifest and SQL page caps to staged results', async () => {
  const empty = series[1];
  if (!empty) throw new Error('Expected empty-series fixture');
  const { canvas_id, table_name } = await stage(undefined, [
    ...series,
    ...Array.from({ length: 99 }, (_, index) => ({ ...empty, code: `EMPTY-${index}` })),
  ]);
  const input = { canvas_id, table_name, limit: 101 };
  const first = resultPayload(
    await runToolContract(bojDataframeDescribe, input, { context: tenant }),
    bojDataframeDescribe.output.parse,
  );
  expect(first.totalCount).toBe(101);
  expect(first).toMatchObject({ requested_limit: 101, applied_limit: 100 });
  expect(first.tables[0]?.series).toHaveLength(100);
  const last = resultPayload(
    await runToolContract(
      bojDataframeDescribe,
      {
        ...input,
        cursor: first.tables[0]?.next_cursor ?? '',
      },
      { context: tenant },
    ),
    bojDataframeDescribe.output.parse,
  );
  expect(last.tables[0]?.series.map(({ code }) => code)).toEqual(['EMPTY-98']);
  expect(last.tables[0]?.series[0]?.qualified_code).toBe("FM08'EMPTY-98");
  expect(last.tables[0]).not.toHaveProperty('next_cursor');
  const pastEnd = resultPayload(
    await runToolContract(
      bojDataframeDescribe,
      {
        ...input,
        cursor: encodeBojCanvasCursor(
          ['manifest', tenant.tenantId, canvas_id, table_name, 100],
          102,
        ),
      },
      { context: tenant },
    ),
    bojDataframeDescribe.output.parse,
  );
  expect(pastEnd.tables[0]?.series).toEqual([]);
  expect(pastEnd.tables[0]).not.toHaveProperty('next_cursor');

  const sql = `SELECT period, i FROM ${table_name} CROSS JOIN range(334) AS r(i) ORDER BY period, i`;
  const query = { canvas_id, sql, limit: 1001 };
  const full = resultPayload(
    await runToolContract(bojDataframeQuery, query, { context: tenant }),
    bojDataframeQuery.output.parse,
  );
  expect(full).toMatchObject({
    returned_count: 1000,
    has_more: true,
    requested_limit: 1001,
    applied_limit: 1000,
  });
  expect(full.rows).toHaveLength(1000);
  const tail = resultPayload(
    await runToolContract(
      bojDataframeQuery,
      {
        ...query,
        cursor: full.next_cursor ?? '',
      },
      { context: tenant },
    ),
    bojDataframeQuery.output.parse,
  );
  expect(tail).toMatchObject({
    returned_count: 2,
    has_more: false,
    rows: [{ period: '2026-03' }, { period: '2026-03' }],
  });
});

it('pages an ordered CTE through its exact final row and preserves nulls and projection order', async () => {
  const { canvas_id, table_name } = await stage();
  const sql = `WITH nested AS (SELECT period, value FROM ${table_name} ORDER BY period DESC) SELECT value, period FROM nested ORDER BY period; -- source order`;
  const read = async (cursor?: string) =>
    resultPayload(
      await runToolContract(
        bojDataframeQuery,
        { canvas_id, sql, limit: 1, ...(cursor && { cursor }) },
        { context: tenant },
      ),
      bojDataframeQuery.output.parse,
    );
  const first = await read();
  expect(first).toMatchObject({
    columns: ['value', 'period'],
    rows: [{ value: 150, period: '2026-01' }],
    returned_count: 1,
    has_more: true,
    truncated: false,
  });
  const middle = await read(first.next_cursor);
  expect(middle).toMatchObject({ rows: [{ value: null, period: '2026-02' }], has_more: true });
  const last = await read(middle.next_cursor);
  expect(last).toMatchObject({ rows: [{ value: 156, period: '2026-03' }], has_more: false });
  expect(last).not.toHaveProperty('next_cursor');
  const empty = resultPayload(
    await runToolContract(
      bojDataframeQuery,
      {
        canvas_id,
        sql: `SELECT period FROM ${table_name} WHERE value < 0`,
      },
      { context: tenant },
    ),
    bojDataframeQuery.output.parse,
  );
  expect(empty).toMatchObject({
    columns: ['period'],
    rows: [],
    returned_count: 0,
    has_more: false,
    truncated: false,
  });
  await stage(canvas_id);
  expectToolError(
    await runToolContract(
      bojDataframeQuery,
      {
        canvas_id,
        sql,
        limit: 1,
        cursor: first.next_cursor ?? '',
      },
      { context: tenant },
    ),
    'invalid_cursor',
    'without the cursor',
  );
});

it('notes unordered overflow when a nested ORDER BY does not order the output', async () => {
  const { canvas_id, table_name } = await stage();
  const sql = `SELECT period FROM (SELECT * FROM ${table_name} ORDER BY period) AS nested /* ORDER BY */`;
  const response = resultPayload(
    await runToolContract(bojDataframeQuery, { canvas_id, sql, limit: 1 }, { context: tenant }),
    bojDataframeQuery.output.parse,
  );
  expect(response).toMatchObject({
    returned_count: 1,
    has_more: true,
    truncated: true,
    hint: expect.stringContaining('top-level ORDER BY'),
  });
  expect(response).not.toHaveProperty('next_cursor');
});

it('keeps distinct aliases that look like DuckDB duplicate suffixes stable across pages', async () => {
  const { canvas_id, table_name } = await stage();
  const sql = `SELECT period AS x, value AS "x:1" FROM ${table_name} ORDER BY period`;
  const read = async (cursor?: string) =>
    resultPayload(
      await runToolContract(
        bojDataframeQuery,
        { canvas_id, sql, limit: 1, cursor },
        { context: tenant },
      ),
      bojDataframeQuery.output.parse,
    );
  const first = await read();
  expect(first.rows).toEqual([{ x: '2026-01', 'x:1': 150 }]);
  expect((await read(first.next_cursor)).rows).toEqual([{ x: '2026-02', 'x:1': null }]);
});

it.each(['period, period', 'value AS x, period AS x', 'period AS "x:7", value AS "x:7"'])(
  'rejects repeated names before issuing a cursor for %s',
  async (projection) => {
    const { canvas_id, table_name } = await stage();
    expectToolError(
      await runToolContract(
        bojDataframeQuery,
        {
          canvas_id,
          sql: `SELECT ${projection} FROM ${table_name} ORDER BY period`,
          limit: 1,
        },
        { context: tenant },
      ),
      'duplicate_column_alias',
      'distinct aliases',
    );
  },
);

it('rejects ambiguous result names and malformed SELECT input', async () => {
  const { canvas_id, table_name } = await stage();
  expectToolError(
    await runToolContract(
      bojDataframeQuery,
      {
        canvas_id,
        sql: `SELECT period AS dupe, value AS DUPE FROM ${table_name}`,
      },
      { context: tenant },
    ),
    'duplicate_column_alias',
    'distinct aliases',
  );
  expectToolError(
    await runToolContract(
      bojDataframeQuery,
      {
        canvas_id,
        sql: 'SELECT 1; SELECT 2',
      },
      { context: tenant },
    ),
    'invalid_sql',
    'boj_dataframe_describe',
  );
  expect(
    await runToolContract(
      bojDataframeQuery,
      {
        canvas_id,
        sql: 'SELECT 1',
        limit: 0,
      },
      { context: tenant },
    ),
  ).toMatchObject({
    isError: true,
    structuredContent: { error: { code: -32602 } },
  });
});

it('allows staged data queries and denies DuckDB metadata tables', async () => {
  const { canvas_id } = await stage();
  expectToolError(
    await runToolContract(
      bojDataframeQuery,
      {
        canvas_id,
        sql: 'SELECT table_name FROM information_schema.tables',
      },
      { context: tenant },
    ),
    'system_catalog_access',
    'Query only the staged dataframe tables',
  );
});

it('keeps staged manifests and table removal tenant-scoped', async () => {
  const { canvas_id, table_name } = await stage();
  const other = { tenantId: 'another-dataframe-fixture' };
  expectToolError(
    await runToolContract(bojDataframeDescribe, { canvas_id }, { context: other }),
    'canvas_not_found',
  );
  const drop = createBojDataframeDropTool(true);
  expect(
    resultPayload(
      await runToolContract(drop, { canvas_id, table_name }, { context: other }),
      drop.output.parse,
    ),
  ).toMatchObject({ removed: false });
  expect(
    resultPayload(
      await runToolContract(bojDataframeDescribe, { canvas_id }, { context: tenant }),
      bojDataframeDescribe.output.parse,
    ),
  ).toMatchObject({ tables: [{ table_name }] });
});

it('gates drop behind deployment opt-in and removes the table and manifest idempotently', async () => {
  const { canvas_id, table_name } = await stage();
  const input = { canvas_id, table_name };
  const drop = createBojDataframeDropTool(true);
  // Registration reads the disabledTool marker before a handler is available to clients.
  const disabled = createBojDataframeDropTool(false);
  expect(disabled).toEqual(
    disabledTool(drop, {
      reason: 'Removing staged tables is disabled on this deployment.',
      hint: 'BOJ_DATAFRAME_DROP_ENABLED=true',
    }),
  );
  expect(disabled).not.toEqual(drop);
  const sql = `SELECT period FROM ${table_name} ORDER BY period`;
  const first = resultPayload(
    await runToolContract(
      bojDataframeQuery,
      { canvas_id, sql, limit: 1 },
      {
        context: tenant,
      },
    ),
    bojDataframeQuery.output.parse,
  );
  expect(
    resultPayload(await runToolContract(drop, input, { context: tenant }), drop.output.parse),
  ).toMatchObject({ canvas_id, table_name, removed: true });
  expect(
    resultPayload(await runToolContract(drop, input, { context: tenant }), drop.output.parse),
  ).toMatchObject({ removed: false });
  const describe = resultPayload(
    await runToolContract(bojDataframeDescribe, { canvas_id }, { context: tenant }),
    bojDataframeDescribe.output.parse,
  );
  expect(describe).toMatchObject({ totalCount: 0, tables: [] });
  expectToolError(
    await runToolContract(
      bojDataframeQuery,
      {
        canvas_id,
        sql,
        limit: 1,
        cursor: first.next_cursor ?? '',
      },
      { context: tenant },
    ),
    'invalid_cursor',
  );
});

it('reports unavailable native staging with a usable recovery hint', async () => {
  const { canvas_id } = await stage();
  setBojCanvas(undefined);
  expectToolError(
    await runToolContract(bojDataframeQuery, { canvas_id, sql: 'SELECT 1' }, { context: tenant }),
    'canvas_unavailable',
    'CANVAS_PROVIDER_TYPE=duckdb',
  );
});
