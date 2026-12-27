/** Observation and Tankan workflows over BOJ wire fixtures, the real catalog and the real spool. */

import * as filesystem from 'node:fs/promises';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from '@cyanheads/mcp-ts-core';
import { createCanvasService, type DataCanvas } from '@cyanheads/mcp-ts-core/canvas';
import { parseConfig, resetConfig } from '@cyanheads/mcp-ts-core/config';
import { createMockContext, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterAll, afterEach, beforeEach, expect, it, vi } from 'vitest';
import { bojDataframeDescribe } from '@/mcp-server/tools/definitions/boj-dataframe-describe.tool.js';
import { bojDataframeQuery } from '@/mcp-server/tools/definitions/boj-dataframe-query.tool.js';
import { bojGetSeriesObservations } from '@/mcp-server/tools/definitions/boj-get-series-observations.tool.js';
import { bojGetTankan } from '@/mcp-server/tools/definitions/boj-get-tankan.tool.js';
import { bojListReference } from '@/mcp-server/tools/definitions/boj-list-reference.tool.js';
import { bojSearchSeries } from '@/mcp-server/tools/definitions/boj-search-series.tool.js';
import { setBojCanvas } from '@/services/boj-canvas.js';
import { BOJ_DATABASES } from '@/services/boj-databases.js';
import { closeObservationSpools, runBojObservations } from '@/services/boj-observations.js';
import { closeCatalog, getCatalog } from '@/services/boj-runtime.js';
import {
  dataResponse,
  dataRow,
  expectToolError,
  metadataResponse,
  metadataRow,
  resultPayload,
} from '../helpers/boj-fixtures.js';

vi.mock('node:fs/promises', { spy: true });

const storage = vi.hoisted(() => {
  const defaults = {
    workspaces: 4,
    tenantWorkspaces: 4,
    workspaceBytes: 64 * 1024 ** 2,
    tenantBytes: 64 * 1024 ** 2,
    totalBytes: 64 * 1024 ** 2,
  };
  return { defaults, limits: { ...defaults }, directory: '' };
});

vi.mock('@/services/boj-observations-spool.js', async (loadOriginal) => {
  const original = await loadOriginal<typeof import('@/services/boj-observations-spool.js')>();
  const { mkdtempSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  storage.directory = mkdtempSync(join(tmpdir(), 'boj-observation-spool-fixture-'));
  return {
    ...original,
    ObservationSpoolPool: class extends original.ObservationSpoolPool {
      constructor() {
        super(storage.limits, storage.directory);
      }
    },
  };
});

type Metadata = ReturnType<typeof metadataRow>;
type ObservationCall = Parameters<typeof runToolContract<typeof bojGetSeriesObservations>>[1];
type TankanCall = Parameters<typeof runToolContract<typeof bojGetTankan>>[1];

const tenant = { tenantId: 'observations-fixture' };
const contract = { context: tenant };
let directory: string;
let clock = 0;
let day = 0;
let canvas: DataCanvas | undefined;
let catalogs: Map<string, Metadata[]>;
const failedCatalogs = new Set<string>();
let respond: (url: URL) => Response;
let requests: URL[];

beforeEach(async () => {
  Object.assign(storage.limits, storage.defaults);
  directory = await mkdtemp(join(tmpdir(), 'boj-observations-test-'));
  vi.stubEnv('BOJ_CATALOG_DIR', directory);
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(Date.UTC(2026, 10, 30 + day++));
  clock += 3_600_000;
  vi.spyOn(performance, 'now').mockImplementation(() => clock);
  catalogs = new Map();
  failedCatalogs.clear();
  requests = [];
  respond = (url) => {
    throw new Error(`Unexpected data request: ${url.pathname}`);
  };
  vi.stubGlobal(
    'fetch',
    vi.fn((url: URL) => {
      clock += 2_000;
      if (url.pathname.endsWith('/getMetadata')) {
        const db = url.searchParams.get('db') ?? '';
        return metadataResponse(failedCatalogs.has(db) ? 'WRONG' : db, catalogs.get(db) ?? []);
      }
      requests.push(url);
      return respond(url);
    }),
  );
});

afterAll(() => rm(storage.directory, { recursive: true, force: true }));

afterEach(async () => {
  setBojCanvas(undefined);
  try {
    await Promise.all([
      closeCatalog(),
      closeObservationSpools(),
      canvas?.shutdown(createMockContext(tenant)),
    ]);
  } finally {
    canvas = undefined;
    resetConfig();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    await rm(directory, { recursive: true, force: true });
  }
});

async function observe(input: ObservationCall) {
  return resultPayload(
    await runToolContract(bojGetSeriesObservations, input, contract),
    bojGetSeriesObservations.output.parse,
  );
}

async function tankan(input: TankanCall) {
  return resultPayload(
    await runToolContract(bojGetTankan, input, contract),
    bojGetTankan.output.parse,
  );
}

it('preserves the reference path minimum and ignores blank optional strings', async () => {
  expect(z.toJSONSchema(bojListReference.input, { io: 'input' })).toMatchObject({
    properties: { layer: { anyOf: [{ minItems: 1, maxItems: 5 }, { type: 'string' }] } },
  });
  const result = await runToolContract<Parameters<typeof runToolContract>[0]>(bojListReference, {
    topic: 'databases',
    layer: '',
    dimension: '',
  });
  expect(resultPayload(result, bojListReference.output.parse)).toMatchObject({ total: 50 });
});

it('treats an empty reference path as an omitted filter', async () => {
  const result = await runToolContract(bojListReference, { topic: 'databases', layer: [] });
  expect(resultPayload(result, bojListReference.output.parse)).toMatchObject({ total: 50 });
});

it('keeps array constraints, form defaults and strict nested selector validation', async () => {
  expect(z.toJSONSchema(bojGetTankan.input, { io: 'input' })).toMatchObject({
    properties: {
      industries: { minItems: 1, default: ['1000', '2000'] },
      sizes: { minItems: 1, default: ['1'] },
      horizons: { minItems: 1, default: ['0', '1'] },
    },
  });
  expect(z.toJSONSchema(bojGetSeriesObservations.input, { io: 'input' })).toMatchObject({
    properties: {
      codes: { minItems: 1 },
      branch: { additionalProperties: false, required: ['db', 'layer', 'frequency'] },
    },
  });
  for (const args of [
    { codes: [' '] },
    { codes: ['ONE'], branch: { db: 'CO', layer: '', frequency: '' } },
    { codes: ['ONE'], branch: { extra: '' } },
  ]) {
    expect(await runToolContract(bojGetSeriesObservations, args)).toMatchObject({
      isError: true,
      structuredContent: { error: { code: -32602 } },
    });
  }
  for (const field of ['sizes', 'horizons', 'industries']) {
    expectToolError(
      await runToolContract(bojGetTankan, { [field]: [''] }),
      'invalid_tankan_dimension',
      'boj_list_reference',
    );
  }
  expect(fetch).not.toHaveBeenCalled();
});

it('advertises discovery, lookup scope, resolution and roster paging on their selectors', () => {
  const { properties } = z.toJSONSchema(bojGetSeriesObservations.input, { io: 'input' });
  for (const [field, terms] of Object.entries({
    codes: [
      'exactly one',
      'qualified_code',
      'boj_search_series',
      'CO',
      '49',
      '250',
      'normalized',
      'unprocessed_codes',
      'series_limit',
    ],
    branch: ['exactly one', 'boj_list_reference', 'layers', 'path', 'layer', 'frequencies'],
  }))
    for (const term of terms)
      expect
        .soft(properties?.[field])
        .toMatchObject({ description: expect.stringContaining(term) });
});

it('ignores empty form selectors and preserves useful selections', async () => {
  catalogs.set('FM08', [metadataRow('USD')]);
  respond = (url) => dataResponse(url, [dataRow('USD', 'MONTHLY', [202601], [1])]);
  const selected = { codes: ["FM08'USD"] };
  for (const branch of [
    {},
    { db: '', frequency: '', layer: '' },
    { db: ' ', frequency: '', layer: [] },
  ]) {
    expect(await observe({ ...selected, branch })).toEqual(await observe(selected));
  }
  expect(
    await observe({ codes: [], branch: { db: 'fm08', frequency: ' MONTHLY ', layer: [1] } }),
  ).toMatchObject({ series: [{ code: 'USD' }], applied_series_limit: 1 });
  const invalid = await runToolContract(bojGetSeriesObservations, {
    codes: [],
    branch: { db: '', frequency: '', layer: [] },
  });
  expect(invalid.content).toMatchObject([
    { text: expect.stringContaining('Supply exactly one of codes or branch.') },
  ]);
});

it('applies Tankan defaults to omitted and empty form lists alike', async () => {
  expect(await tankan({ industries: [], sizes: [], horizons: [] })).toEqual(await tankan({}));
});

it('paginates a full Tankan panel at 250 and reports unavailable tuples once', async () => {
  const industries = resultPayload(
    await runToolContract(bojListReference, {
      topic: 'tankan_codes',
      dimension: 'industry',
      limit: 100,
    }),
    bojListReference.output.parse,
  ).entries.flatMap(({ code }) => (code ? [code] : []));
  const sizes = ['0', '1', '2', '3'];
  const codes = industries
    .flatMap((industry) =>
      sizes.flatMap((size) =>
        ['0', '1'].map((horizon) => `TK99F${industry}601GCQ${horizon}${size}000`),
      ),
    )
    .slice(0, 340);
  catalogs.set(
    'CO',
    codes.map((code) =>
      metadataRow(code, { FREQUENCY: 'QUARTERLY', END_OF_THE_TIME_SERIES: 202604 }),
    ),
  );
  respond = (url) =>
    dataResponse(
      url,
      (url.searchParams.get('code') ?? '')
        .split(',')
        .map((code) => dataRow(code, 'QUARTERLY', [202601], [3])),
    );
  const input = { industries, sizes, series_limit: 251 };
  const first = await tankan(input);
  expect(first).toMatchObject({
    series_total: 340,
    requested_series_limit: 251,
    applied_series_limit: 250,
    notice: expect.stringContaining('250'),
  });
  expect(first.unavailable).toHaveLength(132);
  expect(first).not.toHaveProperty('unavailable_count');
  expect(first.series?.map((row) => row.code)).toEqual(codes.slice(0, 250));
  const second = await tankan({ ...input, series_limit: 250, cursor: first.next_selection_cursor });
  expect(second).toMatchObject({ unavailable_count: 132, next_selection_cursor: null });
  expect(second).not.toHaveProperty('unavailable');
  expect(second).not.toHaveProperty('notice');
  expect(second.series?.map((row) => row.code)).toEqual(codes.slice(250));
});

it('uses the normalized default across collection, inline and selection cursors', async () => {
  const codes = Array.from({ length: 11 }, (_, i) => `FX${i}`);
  catalogs.set(
    'FM08',
    codes.map((code) => metadataRow(code)),
  );
  respond = (url) => {
    const selected = url.searchParams.get('code')?.split(',') ?? [];
    const first = selected.length > 1 && !url.searchParams.has('startPosition');
    clock += 8000;
    return dataResponse(
      url,
      (first ? selected.slice(0, 1) : selected.length === 1 ? selected : selected.slice(1)).map(
        (code) => dataRow(code, 'MONTHLY', [202601, 202602], [2, 3]),
      ),
      { NEXTPOSITION: first ? 2 : null },
    );
  };
  const input = { codes: codes.map((code) => `FM08'${code}`), limit: 1 };
  const collecting = await observe(input);
  expect(collecting).toMatchObject({
    status: 'collecting',
    requested_series_limit: 10,
    applied_series_limit: 10,
  });
  for (const field of ['databases', 'notes', 'forecast_note'])
    expect(collecting).not.toHaveProperty(field);
  const first = await observe({ ...input, cursor: collecting.cursor });
  expect(first.series?.map((row) => row.code)).toEqual(codes.slice(0, 10));
  const older = await observe({ ...input, cursor: first.next_cursor });
  expect(older).toMatchObject({ returned_count: 10, next_cursor: null });
  for (const cursor of [collecting.cursor, first.next_cursor, first.next_selection_cursor]) {
    expectToolError(
      await runToolContract(
        bojGetSeriesObservations,
        { ...input, series_limit: 9, cursor },
        contract,
      ),
      'cursor_mismatch',
      'without a cursor',
    );
  }
  expect(await observe({ ...input, cursor: first.next_selection_cursor })).toMatchObject({
    series: [{ code: 'FX10' }],
    next_selection_cursor: null,
  });
});

it('groups exact notes and publications per emitted slice across databases', async () => {
  const pair = { NOTES: 'Source\ntext', NOTES_J: '注' };
  catalogs.set('FM08', [
    metadataRow('SAME', pair),
    metadataRow('TWO', { ...pair, NOTES_J: '別' }),
    metadataRow('THREE', { NOTES: 'English' }),
    metadataRow('NONE', { START_OF_THE_TIME_SERIES: '', END_OF_THE_TIME_SERIES: '000000' }),
  ]);
  catalogs.set('MD09', [metadataRow('SAME', pair), metadataRow('JA', { NOTES_J: '日本語' })]);
  respond = (url) =>
    dataResponse(
      url,
      (url.searchParams.get('code') ?? '')
        .split(',')
        .map((code) =>
          code === 'JA'
            ? dataRow(code, 'MONTHLY', [202601, 202602], [1, 2])
            : dataRow(code, 'MONTHLY', [202601], [1]),
        ),
    );
  const input = {
    codes: [
      "FM08'SAME",
      'fm08’same',
      'FM08＇same',
      "MD09'SAME",
      "FM08'TWO",
      "FM08'THREE",
      "FM08'NONE",
      "MD09'JA",
      "MD09'MISS",
    ],
    limit: 1,
  };
  const first = await observe(input);
  expect(first).toMatchObject({
    requested_series_limit: 7,
    applied_series_limit: 7,
    not_found: ["MD09'MISS"],
  });
  expect(first.databases).toEqual(
    ['FM08', 'MD09'].map((db) => ({ db, publication: '2026-11-30T09:00:00+09:00' })),
  );
  expect(first.notes).toEqual([
    { notes: 'Source\ntext', notesJa: '注', codes: ["FM08'SAME", "MD09'SAME"] },
    { notes: 'Source\ntext', notesJa: '別', codes: ["FM08'TWO"] },
    { notes: 'English', notesJa: '', codes: ["FM08'THREE"] },
    { notes: '', notesJa: '日本語', codes: ["MD09'JA"] },
  ]);
  for (const row of first.series ?? [])
    for (const field of ['notes', 'notesJa', 'publication', 'start', 'end'])
      expect(row).not.toHaveProperty(field);
  expect(first.series?.[4]).toMatchObject({ recorded_start: null, recorded_end: null });
  expect(await observe({ ...input, cursor: first.next_cursor })).toMatchObject({
    series: [{ code: 'JA' }],
    databases: [{ db: 'MD09' }],
    notes: [{ codes: ["MD09'JA"] }],
  });
});

it('explains quarterly forecasts only in slices that contain them', async () => {
  const actual = 'TK99F1000601GCQ01000',
    forecast = 'TK99F1000601GCQ11000',
    fiscal = 'TK99F1000308AFY11000';
  const quarter = { FREQUENCY: 'QUARTERLY', END_OF_THE_TIME_SERIES: 202604 };
  catalogs.set('CO', [
    metadataRow(actual, quarter),
    metadataRow(forecast, quarter),
    metadataRow(fiscal, {
      FREQUENCY: 'ANNUAL(MAR)',
      START_OF_THE_TIME_SERIES: 2025,
      END_OF_THE_TIME_SERIES: 2026,
    }),
  ]);
  catalogs.set('FM08', [metadataRow(forecast, quarter)]);
  respond = (url) =>
    dataResponse(
      url,
      (url.searchParams.get('code')?.split(',') ?? [actual, forecast]).map((code) =>
        code === actual
          ? dataRow(code, 'QUARTERLY', [202601, 202602], [1, 2])
          : code === fiscal
            ? dataRow(code, 'ANNUAL(MAR)', [2025], [1])
            : dataRow(code, 'QUARTERLY', [202602], [3]),
      ),
    );
  const input = { codes: [actual, forecast, `CO'${forecast}`], limit: 1 };
  const pending = await observe(input);
  expect(pending).toMatchObject({
    status: 'catalog_loading',
    requested_series_limit: 3,
    applied_series_limit: 3,
  });
  for (const field of ['databases', 'notes', 'forecast_note'])
    expect(pending).not.toHaveProperty(field);
  await getCatalog().resolveCodes([`CO'${forecast}`, "FM08'MISS"], new AbortController().signal);
  const first = await observe(input);
  expect(first).toMatchObject({
    series_total: 2,
    requested_series_limit: 3,
    forecast_note: expect.stringContaining('same quarter'),
  });
  expect(await observe({ ...input, cursor: first.next_cursor })).not.toHaveProperty(
    'forecast_note',
  );
  expect(await observe({ ...input, series_limit: 1 })).not.toHaveProperty('forecast_note');
  expect(await observe({ codes: [fiscal, `FM08'${forecast}`] })).not.toHaveProperty(
    'forecast_note',
  );
  expect(
    await observe({ branch: { db: 'CO', layer: [1], frequency: 'Q' }, series_limit: 2 }),
  ).toMatchObject({ forecast_note: first.forecast_note });
  expect(await tankan({ industries: ['1000'] })).toMatchObject({
    forecast_note: first.forecast_note,
  });
});

it('keeps Tankan diagnostics tied to the roster across delayed and inline pages', async () => {
  const codes = [
    'TK99F1000601GCQ01000',
    'TK99F1000601GCQ11000',
    'TK99F2000601GCQ01000',
    'TK99F2000601GCQ11000',
  ];
  catalogs.set(
    'CO',
    codes.map((code) =>
      metadataRow(code, {
        FREQUENCY: 'QUARTERLY',
        END_OF_THE_TIME_SERIES: 202604,
        NOTES: 'Survey',
      }),
    ),
  );
  respond = (url) => {
    clock += 8000;
    const page = url.searchParams.has('startPosition') ? 1 : 0;
    const code = url.searchParams.get('code')?.split(',')[page] ?? '';
    return dataResponse(url, [dataRow(code, 'QUARTERLY', [202601, 202602], [1, 2])], {
      NEXTPOSITION: page === 0 ? 2 : null,
    });
  };
  const input = { series_limit: 2, limit: 1 };
  const first = await tankan(input);
  const ready = await tankan({ ...input, cursor: first.cursor });
  const older = await tankan({ ...input, cursor: ready.next_cursor });
  expect(first).toMatchObject({ status: 'collecting' });
  for (const page of [first, ready, older]) {
    expect(page.unavailable).toEqual([]);
    expect(page).not.toHaveProperty('unavailable_count');
  }
  const second = await tankan({ ...input, cursor: ready.next_selection_cursor });
  const complete = await tankan({ ...input, cursor: second.cursor });
  const last = await tankan({ ...input, cursor: complete.next_cursor });
  expect(second).toMatchObject({ status: 'collecting' });
  for (const page of [second, complete, last]) {
    expect(page.unavailable_count).toBe(0);
    expect(page).not.toHaveProperty('unavailable');
  }
  expect(last).toMatchObject({
    next_cursor: null,
    next_selection_cursor: null,
    notes: [{ codes: codes.slice(2).map((code) => `CO'${code}`) }],
  });
});

it('reports a Tankan series removed upstream after resuming collection', async () => {
  const removed = 'TK99F1000601GCQ01000';
  const retained = 'TK99F1000601GCQ11000';
  const quarterly = {
    FREQUENCY: 'QUARTERLY',
    START_OF_THE_TIME_SERIES: 202601,
    END_OF_THE_TIME_SERIES: 202604,
  };
  const survivor = metadataRow(retained, quarterly);
  catalogs.set('CO', [metadataRow(removed, quarterly), survivor]);
  respond = (url) => {
    if (url.searchParams.get('code')?.includes(removed)) {
      catalogs.set('CO', [survivor]);
      clock += 8_000;
      return Response.json(
        {
          STATUS: 400,
          MESSAGEID: 'M181013E',
          MESSAGE: 'Unknown series at position: 1',
          DATE: '2026-11-30T09:00:00+09:00',
        },
        { status: 400 },
      );
    }
    expect(url.searchParams.get('code')).toBe(retained);
    return dataResponse(url, [dataRow(retained, 'QUARTERLY', [202601], [1])]);
  };
  const input = { industries: ['1000'], start_date: '2026-Q1', end_date: '2026-Q1' };
  const partial = await tankan(input);
  expect(partial).toMatchObject({ status: 'collecting', cursor: expect.any(String) });
  const complete = await tankan({ ...input, cursor: partial.cursor ?? '' });
  expect(complete).toMatchObject({
    status: 'ready',
    series: [{ code: retained, observations: [{ date: '2026-Q1', value: 1 }] }],
    not_found: [`CO'${removed}`],
    deferred_codes: [],
    next_selection_cursor: null,
    hint: expect.stringContaining('boj_search_series'),
  });
  expect(requests).toHaveLength(2);
});

it('advertises only the observation output fields each tool can emit', () => {
  const series = Object.keys(z.toJSONSchema(bojGetSeriesObservations.output).properties ?? {});
  const tankan = Object.keys(z.toJSONSchema(bojGetTankan.output).properties ?? {});
  expect(series.filter((key) => !tankan.includes(key)).sort()).toEqual([
    'available_frequencies',
    'next_source_position',
    'unprocessed_codes',
    'unprocessed_hint',
  ]);
  expect(tankan.filter((key) => !series.includes(key))).toEqual([
    'unavailable',
    'unavailable_count',
  ]);
  const otherLayers = 'properties.series.items.properties.other_layers';
  expect(z.toJSONSchema(bojSearchSeries.output)).toHaveProperty(otherLayers);
  for (const output of [bojGetSeriesObservations.output, bojGetTankan.output]) {
    const schema = z.toJSONSchema(output);
    expect.soft(schema).not.toHaveProperty(otherLayers);
    expect(schema).toMatchObject({
      properties: {
        series: {
          items: {
            properties: {
              recorded_start: { type: ['string', 'null'] },
              recorded_end: { type: ['string', 'null'] },
            },
          },
        },
      },
    });
  }
  for (const fields of [series, tankan]) {
    expect(fields).toEqual(
      expect.arrayContaining([
        'cursor',
        'pages_collected',
        'series_collected',
        'ready',
        'missing',
        'failed',
        'not_found',
        'deferred_codes',
        'next_selection_cursor',
        'next_cursor',
        'staged',
      ]),
    );
  }
});

it('preserves padded and blank date bounds and suppresses hints for a branch without frequencies', async () => {
  catalogs.set('FM08', [metadataRow('USD'), metadataRow('', { LAYER1: 5, LAYER2: 0 })]);
  respond = (url) => dataResponse(url, [dataRow('USD', 'MONTHLY', [202601, 202602], [1, 2])]);
  const input = { codes: ["FM08'USD"], end_date: '2026-02' };
  expect(await observe({ ...input, start_date: ' \t ', end_date: ' 2026-02 ' })).toEqual(
    await observe(input),
  );
  const empty = await observe({ branch: { db: 'FM08', layer: [5], frequency: 'D' } });
  expect(empty).toMatchObject({
    status: 'ready',
    series: [],
    available_frequencies: [],
    notes: [],
    databases: [],
  });
  expect(empty).not.toHaveProperty('forecast_note');
  expect(empty).not.toHaveProperty('hint');
});

it('advertises flag-free date patterns for both observation tools', () => {
  for (const tool of [bojGetSeriesObservations, bojGetTankan]) {
    const { properties } = z.toJSONSchema(tool.input, { io: 'input' });
    for (const field of ['start_date', 'end_date']) {
      const schema = z.object({ pattern: z.string() }).parse(properties?.[field]);
      const pattern = new RegExp(schema.pattern);
      for (const bound of [
        '',
        ' \t ',
        '2026',
        '2026-01',
        '2026-01-01',
        ' 2026-q1 ',
        '2026-H2',
        '2026-h1',
        '2026-Q4',
      ])
        expect(pattern.test(bound)).toBe(true);
      for (const bound of ['202601', '2026-Q5', '2026-H3']) expect(pattern.test(bound)).toBe(false);
    }
  }
});

it('resumes an uppercase observation cursor with equivalent lowercase bounds', async () => {
  catalogs.set('FM08', [metadataRow('USD')]);
  respond = (url) =>
    dataResponse(url, [dataRow('USD', 'MONTHLY', [202601, 202602, 202604], [1, 2, 4])]);
  const input = { codes: ["FM08'USD"], start_date: '2026-Q1', end_date: '2026-H1', limit: 1 };
  const first = await observe(input);
  expect(first).toMatchObject({
    series: [{ observations: [{ date: '2026-04', value: 4 }] }],
    next_cursor: expect.any(String),
  });
  expect(
    await observe({
      ...input,
      start_date: ' 2026-q1 ',
      end_date: '2026-h1',
      cursor: first.next_cursor ?? '',
    }),
  ).toMatchObject({
    series: [{ observations: [{ date: '2026-02', value: 2 }] }],
    next_cursor: expect.any(String),
  });
});

it('preserves typed period recovery for malformed or reversed windows on both tools', async () => {
  for (const bounds of [
    { start_date: '202601' },
    { end_date: '2026-02-29' },
    { start_date: '2026-Q4', end_date: '2026-H1' },
  ]) {
    expectToolError(
      await runToolContract(bojGetSeriesObservations, { codes: ["FM08'USD"], ...bounds }, contract),
      'invalid_period',
      'YYYY',
    );
    expectToolError(
      await runToolContract(bojGetTankan, bounds, contract),
      'invalid_period',
      'YYYY',
    );
  }
});

it('gives distinct recovery for malformed codes and invalid layer paths', async () => {
  expectToolError(
    await runToolContract(bojGetSeriesObservations, { codes: ["FM08'USD,FM08'EUR"] }, contract),
    'invalid_code',
    "DB'CODE",
  );
  expectToolError(
    await runToolContract(
      bojGetSeriesObservations,
      { branch: { db: 'FM08', layer: ['*', 1], frequency: 'D' } },
      contract,
    ),
    'invalid_layer',
    'positive integer',
  );
  expect(vi.mocked(fetch)).not.toHaveBeenCalled();
});

it('returns empty windows without creating observation scratch directories', async () => {
  catalogs.set('FM08', []);
  await getCatalog().resolveCodes(["FM08'ABSENT"], new AbortController().signal);
  vi.mocked(filesystem.mkdtemp).mockClear();
  vi.mocked(filesystem.open).mockClear();
  const result = await observe({ codes: ["FM08'ABSENT"] });
  expect(result).toMatchObject({ status: 'ready', series: [], not_found: ["FM08'ABSENT"] });
  expect(filesystem.mkdtemp).not.toHaveBeenCalled();
  expect(filesystem.open).not.toHaveBeenCalled();
});

it('retrieves observations using the qualified identifier from search and only its catalog', async () => {
  catalogs.set('FM08', [metadataRow('FXERD01')]);
  respond = (url) => dataResponse(url, [dataRow('FXERD01', 'MONTHLY', [202601], [156])]);
  const match = resultPayload(
    await runToolContract(bojSearchSeries, { query: "FM08'FXERD01" }, contract),
    bojSearchSeries.output.parse,
  ).series[0];
  expect(match).toMatchObject({ db: 'FM08', code: 'FXERD01', qualified_code: "FM08'FXERD01" });
  if (!match?.qualified_code) throw new Error('Expected a qualified series identifier.');
  expect(await observe({ codes: [match.qualified_code] })).toMatchObject({
    series: [{ qualified_code: "FM08'FXERD01", observations: [{ date: '2026-01', value: 156 }] }],
  });
  expect(
    vi.mocked(fetch).mock.calls.map(([url]) => new URL(String(url)).searchParams.get('db')),
  ).toEqual(['FM08', 'FM08']);
});

it('shares scoped observation cursors and deduplicates before applying the code cap', async () => {
  catalogs.set('FM08', [metadataRow('ONE'), metadataRow('TWO')]);
  respond = (url) =>
    dataResponse(
      url,
      (url.searchParams.get('code') ?? '')
        .split(',')
        .map((code) => dataRow(code, 'MONTHLY', [202601], [1])),
    );
  const duplicates = Array.from({ length: 249 }, (_, i) => `FM08'ABSENT-${i}`);
  const first = await observe({
    codes: ["FM08'ONE", 'fm08’one', 'FM08＇ONE', "FM08'TWO", ...duplicates],
    series_limit: 1,
  });
  expect(first).toMatchObject({
    series: [{ db: 'FM08', code: 'ONE' }],
    series_total: 2,
    unprocessed_codes: ["FM08'ABSENT-248"],
  });
  expect(
    await observe({
      codes: ['fm08＇one', 'FM08’Two', ...duplicates],
      series_limit: 1,
      cursor: first.next_selection_cursor ?? '',
    }),
  ).toMatchObject({
    series: [{ db: 'FM08', code: 'TWO' }],
    next_selection_cursor: null,
  });
});

it('reserves admission before selection and releases it when selection is cancelled', async () => {
  storage.limits.tenantWorkspaces = 1;
  const controller = new AbortController();
  const entered = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const waiting = vi.fn(async () => {
    entered.resolve();
    await resume.promise;
    return { rows: [], total: 0, generation: 'fixture', stale: [] };
  });
  const select = vi.fn(async () => ({ rows: [], total: 0, generation: 'fixture', stale: [] }));
  const first = runBojObservations(
    'boj_get_series_observations',
    {},
    {},
    waiting,
    createMockContext({ ...tenant, signal: controller.signal }),
  );
  const cancelled = expect(first).rejects.toMatchObject({ name: 'AbortError' });
  try {
    await entered.promise;
    expectToolError(
      await runToolContract(bojGetSeriesObservations, { codes: ["FM08'ABSENT"] }, contract),
      'observation_workspace_busy',
    );
    expect(
      await runBojObservations(
        'boj_get_series_observations',
        {},
        {},
        select,
        createMockContext({ tenantId: 'other-fixture' }),
      ),
    ).toMatchObject({ status: 'ready', series: [] });
  } finally {
    controller.abort();
    resume.resolve();
    await cancelled;
  }
  expect(
    await runBojObservations(
      'boj_get_series_observations',
      {},
      {},
      select,
      createMockContext(tenant),
    ),
  ).toMatchObject({ status: 'ready', series: [] });
});

it('releases the first-call reservation when the catalog is cold or selection fails', async () => {
  storage.limits.workspaces = 1;
  const context = createMockContext(tenant);
  const unavailable = await runBojObservations(
    'boj_get_series_observations',
    {},
    {},
    async () => ({ status: 'catalog_loading', failed: [], missing: ['FM08'], ready: [] }),
    context,
  );
  expect(unavailable).toMatchObject({ status: 'catalog_loading', missing: ['FM08'] });
  const failure = new Error('Fixture selection failure.');
  await expect(
    runBojObservations(
      'boj_get_series_observations',
      {},
      {},
      async () => {
        throw failure;
      },
      context,
    ),
  ).rejects.toBe(failure);
  expect(
    await runBojObservations(
      'boj_get_series_observations',
      {},
      {},
      async () => ({ rows: [], total: 0, generation: 'fixture', stale: [] }),
      context,
    ),
  ).toMatchObject({ status: 'ready', series: [] });
  expect(await filesystem.readdir(storage.directory)).toEqual([]);
});

it('reports disk capacity before opening a file and accepts a narrower observation window', async () => {
  storage.limits.workspaceBytes = 45;
  catalogs.set('FM08', [metadataRow('MONTHLY')]);
  respond = (url) => dataResponse(url, [dataRow('MONTHLY', 'MONTHLY', [202601, 202602], [1, 2])]);
  const input = { codes: ["FM08'MONTHLY"] };
  vi.mocked(filesystem.open).mockClear();
  expectToolError(
    await runToolContract(bojGetSeriesObservations, input, contract),
    'observation_workspace_capacity',
    'narrow the date range',
  );
  expect(
    vi
      .mocked(filesystem.open)
      .mock.calls.some(([path]) => typeof path === 'string' && path.startsWith(storage.directory)),
  ).toBe(false);
  expect(await observe({ ...input, end_date: '2026-01' })).toMatchObject({
    status: 'ready',
    series: [{ observations: [{ date: '2026-01', value: 1 }] }],
  });
  expect(await filesystem.readdir(storage.directory)).toEqual([]);
});

it('holds admission and allocated bytes until a failed disposal can be retried', async () => {
  storage.limits.tenantWorkspaces = 1;
  storage.limits.totalBytes = 100;
  catalogs.set('FM08', [metadataRow('MONTHLY')]);
  respond = (url) => dataResponse(url, [dataRow('MONTHLY', 'MONTHLY', [202601, 202602], [1, 2])]);
  const input = { codes: ["FM08'MONTHLY"], limit: 1 };
  const actual = await vi.importActual<typeof filesystem>('node:fs/promises');
  let allowClose = false;
  vi.mocked(filesystem.open).mockImplementation(async (...args) => {
    const file = await actual.open(...args);
    if (typeof args[0] === 'string' && args[0].startsWith(storage.directory)) {
      const close = file.close.bind(file);
      vi.spyOn(file, 'close').mockImplementation(async () => {
        if (!allowClose) throw new Error('Fixture close failure.');
        await close();
      });
    }
    return file;
  });
  try {
    const first = await observe(input);
    expect(first.next_cursor).toBeTypeOf('string');
    expect(await filesystem.readdir(storage.directory)).toEqual([]);
    vi.setSystemTime(Date.now() + 31 * 60_000);
    expectToolError(
      await runToolContract(bojGetSeriesObservations, input, contract),
      'observation_workspace_busy',
    );
    expectToolError(
      await runToolContract(bojGetSeriesObservations, input, {
        context: { tenantId: 'other-fixture' },
      }),
      'observation_workspace_capacity',
      'after active windows expire',
    );
  } finally {
    allowClose = true;
  }
  expect(await observe(input)).toMatchObject({ status: 'ready', returned_count: 1 });
});

it('limits aggregate disk use per tenant while other tenants can collect', async () => {
  storage.limits.tenantBytes = 100;
  catalogs.set('FM08', [metadataRow('MONTHLY')]);
  respond = (url) => dataResponse(url, [dataRow('MONTHLY', 'MONTHLY', [202601, 202602], [1, 2])]);
  const input = { codes: ["FM08'MONTHLY"], limit: 1 };
  expect(await observe(input)).toMatchObject({ status: 'ready', returned_count: 1 });
  expectToolError(
    await runToolContract(bojGetSeriesObservations, input, contract),
    'observation_workspace_capacity',
    'reduce series_limit',
  );
  expect(
    resultPayload(
      await runToolContract(bojGetSeriesObservations, input, {
        context: { tenantId: 'other-fixture' },
      }),
      bojGetSeriesObservations.output.parse,
    ),
  ).toMatchObject({ status: 'ready', returned_count: 1 });
});

it('keeps a failed unlink pending and never writes observations to a named file', async () => {
  storage.limits.tenantWorkspaces = 1;
  catalogs.set('FM08', [metadataRow('MONTHLY')]);
  respond = (url) => dataResponse(url, [dataRow('MONTHLY', 'MONTHLY', [202601], [1])]);
  const input = { codes: ["FM08'MONTHLY"] };
  const actual = await vi.importActual<typeof filesystem>('node:fs/promises');
  let allowUnlink = false;
  vi.mocked(filesystem.unlink).mockImplementation(async (path) => {
    if (typeof path === 'string' && path.startsWith(storage.directory) && !allowUnlink) {
      throw new Error('Fixture unlink failure.');
    }
    await actual.unlink(path);
  });
  try {
    expect((await runToolContract(bojGetSeriesObservations, input, contract)).isError).toBe(true);
    const entries = await filesystem.readdir(storage.directory);
    expect(entries).toHaveLength(1);
    expect(await filesystem.stat(join(storage.directory, entries[0]!))).toMatchObject({ size: 0 });
    expectToolError(
      await runToolContract(bojGetSeriesObservations, input, contract),
      'observation_workspace_busy',
    );
  } finally {
    allowUnlink = true;
  }
  expect(await observe(input)).toMatchObject({ status: 'ready', returned_count: 1 });
  expect(await filesystem.readdir(storage.directory)).toEqual([]);
});

it('rolls back a failed page write and surfaces filesystem capacity on both result surfaces', async () => {
  storage.limits.tenantWorkspaces = 1;
  catalogs.set('FM08', [metadataRow('MONTHLY')]);
  respond = (url) => dataResponse(url, [dataRow('MONTHLY', 'MONTHLY', [202601], [1])]);
  const actual = await vi.importActual<typeof filesystem>('node:fs/promises');
  let failWrite = true;
  vi.mocked(filesystem.open).mockImplementation(async (...args) => {
    const file = await actual.open(...args);
    if (typeof args[0] === 'string' && args[0].startsWith(storage.directory) && failWrite) {
      failWrite = false;
      vi.spyOn(file, 'write').mockRejectedValueOnce(
        Object.assign(new Error('Fixture filesystem full.'), { code: 'ENOSPC' }),
      );
    }
    return file;
  });
  const input = { codes: ["FM08'MONTHLY"] };
  expectToolError(
    await runToolContract(bojGetSeriesObservations, input, contract),
    'observation_workspace_capacity',
    'narrow the date range',
  );
  expect(await observe(input)).toMatchObject({ status: 'ready', returned_count: 1 });
  expect(await filesystem.readdir(storage.directory)).toEqual([]);
});

it('trims daily windows after month-wide fetches and traverses dated nulls and zero', async () => {
  catalogs.set('FM08', [
    metadataRow('DAILY', {
      FREQUENCY: 'DAILY',
      START_OF_THE_TIME_SERIES: 20261101,
      END_OF_THE_TIME_SERIES: 20261130,
    }),
  ]);
  respond = (url) => {
    expect(Object.fromEntries(url.searchParams)).toMatchObject({
      startDate: '202611',
      endDate: '202611',
      code: 'DAILY',
    });
    return dataResponse(url, [
      dataRow(
        'DAILY',
        'DAILY',
        [20261109, 20261110, 20261111, 20261112, 20261113],
        [4, 0, null, 8, 9],
      ),
    ]);
  };
  const input = {
    codes: ["FM08'DAILY"],
    start_date: '2026-11-10',
    end_date: '2026-11-12',
    limit: 1,
    include_nulls: true,
  };
  const first = await observe(input);
  expect(first).toMatchObject({
    export_dates: ['2026-11-30T09:00:00+09:00'],
    window_count: 3,
    null_count: 1,
    returned_count: 1,
    truncated: true,
    series: [{ code: 'DAILY', frequency: 'D', observations: [{ date: '2026-11-12', value: 8 }] }],
  });
  expect(first).not.toHaveProperty('staged');
  const cursor = first.next_cursor ?? '';
  expectToolError(
    await runToolContract(
      bojGetSeriesObservations,
      { ...input, cursor, include_nulls: false },
      contract,
    ),
    'cursor_mismatch',
    'without a cursor',
  );
  expectToolError(
    await runToolContract(
      bojGetSeriesObservations,
      { ...input, cursor },
      { context: { tenantId: 'other-fixture' } },
    ),
    'cursor_mismatch',
  );
  const middle = await observe({ ...input, cursor });
  expect(middle.series?.[0]?.observations).toEqual([{ date: '2026-11-11', value: null }]);
  const last = await observe({ ...input, cursor: middle.next_cursor ?? '' });
  expect(last).toMatchObject({
    next_cursor: null,
    truncated: false,
    series: [{ observations: [{ date: '2026-11-10', value: 0 }] }],
  });
  const [owner, payload, signature] = cursor.split('.');
  const edited = JSON.parse(Buffer.from(payload ?? '', 'base64url').toString('utf8'));
  edited[3] = 1000;
  const pastEnd = `${owner}.${Buffer.from(JSON.stringify(edited)).toString('base64url')}.${signature}`;
  expectToolError(
    await runToolContract(bojGetSeriesObservations, { ...input, cursor: pastEnd }, contract),
    'cursor_mismatch',
    'without a cursor',
  );
  expect(requests).toHaveLength(1);
  expect(await observe({ ...input, include_nulls: false, limit: 3 })).toMatchObject({
    null_count: 1,
    returned_count: 2,
    series: [
      {
        observations: [
          { date: '2026-11-10', value: 0 },
          { date: '2026-11-12', value: 8 },
        ],
      },
    ],
  });
  vi.setSystemTime(Date.now() + 31 * 60_000);
  expectToolError(
    await runToolContract(bojGetSeriesObservations, { ...input, cursor }, contract),
    'cursor_expired',
    'without a cursor',
  );
  expect(await observe({ ...input, start_date: '2025', end_date: '2025' })).toMatchObject({
    status: 'ready',
    window_count: 0,
    returned_count: 0,
    not_found: [],
    series: [{ code: 'DAILY', observations: [] }],
  });
  expect(requests).toHaveLength(1);
});

it('distinguishes an explicit no-data placeholder from an in-range all-null window', async () => {
  catalogs.set('FM08', [metadataRow('NONE'), metadataRow('GAPS')]);
  respond = (url) =>
    dataResponse(
      url,
      [
        dataRow('NONE', 'MONTHLY', [null], [null]),
        dataRow('GAPS', 'MONTHLY', [202601, 202602], [null, null]),
      ],
      { MESSAGEID: 'M181030I' },
    );
  const selected = { codes: ["FM08'NONE", "FM08'GAPS"], series_limit: 2 };
  expect(await observe(selected)).toMatchObject({
    window_count: 2,
    null_count: 2,
    returned_count: 0,
    series_total: 2,
    not_found: [],
    next_cursor: null,
    truncated: false,
    series: [
      { code: 'NONE', window_count: 0, observations: [] },
      { code: 'GAPS', window_count: 2, observations: [] },
    ],
  });
  expect(await observe({ ...selected, include_nulls: true })).toMatchObject({
    window_count: 2,
    null_count: 2,
    returned_count: 2,
    series: [
      { code: 'NONE', observations: [] },
      {
        code: 'GAPS',
        observations: [
          { date: '2026-01', value: null },
          { date: '2026-02', value: null },
        ],
      },
    ],
  });
});

it('returns resolved database groups and confirmed misses while deferring over-cap codes', async () => {
  catalogs.set('FM08', [metadataRow('ONE')]);
  catalogs.set('MD09', [metadataRow('TWO')]);
  respond = (url) =>
    dataResponse(url, [dataRow(url.searchParams.get('code') ?? '', 'MONTHLY', [202601], [3])]);
  const codes = [
    "MD09'TWO",
    "FM08'MISSING",
    "FM08'ONE",
    ...Array.from({ length: 249 }, (_, index) => `FM08'GAP-${index}`),
  ];
  const input = { codes, series_limit: 1, limit: 1001 };
  const first = await observe(input);
  expect(first).toMatchObject({
    status: 'ready',
    series_total: 2,
    deferred_count: 1,
    series: [{ db: 'MD09', code: 'TWO' }],
    not_found: expect.arrayContaining(["FM08'MISSING", "FM08'GAP-246"]),
    applied_limit: 1000,
    requested_limit: 1001,
    deferred_codes: ["FM08'ONE"],
    unprocessed_codes: ["FM08'GAP-247", "FM08'GAP-248"],
  });
  expect(first.not_found).toHaveLength(248);
  const second = await observe({ ...input, cursor: first.next_selection_cursor ?? '' });
  expect(second).toMatchObject({
    deferred_count: 0,
    next_selection_cursor: null,
    series: [{ db: 'FM08', code: 'ONE' }],
  });
  expect(
    (await observe({ ...input, series_limit: 251 })).series?.map(({ db, code }) => [db, code]),
  ).toEqual([
    ['MD09', 'TWO'],
    ['FM08', 'ONE'],
  ]);
});

it('splits a roster into safe layer requests and resumes at the exact BOJ row position', async () => {
  catalogs.set('FM08', [
    metadataRow('', { LAYER2: 0 }),
    metadataRow('A'),
    metadataRow('', { LAYER3: 0 }),
    metadataRow('B'),
    metadataRow('C', { LAYER2: 3 }),
    metadataRow('D', { LAYER2: 3 }),
  ]);
  respond = (url) => {
    expect(url.pathname.endsWith('/getDataLayer')).toBe(true);
    const layer = url.searchParams.get('layer');
    const position = url.searchParams.get('startPosition');
    if (layer === '1,2' && position === null) {
      clock += 8_000;
      return dataResponse(url, [dataRow('A', 'MONTHLY', [202601], [1])], { NEXTPOSITION: '4' });
    }
    if (layer === '1,2') {
      expect(position).toBe('4');
      return dataResponse(url, [dataRow('B', 'MONTHLY', [202601], [2])]);
    }
    expect(layer).toBe('1,3');
    return dataResponse(url, [
      dataRow('C', 'MONTHLY', [202601], [3]),
      dataRow('D', 'MONTHLY', [202601], [4]),
    ]);
  };
  const input = { branch: { db: 'FM08', layer: '1', frequency: 'M' }, series_limit: 2 };
  const pending = await observe(input);
  expect(pending).toMatchObject({ status: 'collecting', pages_collected: 1, series_collected: 1 });
  expect(pending).not.toHaveProperty('window_count');
  expect(pending).not.toHaveProperty('staged');
  const first = await observe({ ...input, cursor: pending.cursor ?? '' });
  expect(first).toMatchObject({
    series: [{ code: 'A' }, { code: 'B' }],
    window_count: 2,
    deferred_count: 2,
    next_source_position: 5,
  });
  const second = await observe({ ...input, cursor: first.next_selection_cursor ?? '' });
  expect(second).toMatchObject({
    series: [{ code: 'C' }, { code: 'D' }],
    next_selection_cursor: null,
  });
  expect(
    requests.map((url) => [url.searchParams.get('layer'), url.searchParams.get('startPosition')]),
  ).toEqual([
    ['1,2', null],
    ['1,2', '4'],
    ['1,3', null],
  ]);
  expect(await observe({ branch: { db: 'FM08', layer: [1], frequency: 'D' } })).toMatchObject({
    series: [],
    window_count: 0,
    available_frequencies: ['M'],
    hint: expect.stringContaining('available_frequencies: M'),
  });
  expect(
    await observe({ branch: { db: 'FM08', layer: [1], frequency: 'annual(mar)' } }),
  ).toMatchObject({ series: [], available_frequencies: ['M'] });
  expectToolError(
    await runToolContract(
      bojGetSeriesObservations,
      { branch: { db: 'FM08', layer: [5], frequency: 'D' } },
      contract,
    ),
    'unknown_branch',
    'boj_list_reference',
  );
});

it('returns qualified choices for a bare code shared by two catalogs', async () => {
  catalogs.set('FM08', [metadataRow('AMBIGUOUS')]);
  catalogs.set('MD09', [metadataRow('AMBIGUOUS')]);
  await getCatalog().refresh(new AbortController().signal);
  const result = await runToolContract(
    bojGetSeriesObservations,
    { codes: ['AMBIGUOUS'] },
    contract,
  );
  expectToolError(result, 'ambiguous_code', 'qualified identifier');
  expect(result.structuredContent).toMatchObject({
    error: { data: { ambiguous: expect.any(Array) } },
  });
  expect(JSON.stringify(result.structuredContent)).toContain("FM08'AMBIGUOUS");
  expect(JSON.stringify(result.structuredContent)).toContain("MD09'AMBIGUOUS");
  expect(JSON.stringify(result.content)).toContain("FM08'AMBIGUOUS");
  expect(JSON.stringify(result.content)).toContain("MD09'AMBIGUOUS");
  expect(requests).toHaveLength(0);
});

it('keeps non-Tankan bare rosters available when CO fails and binds cursors to the routed generations', async () => {
  catalogs.set('FM08', [metadataRow('FIRST'), metadataRow('SECOND'), metadataRow('THIRD')]);
  const signal = new AbortController().signal;
  const catalog = getCatalog();
  await catalog.resolveCodes(
    BOJ_DATABASES.filter(({ code }) => code !== 'CO').map(({ code }) => `${code}'MISSING`),
    signal,
  );
  failedCatalogs.add('CO');
  await catalog.resolveCodes(["CO'MISSING"], signal);
  vi.mocked(fetch).mockClear();
  respond = (url) =>
    dataResponse(url, [dataRow(url.searchParams.get('code') ?? '', 'MONTHLY', [202601], [1])]);
  const input = { codes: ['first', 'FM08’SECOND', 'THIRD', 'MISSING'], series_limit: 1 };
  const first = await observe(input);
  expect(first).toMatchObject({
    status: 'ready',
    series: [{ db: 'FM08', code: 'FIRST' }],
    not_found: ['MISSING'],
    next_selection_cursor: expect.any(String),
  });
  expect(
    vi.mocked(fetch).mock.calls.map(([url]) => new URL(String(url)).searchParams.get('db')),
  ).toEqual(['FM08']);
  failedCatalogs.delete('CO');
  await catalog.resolveCodes(["CO'MISSING"], signal);
  const second = await observe({ ...input, cursor: first.next_selection_cursor ?? '' });
  expect(second).toMatchObject({
    series: [{ db: 'FM08', code: 'SECOND' }],
    next_selection_cursor: expect.any(String),
  });
  await catalog.resolveCodes(["FM08'THIRD"], signal, { refresh: true });
  expectToolError(
    await runToolContract(
      bojGetSeriesObservations,
      { ...input, cursor: second.next_selection_cursor ?? '' },
      contract,
    ),
    'cursor_expired',
    'without a cursor',
  );
});

it('uses only CO for a bare Tankan code', async () => {
  const code = 'TK99F1000601GCQ01000';
  catalogs.set('CO', [metadataRow(code)]);
  const signal = new AbortController().signal;
  await getCatalog().resolveCodes([`CO'${code}`], signal);
  vi.mocked(fetch).mockClear();
  respond = (url) => dataResponse(url, [dataRow(code, 'MONTHLY', [202601], [1])]);
  expect(await observe({ codes: [code.toLowerCase()] })).toMatchObject({
    status: 'ready',
    series: [{ db: 'CO', code }],
  });
  expect(
    vi.mocked(fetch).mock.calls.map(([url]) => new URL(String(url)).searchParams.get('db')),
  ).toEqual(['CO']);
});

it('reports only CO when the Tankan catalog fails', async () => {
  const code = 'TK99F1000601GCQ01000';
  failedCatalogs.add('CO');
  await getCatalog().resolveCodes([`CO'${code}`], new AbortController().signal);
  expect(await observe({ codes: [code] })).toMatchObject({
    status: 'catalog_unavailable',
    failed: ['CO'],
    missing: ['CO'],
    ready: [],
  });
});

it('uses each bare code’s scope when qualified selectors add other databases', async () => {
  const tankanCode = 'TK99F1000601GCQ01000';
  catalogs.set('CO', [metadataRow('SHARED'), metadataRow(tankanCode), metadataRow('CO-ONLY')]);
  catalogs.set('FM08', [metadataRow('SHARED'), metadataRow(tankanCode)]);
  await getCatalog().refresh(new AbortController().signal);
  respond = (url) =>
    dataResponse(
      url,
      (url.searchParams.get('code') ?? '')
        .split(',')
        .map((code) => dataRow(code, 'MONTHLY', [202601], [1])),
    );

  const output = await observe({
    codes: [
      'SHARED',
      'CO’SHARED',
      tankanCode,
      `FM08＇${tankanCode}`,
      'FM08’SHARED',
      'CO-ONLY',
      "CO'CO-ONLY",
    ],
    series_limit: 5,
  });
  expect(output.series?.map(({ qualified_code }) => qualified_code)).toEqual([
    "FM08'SHARED",
    "CO'SHARED",
    `CO'${tankanCode}`,
    `FM08'${tankanCode}`,
    "CO'CO-ONLY",
  ]);
  expect(output).toMatchObject({
    series_total: 5,
    not_found: ['CO-ONLY'],
    next_selection_cursor: null,
  });
});

it.each(['DATE', 'LAST_UPDATE'])('rejects a wire response that omits %s', async (field) => {
  catalogs.set('FM08', [metadataRow('OMITTED')]);
  respond = (url) => {
    const row = dataRow('OMITTED', 'MONTHLY', [202601], [7]);
    return field === 'DATE'
      ? dataResponse(url, [row], { DATE: undefined })
      : dataResponse(url, [], { RESULTSET: [{ ...row, LAST_UPDATE: undefined }] });
  };
  expectToolError(
    await runToolContract(bojGetSeriesObservations, { codes: ["FM08'OMITTED"] }, contract),
    'invalid_upstream_response',
  );
});

it('invalidates a resumed window when the incoming series revision differs', async () => {
  catalogs.set('FM08', [metadataRow('REV1'), metadataRow('REV2')]);
  respond = (url) => {
    if (!url.searchParams.has('startPosition')) {
      clock += 8_000;
      return dataResponse(url, [dataRow('REV1', 'MONTHLY', [202601], [1])], { NEXTPOSITION: 2 });
    }
    return dataResponse(url, [], {
      RESULTSET: [{ ...dataRow('REV2', 'MONTHLY', [202601], [2]), LAST_UPDATE: 20261129 }],
    });
  };
  const input = { codes: ["FM08'REV1", "FM08'REV2"], series_limit: 2 };
  const first = await observe(input);
  expect(first.status).toBe('collecting');
  expectToolError(
    await runToolContract(
      bojGetSeriesObservations,
      { ...input, cursor: first.cursor ?? '' },
      contract,
    ),
    'cursor_expired',
    'without a cursor',
  );
});

it('adopts export revisions newer than a stale catalog across collection pages', async () => {
  const stale = { LAST_UPDATE: 20261127 };
  catalogs.set('FM08', [metadataRow('AHEAD1', stale), metadataRow('AHEAD2', stale)]);
  respond = (url) => {
    if (url.searchParams.has('startPosition'))
      return dataResponse(url, [dataRow('AHEAD2', 'MONTHLY', [202610], [2])]);
    clock += 8_000;
    return dataResponse(url, [dataRow('AHEAD1', 'MONTHLY', [202610], [1])], { NEXTPOSITION: 2 });
  };
  const input = { codes: ["FM08'AHEAD1", "FM08'AHEAD2"], series_limit: 2 };
  const pending = await observe(input);
  expect(pending).toMatchObject({ status: 'collecting', series_collected: 1 });
  expect(await observe({ ...input, cursor: pending.cursor ?? '' })).toMatchObject({
    status: 'ready',
    series: [
      { code: 'AHEAD1', lastUpdate: '20261130', observations: [{ date: '2026-10', value: 1 }] },
      { code: 'AHEAD2', lastUpdate: '20261130', observations: [{ date: '2026-10', value: 2 }] },
    ],
  });
});

it('keeps exported periods past a stale recorded end and requests windows beyond it', async () => {
  catalogs.set('FM08', [metadataRow('LONGER')]);
  respond = (url) => dataResponse(url, [dataRow('LONGER', 'MONTHLY', [202610, 202611], [1, 2])]);
  expect(await observe({ codes: ["FM08'LONGER"] })).toMatchObject({
    window_count: 2,
    series: [
      {
        recorded_end: '2026-10',
        observations: [
          { date: '2026-10', value: 1 },
          { date: '2026-11', value: 2 },
        ],
      },
    ],
  });
  expect(await observe({ codes: ["FM08'LONGER"], start_date: '2026-11' })).toMatchObject({
    window_count: 1,
    series: [{ observations: [{ date: '2026-11', value: 2 }] }],
  });
  expect(requests.map((url) => url.searchParams.get('startDate'))).toEqual([null, '202611']);
});

it('restarts when one series reports a different revision in a later date partition', async () => {
  catalogs.set('FM08', [
    metadataRow('SPLIT', {
      FREQUENCY: 'DAILY',
      LAST_UPDATE: 20261127,
      START_OF_THE_TIME_SERIES: 18500101,
      END_OF_THE_TIME_SERIES: 20261231,
    }),
  ]);
  respond = (url) => {
    if (url.searchParams.get('endDate') === '194912') {
      clock += 8_000;
      return dataResponse(url, [dataRow('SPLIT', 'DAILY', [19491231], [1])]);
    }
    return dataResponse(url, [], {
      RESULTSET: [{ ...dataRow('SPLIT', 'DAILY', [19500101], [2]), LAST_UPDATE: 20261201 }],
    });
  };
  const input = { codes: ["FM08'SPLIT"], start_date: '1850', end_date: '2026' };
  const pending = await observe(input);
  expect(pending).toMatchObject({ status: 'collecting', pages_collected: 1 });
  expectToolError(
    await runToolContract(
      bojGetSeriesObservations,
      { ...input, cursor: pending.cursor ?? '' },
      contract,
    ),
    'cursor_expired',
    'without a cursor',
  );
});

it('advertises read-only staging tools with their own series_limit default and canvas_id use', () => {
  for (const definition of [bojGetSeriesObservations, bojGetTankan]) {
    expect(definition.annotations).toEqual({
      readOnlyHint: true,
      idempotentHint: false,
      openWorldHint: true,
    });
  }
  const series = bojGetSeriesObservations.input.shape;
  const survey = bojGetTankan.input.shape;
  expect(series.series_limit.description).toBe(
    'Series per roster page, capped at 250. Defaults to 1 for a branch or the number of distinct normalized codes up to 10.',
  );
  expect(survey.series_limit.description).toBe(
    'Series per roster page. Defaults to 4 with a cap of 250.',
  );
  expect(series.canvas_id.description).toContain('even when it fits inline');
});

it('rejects invalid selectors and impossible dates before touching upstream', async () => {
  const cases: [ObservationCall, number][] = [
    [{}, -32602],
    [{ codes: ["FM08'ONE"], branch: { db: 'FM08', layer: [1], frequency: 'M' } }, -32602],
    [{ codes: ["FM08'ONE"], start_date: '2026-02-29' }, -32007],
    [{ codes: ["FM08'ONE"], limit: 0 }, -32602],
  ];
  for (const [input, code] of cases) {
    const result = await runToolContract(bojGetSeriesObservations, input, contract);
    expect(result).toMatchObject({
      isError: true,
      structuredContent: { error: { code } },
      content: [{ type: 'text', text: expect.any(String) }],
    });
  }
  for (const code of ["XX99'ONE", 'XX99’ONE', 'XX99＇ONE']) {
    expectToolError(
      await runToolContract(bojGetSeriesObservations, { codes: [code] }, contract),
      'invalid_database',
      'boj_list_reference',
    );
  }
  expect(fetch).not.toHaveBeenCalled();
});

it('resumes between native date partitions and crosses their boundary during inline retrieval', async () => {
  catalogs.set('FM08', [
    metadataRow('CENTURIES', {
      FREQUENCY: 'DAILY',
      START_OF_THE_TIME_SERIES: 18500101,
      END_OF_THE_TIME_SERIES: 20261231,
    }),
  ]);
  respond = (url) => {
    if (url.searchParams.get('endDate') === '194912') {
      clock += 8_000;
      return dataResponse(url, [dataRow('CENTURIES', 'DAILY', [19491230, 19491231], [11, 12])]);
    }
    expect(url.searchParams.get('startDate')).toBe('195001');
    return dataResponse(url, [dataRow('CENTURIES', 'DAILY', [19500101, 19500102], [13, 14])]);
  };
  const input = { codes: ["FM08'CENTURIES"], start_date: '1850', end_date: '2026', limit: 3 };
  const partial = await observe(input);
  expect(partial).toMatchObject({ status: 'collecting', pages_collected: 1, series_collected: 0 });
  const complete = await observe({ ...input, cursor: partial.cursor ?? '' });
  expect(complete).toMatchObject({
    status: 'ready',
    window_count: 4,
    returned_count: 3,
    series: [
      {
        observations: [
          { date: '1949-12-31', value: 12 },
          { date: '1950-01-01', value: 13 },
          { date: '1950-01-02', value: 14 },
        ],
      },
    ],
  });
  const last = await observe({ ...input, cursor: complete.next_cursor ?? '' });
  expect(last).toMatchObject({
    next_cursor: null,
    series: [{ observations: [{ date: '1949-12-30', value: 11 }] }],
  });
  expect(
    requests.map((url) => [url.searchParams.get('startDate'), url.searchParams.get('endDate')]),
  ).toEqual([
    ['185001', '194912'],
    ['195001', '202612'],
  ]);
});

it('resolves exact Tankan codes, aliases and shared labels before reporting a later invalid value', async () => {
  const result = await runToolContract(
    bojGetTankan,
    {
      item: 'business CONDITIONS',
      industries: ['manufacturers', '1180', 'Motor vehicles'],
      sizes: ['all'],
      horizons: ['Forecast'],
      series_type: 'DI',
      frequency: 'ANNUAL(MAR)',
      aggregation: 'simple',
      detail_item: 'no such detail',
    },
    contract,
  );
  expectToolError(result, 'invalid_tankan_dimension', 'dimension detail_item');
  expect(result.structuredContent).toMatchObject({ error: { data: { dimension: 'detail_item' } } });
  expect(fetch).not.toHaveBeenCalled();
});

it.each([
  [
    { industries: ['1000', '2000', 'Motor vehicle'] },
    'industry',
    'Motor vehicle',
    [{ code: '1180', label: 'Motor vehicles' }],
  ],
  [
    { item: '(discontinued)Number of Employees' },
    'item',
    '(discontinued)Number of Employees',
    [
      { code: '019', label: '(discontinued)Number of Employees', group: 'Quarterly Data' },
      { code: '618', label: '(discontinued)Number of Employees', group: 'Forecast Judgements' },
    ],
  ],
  [{ sizes: ['motor vehicle'] }, 'size', 'motor vehicle', []],
  [{ horizons: ['   '] }, 'horizon', '   ', []],
] satisfies [TankanCall, string, string, { code: string; label: string; group?: string }[]][])(
  'identifies a rejected Tankan value and suggests only labels in %s',
  async (input, dimension, value, candidates) => {
    const result = await runToolContract(bojGetTankan, input, contract);
    expectToolError(result, 'invalid_tankan_dimension', `dimension ${dimension}`);
    expect(result.structuredContent).toMatchObject({
      error: { data: { dimension, value, candidates } },
    });
    const text = result.content
      .map((block) => (block.type === 'text' ? block.text : ''))
      .join('\n');
    expect(text).toContain(JSON.stringify(value));
    for (const candidate of candidates) {
      expect(text).toContain(candidate.code);
      expect(text).toContain(candidate.label);
      if ('group' in candidate) expect(text).toContain(candidate.group);
    }
    expect(fetch).not.toHaveBeenCalled();
  },
);

it('discloses more matching Tankan labels beyond the first five', async () => {
  const result = await runToolContract(bojGetTankan, { item: 'fixed investment' }, contract);
  expectToolError(result, 'invalid_tankan_dimension', 'dimension item');
  expect(result.structuredContent).toMatchObject({
    error: {
      data: {
        value: 'fixed investment',
        total_candidates: 8,
        candidates: [
          { code: '109', group: 'Annual Projections' },
          { code: '162' },
          { code: '164' },
          { code: '110' },
          { code: '514', group: 'Overseas Business Activities' },
        ],
      },
    },
  });
  expect(result.content[0]).toMatchObject({ text: expect.stringContaining('5 of 8') });
});

it('resolves all four Tankan headlines and distinguishes levels from reporting-company counts', async () => {
  const headlines = [
    'TK99F1000601GCQ01000',
    'TK99F1000601GCQ11000',
    'TK99F2000601GCQ01000',
    'TK99F2000601GCQ11000',
  ];
  const quarterly = {
    FREQUENCY: 'QUARTERLY',
    START_OF_THE_TIME_SERIES: 202601,
    END_OF_THE_TIME_SERIES: 202604,
  };
  catalogs.set('CO', [
    ...headlines.map((code) => metadataRow(code, quarterly)),
    metadataRow('TK99F1000308BCQ01000', quarterly),
    metadataRow('TK99F1000308AFY01000', {
      FREQUENCY: 'ANNUAL(MAR)',
      START_OF_THE_TIME_SERIES: 2024,
      END_OF_THE_TIME_SERIES: 2026,
    }),
  ]);
  respond = (url) =>
    dataResponse(
      url,
      headlines.flatMap((code, index) =>
        url.searchParams.get('code')?.split(',').includes(code)
          ? [dataRow(code, 'QUARTERLY', [202601, 202602], [index, index + 10])]
          : [],
      ),
    );
  const first = await tankan({});
  expect(first).toMatchObject({
    series_total: 4,
    window_count: 8,
    unavailable: [],
    applied_series_limit: 4,
  });
  expect(
    first.series?.map(({ code, dimensions, observations }) => [
      code,
      dimensions.industry.code,
      dimensions.horizon.label,
      observations.at(-1),
    ]),
  ).toEqual([
    [headlines[0], '1000', 'Actual result', { date: '2026-Q2', value: 10 }],
    [headlines[1], '1000', 'Forecast', { date: '2026-Q2', value: 11 }],
    [headlines[2], '2000', 'Actual result', { date: '2026-Q2', value: 12 }],
    [headlines[3], '2000', 'Forecast', { date: '2026-Q2', value: 13 }],
  ]);
  expect(first.series?.[0]?.dimensions).toMatchObject({
    item: { code: '601', label: 'Business Conditions' },
    frequency: { code: 'CQ', label: 'Quarterly' },
    series_type: { code: 'G', label: 'Diffusion Index' },
    detail_item: { code: '000', label: 'Ordinary figures' },
  });
  expect(
    await tankan({
      item: 'Current Profits',
      industries: ['manufacturers'],
      horizons: ['actual'],
      series_type: 'level',
      frequency: 'quarterly',
    }),
  ).toMatchObject({
    series: [],
    window_count: 0,
    unavailable: [{ industry: '1000', size: '1', horizon: '0', availableFrequencies: ['FY'] }],
  });
  expect(requests).toHaveLength(1);
  expectToolError(
    await runToolContract(bojGetTankan, { item: 'NO SUCH ITEM' }, contract),
    'invalid_tankan_dimension',
    'boj_list_reference',
  );
  expect(await tankan({ series_limit: 1 })).toMatchObject({
    series: [{ code: 'TK99F1000601GCQ01000' }],
    deferred_codes: [
      "CO'TK99F1000601GCQ11000",
      "CO'TK99F2000601GCQ01000",
      "CO'TK99F2000601GCQ11000",
    ],
  });
});

it.each([
  ['FY', 'ANNUAL(MAR)', 'TK99F1000308AFY01000', 2026, '2026'],
  ['FH', 'SEMIANNUAL(SEP)', 'TK99F1000308AFH01000', 202601, '2026-H1'],
])(
  'resolves %s and its published wire label to the same Tankan series',
  async (frequency, alias, code, date, period) => {
    catalogs.set('CO', [
      metadataRow(code, {
        FREQUENCY: alias,
        START_OF_THE_TIME_SERIES: date,
        END_OF_THE_TIME_SERIES: date,
      }),
    ]);
    respond = (url) => dataResponse(url, [dataRow(code, alias, [date], [1])]);
    const input = { item: '308', series_type: 'A', industries: ['1000'], horizons: ['0'] };
    const native = await tankan({
      ...input,
      frequency,
      start_date: '2026-H1',
      end_date: '2026-H1',
    });
    expect(native).toMatchObject({
      series: [{ code, observations: [{ date: period, value: 1 }] }],
    });
    expect(
      await tankan({ ...input, frequency: alias, start_date: '2026-H1', end_date: '2026-H1' }),
    ).toEqual(native);
    expect(
      await tankan({ ...input, frequency: alias, start_date: '2026-h1', end_date: '2026-h1' }),
    ).toEqual(native);
  },
);

it('guides an empty Tankan selection to exact discontinued quarterly data', async () => {
  const old = 'TK99F1140601GCQ01000';
  catalogs.set('CO', [
    metadataRow(old, {
      FREQUENCY: 'QUARTERLY',
      NAME_OF_TIME_SERIES: '(Discontinued) Business Conditions',
      START_OF_THE_TIME_SERIES: 200901,
      END_OF_THE_TIME_SERIES: 200904,
    }),
    metadataRow('TK99F1000601BCQ01000', {
      FREQUENCY: 'QUARTERLY',
      START_OF_THE_TIME_SERIES: 202601,
      END_OF_THE_TIME_SERIES: 202604,
    }),
  ]);
  respond = (url) => dataResponse(url, [dataRow(old, 'QUARTERLY', [200901], [4])]);
  const input = { industries: ['1140'], horizons: ['0'] };
  expect(await tankan(input)).toMatchObject({
    status: 'ready',
    series: [],
    unavailable: [
      {
        industry: '1140',
        size: '1',
        horizon: '0',
        availableFrequencies: [],
        discontinuedFrequencies: ['Q'],
        availableSeriesTypes: [],
      },
    ],
    hint: expect.stringContaining('include_discontinued'),
  });
  expect(requests).toHaveLength(0);
  expect(await tankan({ ...input, industries: ['1140', '1000'] })).toMatchObject({
    series: [],
    unavailable: [
      { industry: '1140', discontinuedFrequencies: ['Q'], availableSeriesTypes: [] },
      { industry: '1000', discontinuedFrequencies: [], availableSeriesTypes: ['B'] },
    ],
    hint: expect.stringMatching(
      /each unavailable combination.*include_discontinued.*availableSeriesTypes/,
    ),
  });
  expect(await tankan({ ...input, include_discontinued: true })).toMatchObject({
    series: [{ code: old, observations: [{ date: '2009-Q1', value: 4 }] }],
    unavailable: [],
  });
});

it('reports only same-frequency Tankan alternatives compatible with the other selectors', async () => {
  const codes = ['TK99F1000118DFY01000', 'TK99F1000118DFY11000'];
  const annual = {
    FREQUENCY: 'ANNUAL(MAR)',
    START_OF_THE_TIME_SERIES: 2024,
    END_OF_THE_TIME_SERIES: 2025,
  };
  catalogs.set('CO', [
    ...codes.map((code) => metadataRow(code, annual)),
    metadataRow('TK99F1000118BCQ01000', {
      FREQUENCY: 'QUARTERLY',
      START_OF_THE_TIME_SERIES: 202401,
      END_OF_THE_TIME_SERIES: 202504,
    }),
    metadataRow('TK99F1000118BFY01000', { ...annual, NAME_OF_TIME_SERIES: '(Discontinued) Count' }),
    metadataRow('TK99F1000118CFY01210', annual),
    metadataRow('TK99S1000118CFY01000', annual),
  ]);
  respond = (url) =>
    dataResponse(
      url,
      codes
        .filter((code) => url.searchParams.get('code')?.split(',').includes(code))
        .map((code) => dataRow(code, 'ANNUAL(MAR)', [2024], [4])),
    );
  const input = {
    item: '118',
    industries: ['1000'],
    sizes: ['1'],
    frequency: 'FY',
    series_type: 'A',
    horizons: ['0', '1'],
  };
  expect(await tankan(input)).toMatchObject({
    series: [],
    unavailable: ['0', '1'].map((horizon) => ({
      industry: '1000',
      size: '1',
      horizon,
      availableFrequencies: [],
      discontinuedFrequencies: [],
      availableSeriesTypes: ['D'],
    })),
    hint: expect.stringContaining('availableCombinations'),
  });
  expect(
    (await tankan({ ...input, include_discontinued: true })).unavailable?.map(
      ({ availableSeriesTypes }) => availableSeriesTypes,
    ),
  ).toEqual([['B', 'D'], ['D']]);
  expect(await tankan({ ...input, series_type: 'D' })).toMatchObject({
    series: codes.map((code) => ({ code })),
    unavailable: [],
  });
  const mixed = { ...input, series_type: 'D', sizes: ['1', '2'], series_limit: 1 };
  const first = await tankan(mixed);
  expect(first).toMatchObject({
    series: [{ code: codes[0] }],
    next_selection_cursor: expect.any(String),
    unavailable: [
      { size: '2', horizon: '0', discontinuedFrequencies: [], availableSeriesTypes: [] },
      { size: '2', horizon: '1', discontinuedFrequencies: [], availableSeriesTypes: [] },
    ],
  });
  expect(first).not.toHaveProperty('hint');
  expect(await tankan({ ...mixed, cursor: first.next_selection_cursor })).toMatchObject({
    series: [{ code: codes[1] }],
    next_selection_cursor: null,
    unavailable_count: 2,
  });
  const noMatch = await tankan({ ...input, industries: ['2000'] });
  expect(noMatch.unavailable?.[0]).toMatchObject({
    availableFrequencies: [],
    discontinuedFrequencies: [],
    availableSeriesTypes: [],
  });
  expect(noMatch).not.toHaveProperty('hint');
});

it('reports complete Tankan alternatives across aggregation and frequency', async () => {
  const annual = {
    FREQUENCY: 'ANNUAL(MAR)',
    START_OF_THE_TIME_SERIES: 2024,
    END_OF_THE_TIME_SERIES: 2025,
  };
  catalogs.set('CO', [
    metadataRow('TK99F1000102BCQ01000', {
      FREQUENCY: 'QUARTERLY',
      START_OF_THE_TIME_SERIES: 202401,
      END_OF_THE_TIME_SERIES: 202504,
    }),
    metadataRow('TK99G1000102AFY01000', annual),
    metadataRow('TK99G1000102AFY01000', {
      ...annual,
      NAME_OF_TIME_SERIES: '(Discontinued) duplicate',
    }),
    metadataRow('TK99G1000102CFY01000', {
      ...annual,
      NAME_OF_TIME_SERIES: '(Discontinued) change',
    }),
    metadataRow('TK99G1000102DFY01010', annual),
  ]);
  const input = { item: '102', industries: ['1000'], horizons: ['0'] };
  expect(await tankan(input)).toMatchObject({
    hint: expect.stringContaining('availableCombinations'),
    unavailable: [
      {
        availableSeriesTypes: ['B'],
        availableCombinations: [
          { aggregation: 'F', frequency: 'Q', series_type: 'B' },
          { aggregation: 'G', frequency: 'FY', series_type: 'A' },
        ],
      },
    ],
  });
  expect(await tankan({ ...input, series_type: 'A', frequency: 'FY' })).toMatchObject({
    hint: expect.stringMatching(/aggregation.*G/),
    unavailable: [{ availableAggregations: ['G'] }],
  });
  expect(await tankan({ ...input, include_discontinued: true })).toMatchObject({
    unavailable: [
      {
        availableCombinations: [
          { aggregation: 'F', frequency: 'Q', series_type: 'B' },
          { aggregation: 'G', frequency: 'FY', series_type: 'A' },
          { aggregation: 'G', frequency: 'FY', series_type: 'C' },
        ],
      },
    ],
  });
  expect(requests).toHaveLength(0);
});

function maximumWindow() {
  const codes = Array.from(
    { length: 250 },
    (_, index) => `LARGE-${String(index).padStart(3, '0')}`,
  );
  const dates = Array.from({ length: 1_000 }, (_, index) =>
    new Date(Date.UTC(2023, 0, 1 + index)).toISOString().slice(0, 10),
  );
  catalogs.set(
    'FM08',
    codes.map((code) =>
      metadataRow(code, {
        FREQUENCY: 'DAILY',
        NAME_OF_TIME_SERIES: 'Synthetic exchange rate',
        START_OF_THE_TIME_SERIES: 20230101,
        END_OF_THE_TIME_SERIES: 20250926,
      }),
    ),
  );
  const wireDates = dates.map((date) => Number(date.replaceAll('-', '')));
  respond = (url) => {
    expect(url.searchParams.get('code')).toBe(codes.join(','));
    const offset = Number(url.searchParams.get('startPosition') ?? '1') - 1;
    const series = codes.slice(offset, offset + 50).map((code, index) =>
      dataRow(
        code,
        'DAILY',
        wireDates,
        dates.map((_, period) => (period === 1 ? null : (offset + index) * 1_000 + period)),
      ),
    );
    return dataResponse(url, series, { NEXTPOSITION: offset === 200 ? null : offset + 51 });
  };
  return { codes, dates };
}

async function finishCollection(input: ObservationCall) {
  let result = await observe(input);
  for (let call = 0; call < 5 && result.status === 'collecting'; call++) {
    expect(result.cursor).toEqual(expect.any(String));
    result = await observe({ ...input, cursor: result.cursor ?? '' });
  }
  expect(result.status).toBe('ready');
  return result;
}

function enableCanvas() {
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
}

it('renders Tankan and qualified observation ranges equal to their manifest bounds', async () => {
  enableCanvas();
  const code = 'TK99F1000601GCQ01000';
  catalogs.set('CO', [
    metadataRow(code, {
      FREQUENCY: 'QUARTERLY',
      START_OF_THE_TIME_SERIES: 202601,
      END_OF_THE_TIME_SERIES: 202604,
    }),
  ]);
  respond = (url) => dataResponse(url, [dataRow(code, 'QUARTERLY', [202603], [15])]);
  const bounds = { start_date: '2026-Q3', end_date: '2026-Q3', stage: true };
  for (const output of [
    await observe({ ...bounds, codes: [`CO'${code}`] }),
    await tankan({ ...bounds, industries: ['1000'], horizons: ['0'] }),
  ]) {
    expect.soft(output.series).toMatchObject([
      {
        code,
        recorded_start: '2026-Q1',
        recorded_end: '2026-Q4',
        observations: [{ date: '2026-Q3', value: 15 }],
      },
    ]);
    if (!output.staged) throw new Error('Expected a staged table.');
    const { canvas_id, table_name } = output.staged;
    const description = resultPayload(
      await runToolContract(bojDataframeDescribe, { canvas_id, table_name }, contract),
      bojDataframeDescribe.output.parse,
    );
    expect(description.tables[0]?.series).toMatchObject([
      {
        code,
        recorded_start: '2026-Q1',
        recorded_end: '2026-Q4',
        staged_start: '2026-Q3',
        staged_end: '2026-Q3',
      },
    ]);
  }
});

it('uses the export revision for both inline and staged provenance when the catalog revision is blank', async () => {
  catalogs.set('FM08', [metadataRow('STALE-REVISION', { LAST_UPDATE: '' })]);
  respond = (url) =>
    dataResponse(url, [dataRow('STALE-REVISION', 'MONTHLY', [202601, 202602], [3, 4])]);
  const input = { codes: ["FM08'STALE-REVISION"], limit: 1 };
  const inline = await observe(input);
  expect.soft(inline.series).toMatchObject([{ lastUpdate: '20261130' }]);
  enableCanvas();
  const staged = await observe(input);
  expect.soft(staged.series).toMatchObject([{ lastUpdate: '20261130' }]);
  if (!staged.staged) throw new Error('Expected a staged table.');
  const { canvas_id, table_name } = staged.staged;
  const description = resultPayload(
    await runToolContract(bojDataframeDescribe, { canvas_id, table_name }, contract),
    bojDataframeDescribe.output.parse,
  );
  expect(description.tables[0]?.series).toMatchObject([{ last_update: '20261130' }]);
});

it('stages subsequent roster pages as independent tables in the returned canvas', async () => {
  enableCanvas();
  catalogs.set('FM08', [metadataRow('FIRST'), metadataRow('SECOND')]);
  respond = (url) =>
    dataResponse(url, [
      dataRow(url.searchParams.get('code') ?? '', 'MONTHLY', [202601, 202602], [null, 3]),
    ]);
  const input = {
    codes: ["FM08'FIRST", "FM08'SECOND"],
    series_limit: 1,
    limit: 1,
    include_nulls: true,
  };
  const first = await observe(input);
  if (!first.staged || !first.next_selection_cursor)
    throw new Error('Expected a staged roster page with a continuation.');
  const { canvas_id } = first.staged;
  const second = await observe({ ...input, canvas_id, cursor: first.next_selection_cursor });
  expect(second).toMatchObject({
    series: [{ code: 'SECOND' }],
    next_cursor: null,
    next_selection_cursor: null,
    staged: { canvas_id, series_count: 1, row_count: 2 },
  });
  const description = resultPayload(
    await runToolContract(bojDataframeDescribe, { canvas_id }, contract),
    bojDataframeDescribe.output.parse,
  );
  expect(description.tables.map((table) => table.series[0]?.code).sort()).toEqual([
    'FIRST',
    'SECOND',
  ]);
  expect(second.staged?.table_name).not.toBe(first.staged.table_name);
});

it('stages all 250,000 unique rows and preserves their values and provenance across five exports', async () => {
  const { codes } = maximumWindow();
  enableCanvas();
  const result = await finishCollection({
    codes: codes.map((code) => `FM08'${code}`),
    series_limit: 251,
    limit: 3,
  });
  expect(result).toMatchObject({
    applied_series_limit: 250,
    requested_series_limit: 251,
    window_count: 250_000,
    null_count: 250,
    returned_count: 750,
    series_total: 250,
    next_cursor: null,
    staged: { row_count: 250_000, series_count: 250 },
  });
  expect(result.series?.map(({ code, returned_count }) => [code, returned_count])).toEqual(
    codes.map((code) => [code, 3]),
  );
  expect(requests.map((url) => url.searchParams.get('startPosition'))).toEqual([
    null,
    '51',
    '101',
    '151',
    '201',
  ]);
  if (!result.staged) throw new Error('Expected a complete staged table.');
  const { canvas_id, table_name } = result.staged;
  const manifest = resultPayload(
    await runToolContract(bojDataframeDescribe, { canvas_id, table_name, limit: 1 }, contract),
    bojDataframeDescribe.output.parse,
  );
  expect(manifest.tables[0]?.series).toEqual([
    {
      db: 'FM08',
      code: 'LARGE-000',
      qualified_code: "FM08'LARGE-000",
      name: 'Synthetic exchange rate',
      unit: 'Yen',
      frequency: 'D',
      recorded_start: '2023-01-01',
      recorded_end: '2025-09-26',
      staged_start: '2023-01-01',
      staged_end: '2025-09-26',
      last_update: '20261130',
      row_count: 1000,
      null_count: 1,
    },
  ]);
  const sql = `WITH normalized AS (
    SELECT *, date_diff('day', DATE '2023-01-01', CAST(period AS DATE)) AS day_index,
      CAST(substr(code, 7) AS INTEGER) AS series_index
    FROM ${table_name}
  )
  SELECT COUNT(*) AS total, COUNT(DISTINCT (db, code, period)) AS unique_keys,
    COUNT(DISTINCT code) AS series_count,
    COUNT(*) FILTER (WHERE value IS NULL) AS null_count,
    COUNT(*) FILTER (WHERE
      db <> 'FM08' OR name <> 'Synthetic exchange rate' OR unit <> 'Yen' OR frequency <> 'D'
      OR period_start IS DISTINCT FROM CAST(period AS DATE) OR period_end IS DISTINCT FROM period_start
      OR day_index NOT BETWEEN 0 AND 999 OR series_index NOT BETWEEN 0 AND 249
      OR value IS DISTINCT FROM CASE WHEN day_index = 1 THEN NULL ELSE series_index * 1000 + day_index END
    ) AS mismatches
  FROM normalized`;
  const verification = resultPayload(
    await runToolContract(bojDataframeQuery, { canvas_id, sql }, contract),
    bojDataframeQuery.output.parse,
  );
  expect(verification.rows).toEqual([
    {
      total: '250000',
      unique_keys: '250000',
      series_count: '250',
      null_count: '250',
      mismatches: '0',
    },
  ]);
});

it('returns all 250,000 observations inline at both caller limits', async () => {
  const { codes, dates } = maximumWindow();
  const result = await finishCollection({
    codes: codes.map((code) => `FM08'${code}`),
    series_limit: 250,
    limit: 1_000,
    include_nulls: true,
  });
  expect(result).toMatchObject({
    applied_limit: 1_000,
    applied_series_limit: 250,
    window_count: 250_000,
    returned_count: 250_000,
    null_count: 250,
    truncated: false,
    next_cursor: null,
  });
  expect(result).not.toHaveProperty('staged');
  expect(result.series?.map(({ code }) => code)).toEqual(codes);
  for (const [index, series] of (result.series ?? []).entries()) {
    expect(series.observations).toEqual(
      dates.map((date, period) => ({
        date,
        value: period === 1 ? null : index * 1_000 + period,
      })),
    );
  }
  expect(requests.map((url) => url.searchParams.get('startPosition'))).toEqual([
    null,
    '51',
    '101',
    '151',
    '201',
  ]);
});

it('retrieves the same full 250-by-1000 window inline without canvas across four slices', async () => {
  const { codes, dates } = maximumWindow();
  const input = {
    codes: codes.map((code) => `FM08'${code}`),
    series_limit: 250,
    limit: 250,
    include_nulls: true,
  };
  let result = await finishCollection(input);
  for (const offset of [750, 500, 250, 0]) {
    expect(result).toMatchObject({
      window_count: 250_000,
      returned_count: 62_500,
      null_count: 250,
      truncated: offset > 0,
    });
    expect(result).not.toHaveProperty('staged');
    expect(result.series?.map(({ code }) => code)).toEqual(codes);
    for (const [index, series] of (result.series ?? []).entries()) {
      expect(series.observations).toEqual(
        dates.slice(offset, offset + 250).map((date, item) => ({
          date,
          value: offset + item === 1 ? null : index * 1_000 + offset + item,
        })),
      );
    }
    if (offset === 0) {
      expect(result.next_cursor).toBeNull();
    } else {
      expect(result.next_cursor).toEqual(expect.any(String));
      result = await observe({ ...input, cursor: result.next_cursor ?? '' });
    }
  }
  expect(requests.map((url) => url.searchParams.get('startPosition'))).toEqual([
    null,
    '51',
    '101',
    '151',
    '201',
  ]);
});
