/** Catalog-backed MCP discovery over real temporary SQLite, with fixture metadata exports. */
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from '@cyanheads/mcp-ts-core';
import type { SqliteHandle } from '@cyanheads/mcp-ts-core/mirror';
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { bojListReference } from '@/mcp-server/tools/definitions/boj-list-reference.tool.js';
import { bojSearchSeries } from '@/mcp-server/tools/definitions/boj-search-series.tool.js';
import { createFlatCatalog } from '@/services/boj-catalog-flat.js';
import { searchTerms } from '@/services/boj-catalog-search.js';
import { createSqliteCatalog } from '@/services/boj-catalog-sqlite.js';
import { fingerprint } from '@/services/boj-pagination.js';
import { closeCatalog, getCatalog } from '@/services/boj-runtime.js';
import {
  expectToolError,
  metadataResponse,
  metadataRow,
  resultPayload,
} from '../helpers/boj-fixtures.js';

const nativeDriver = vi.hoisted(() => ({
  error: undefined as Error | undefined,
  inspect: undefined as ((handle: SqliteHandle) => void) | undefined,
}));

vi.mock('@cyanheads/mcp-ts-core/mirror', async (importOriginal) => {
  const mirror = await importOriginal<typeof import('@cyanheads/mcp-ts-core/mirror')>();
  return {
    ...mirror,
    sqliteMirrorStore(...args: Parameters<typeof mirror.sqliteMirrorStore>) {
      if (nativeDriver.error) throw nativeDriver.error;
      const store = mirror.sqliteMirrorStore(...args);
      const inspect = nativeDriver.inspect;
      if (inspect) {
        const raw = store.raw.bind(store);
        vi.spyOn(store, 'raw').mockImplementation(async () => {
          const handle = await raw();
          inspect(handle);
          return handle;
        });
      }
      return store;
    },
  };
});

const fixtures = [
  metadataRow('', { NAME_OF_TIME_SERIES: 'Rates', LAYER2: 0 }),
  metadataRow('', { NAME_OF_TIME_SERIES: 'Spot', NAME_OF_TIME_SERIES_J: '直物', LAYER3: 4 }),
  metadataRow('TEST-SECOND', { NOTES_J: 'ドル' }),
  metadataRow('USD', { NAME_OF_TIME_SERIES: 'Dollar rate', NOTES_J: 'ドル' }),
  metadataRow('WEEK', { FREQUENCY: 'WEEKLY(FRIDAY)', NOTES_J: 'ドル' }),
  metadataRow('OLD', { NAME_OF_TIME_SERIES: '(Discontinued) USD', NOTES_J: 'ドル' }),
];

let directory: string;
let monotonic = 0;
let publishedRows = fixtures;
let md09Rows: ReturnType<typeof metadataRow>[] = [];
let failExport = false;
const fetched: string[] = [];

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'boj-discovery-test-'));
  vi.stubEnv('BOJ_CATALOG_DIR', directory);
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-11-30T00:00:00Z'));
  vi.spyOn(performance, 'now').mockImplementation(() => monotonic);
  fetched.length = 0;
  publishedRows = fixtures;
  md09Rows = [];
  failExport = false;
  nativeDriver.error = undefined;
  nativeDriver.inspect = undefined;
  vi.stubGlobal(
    'fetch',
    vi.fn((url: URL) => {
      monotonic += 2_000;
      const db = url.searchParams.get('db') ?? '';
      fetched.push(db);
      expect(url.pathname.endsWith('/getMetadata')).toBe(true);
      expect(url.searchParams.get('lang')).toBe('jp');
      if (failExport) return metadataResponse('WRONG-DATABASE', publishedRows);
      return metadataResponse(
        db,
        db === 'MD09' ? md09Rows : db === 'FM08' || db === 'CO' ? publishedRows : [],
      );
    }),
  );
});

afterEach(async () => {
  try {
    await closeCatalog();
  } finally {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    await rm(directory, { recursive: true, force: true });
  }
});

const search = async (input: Parameters<typeof runToolContract<typeof bojSearchSeries>>[1]) => {
  const result = await runToolContract(bojSearchSeries, input);
  expect(result.isError, JSON.stringify(result.structuredContent)).not.toBe(true);
  return resultPayload(result, bojSearchSeries.output.parse);
};

it('searches ordinary possessives literally', async () => {
  publishedRows = [
    metadataRow('MENS', { NAME_OF_TIME_SERIES: "Men's clothing" }),
    metadataRow('OTHER', { NAME_OF_TIME_SERIES: 'Mens clothing' }),
  ];
  expect(await search({ db: 'FM08', query: "men's" })).toMatchObject({
    total: 1,
    series: [{ code: 'MENS', name: "Men's clothing" }],
  });
});

it('rejects an entirely ignored query before a cold load', async () => {
  expectToolError(
    await runToolContract(bojSearchSeries, { db: 'FM08', query: '… ， /' }),
    'invalid_query',
    'code',
  );
  expect(fetched).toEqual([]);
});

it('compares the last calendar day of each native period with the publication day in Japan', async () => {
  const periods = [
    ['DAILY', '20240229', '2025-02-28', '2025-03-01'],
    ['WEEKLY(FRIDAY)', '20240105', '2025-01-05', '2025-01-06'],
    ['MONTHLY', '202302', '2024-02-29', '2024-03-01'],
    ['QUARTERLY', '202403', '2025-09-30', '2025-10-01'],
    ['SEMIANNUAL', '202401', '2026-06-30', '2026-07-01'],
    ['SEMIANNUAL(SEP)', '202401', '2026-09-30', '2026-10-01'],
    ['SEMIANNUAL(SEP)', '202402', '2027-03-31', '2027-04-01'],
    ['ANNUAL', '2024', '2026-12-31', '2027-01-01'],
    ['ANNUAL(MAR)', '2024', '2027-03-31', '2027-04-01'],
  ] as const;
  publishedRows = periods.map(([frequency, end], index) =>
    metadataRow(`R${index}`, { FREQUENCY: frequency, END_OF_THE_TIME_SERIES: end }),
  );
  const signal = new AbortController().signal;
  for (const store of [await createSqliteCatalog(directory), createFlatCatalog(directory)]) {
    try {
      await store.replace('FM08', signal, true);
      const snapshot = await store.generation('FM08');
      if (!snapshot) throw new Error('Expected a catalog generation');
      for (const [i, [, , equal, after]] of periods.entries()) {
        for (const [day, expected] of [
          [equal, 'whole'],
          [after, 'oldWhole'],
        ] as const) {
          const ranks = await store.rank(
            { ...snapshot, publication: `${day}T00:01:00+09:00` },
            { terms: searchTerms('rate').terms },
            signal,
          );
          expect(ranks[expected], `${day} for ${periods[i]}`).toContain(i + 1);
        }
      }
    } finally {
      await store.close();
    }
  }
});

it.each(['SQLite', 'portable'])(
  'ranks phrase components across %s databases within each age group',
  async (backend) => {
    if (backend === 'portable')
      nativeDriver.error = Object.assign(new Error('Missing binding'), {
        code: 'ERR_DLOPEN_FAILED',
      });
    publishedRows = [
      metadataRow('SUB', { NAME_OF_TIME_SERIES: 'Long-term corporate' }),
      metadataRow('OLD', {
        NAME_OF_TIME_SERIES: 'Long-term rates',
        END_OF_THE_TIME_SERIES: '202510',
      }),
      metadataRow('SPLIT', { NAME_OF_TIME_SERIES: 'Long call term rate' }),
      metadataRow('NEXT', { NAME_OF_TIME_SERIES: 'Long term rates' }),
    ];
    md09Rows = [metadataRow('PREFIX', { NAME_OF_TIME_SERIES: 'Long-term', CATEGORY: 'Rates' })];
    await getCatalog().refresh(new AbortController().signal);
    const codes = async (query: string) => (await search({ query })).series.map((row) => row.code);
    expect(await codes('long-term rate')).toEqual(['NEXT', 'PREFIX', 'SUB', 'OLD']);
    expect(await codes('long/term rate')).toEqual(['NEXT', 'PREFIX', 'SUB', 'OLD']);
    expect(await codes('long term rate')).toEqual(['SPLIT', 'NEXT', 'PREFIX', 'SUB', 'OLD']);
  },
);

it.each(['SQLite', 'portable'])(
  'demotes old periods and discontinued matches only for text on %s',
  async (backend) => {
    if (backend === 'portable')
      nativeDriver.error = Object.assign(new Error('Missing binding'), {
        code: 'ERR_DLOPEN_FAILED',
      });
    publishedRows = [
      metadataRow('OLD', { NAME_OF_TIME_SERIES: 'Rate', END_OF_THE_TIME_SERIES: '202510' }),
      metadataRow('END', { NAME_OF_TIME_SERIES: '(Discontinued) Rate' }),
      metadataRow('EQUAL', { NAME_OF_TIME_SERIES: 'Corporate', END_OF_THE_TIME_SERIES: '202511' }),
      metadataRow('INVALID', {
        NAME_OF_TIME_SERIES: 'Corporate',
        END_OF_THE_TIME_SERIES: '200013',
      }),
      metadataRow('NONE', { NAME_OF_TIME_SERIES: 'Corporate', END_OF_THE_TIME_SERIES: '' }),
    ];
    const all = { db: 'FM08', active_only: false };
    expect((await search({ ...all, query: 'rate' })).series.map((r) => r.code)).toEqual([
      'EQUAL',
      'INVALID',
      'NONE',
      'OLD',
      'END',
    ]);
    expect((await search(all)).series.map((r) => r.code)).toEqual([
      'OLD',
      'END',
      'EQUAL',
      'INVALID',
      'NONE',
    ]);
    expect((await search({ ...all, query: 'old' })).series[0]?.code).toBe('OLD');
  },
);

it.each(['SQLite', 'portable'])(
  'folds metadata and preserves punctuation in %s code lookups',
  async (backend) => {
    if (backend === 'portable')
      nativeDriver.error = Object.assign(new Error('Missing binding'), {
        code: 'ERR_DLOPEN_FAILED',
      });
    publishedRows = [
      metadataRow('A', { NAME_OF_TIME_SERIES: "Wholesalers' Inventory, D.I. year-on-year" }),
      metadataRow('B', { NAME_OF_TIME_SERIES: 'Direct investment DIvision 66.7% + (a)+(b)' }),
      metadataRow('MADR1Z@D', { NAME_OF_TIME_SERIES: 'Iron & Steel' }),
      metadataRow('PRCG20_2200000000%', { NAME_OF_TIME_SERIES: 'DI' }),
      metadataRow('C', { NAME_OF_TIME_SERIES: 'A B' }),
    ];
    for (const [query, codes] of [
      ['Wholesalers’ Inventory', ['A']],
      ['year–on–year', ['A']],
      ['D.I.', ['A', 'PRCG20_2200000000%']],
      ['(D.I.)', ['A', 'PRCG20_2200000000%']],
      ['iron and steel', ['MADR1Z@D']],
      ['... ＩＲＯＮ & Steel', ['MADR1Z@D']],
      ['@', ['MADR1Z@D']],
      ['_', ['PRCG20_2200000000%']],
      ['%', ['PRCG20_2200000000%']],
      ['MADR1Z@D', ['MADR1Z@D']],
      ['PRCG20_2200000000%', ['PRCG20_2200000000%']],
      ['(a)+(b)', ['B']],
      ['D.I. 為替', ['A', 'PRCG20_2200000000%']],
    ] as const) {
      expect(
        (await search({ db: 'FM08', query })).series.map((row) => row.code),
        query,
      ).toEqual(codes);
    }
  },
);

it.each(['SQLite', 'portable'])(
  'expands only whole aliases and currency pairs on %s',
  async (backend) => {
    if (backend === 'portable')
      nativeDriver.error = Object.assign(new Error('Missing binding'), {
        code: 'ERR_DLOPEN_FAILED',
      });
    publishedRows = [
      metadataRow('USD'),
      metadataRow('XUSD'),
      metadataRow('EUROPE', { NAME_OF_TIME_SERIES: 'Europe' }),
      metadataRow('FXERD01', { NAME_OF_TIME_SERIES: 'U.S. dollar / Yen spot rate' }),
      metadataRow('FXERD31', { NAME_OF_TIME_SERIES: 'Euro / US dollar rate' }),
      metadataRow('DER', { NAME_OF_TIME_SERIES: 'USD/JPY' }),
      metadataRow('CG', { NAME_OF_TIME_SERIES: 'Corporate Goods Price Index' }),
      metadataRow('SP', { NAME_OF_TIME_SERIES: 'Services Producer Price Index' }),
      metadataRow('RE', { NAME_OF_TIME_SERIES: 'Real Effective Exchange Rate' }),
      metadataRow('NE', { NAME_OF_TIME_SERIES: 'Nominal Effective Exchange Rate' }),
      metadataRow('BP', { NAME_OF_TIME_SERIES: 'Balance of Payments' }),
      metadataRow('II', { NAME_OF_TIME_SERIES: 'International Investment Position Yen' }),
      metadataRow('FD', { NAME_OF_TIME_SERIES: 'Direct InvestmentNet balance' }),
    ];
    const db = 'FM08';
    for (const [query, codes] of [
      ['USD', ['USD', 'FXERD01', 'FXERD31', 'DER', 'XUSD']],
      ['eur', ['FXERD31', 'EUROPE']],
      ['ＵＳＤ／ＪＰＹ', ['FXERD01', 'DER']],
      ['USD /JPY', ['FXERD01', 'DER']],
      ['EUR/USD', ['FXERD31']],
      ['USD JPY spot', ['FXERD01']],
      ['CGPI', ['CG']],
      ['SPPI', ['SP']],
      ['REER', ['RE']],
      ['NEER', ['NE']],
      ['BOP', ['BP']],
      ['IIP', ['II']],
      ['FDI', ['FD']],
    ] as const) {
      const page = await search({ db, query, limit: 101 });
      expect(
        page.series.map((row) => row.code),
        query,
      ).toEqual(codes);
      expect(page).toMatchObject({ notice: expect.stringContaining('applied 100') });
      expect(page).toMatchObject({ notice: expect.stringContaining('Expanded') });
    }
    for (const query of ['PPI', 'CPI', 'CD', 'M2', 'XUSD', 'IIP/JPY', "FM08'USD"]) {
      const page = await search({ db, query });
      expect(page).not.toHaveProperty('notice');
      expect(page.total).toBe(query.includes('USD') ? 1 : 0);
    }
  },
);

it.each(['SQLite', 'portable'])(
  'keeps old %s text continuations literal, without alias expansion or punctuated phrase folding',
  async (backend) => {
    if (backend === 'portable')
      nativeDriver.error = Object.assign(new Error('Missing binding'), {
        code: 'ERR_DLOPEN_FAILED',
      });
    publishedRows = [
      metadataRow('A', { NAME_OF_TIME_SERIES: 'USD year-on-year' }),
      metadataRow('B', { NAME_OF_TIME_SERIES: 'USD year–on–year' }),
      metadataRow('C', { NAME_OF_TIME_SERIES: 'U.S. dollar year-on-year' }),
      metadataRow('D', { NAME_OF_TIME_SERIES: 'USD year-on-year' }),
    ];
    const input = { db: 'FM08', query: 'USD year-on-year', limit: 1 };
    const first = await search(input);
    expect(first.total).toBe(4);
    const [version, selection, generation] = JSON.parse(
      Buffer.from(first.next_cursor ?? '', 'base64url').toString(),
    );
    for (const prefix of ['', 'code-fragments:']) {
      const cursor = Buffer.from(
        JSON.stringify([version, selection, prefix + generation.slice(7), 1]),
      ).toString('base64url');
      const page = await search({ ...input, cursor });
      expect(page).toMatchObject({ total: 2, series: [{ code: 'D' }], next_cursor: null });
      expect(page).not.toHaveProperty('notice');
    }
  },
);

it.each(['SQLite', 'portable'])('applies every token in long %s queries', async (backend) => {
  if (backend === 'portable')
    nativeDriver.error = Object.assign(new Error('Missing binding'), { code: 'ERR_DLOPEN_FAILED' });
  const query = Array.from({ length: 1080 }, (_, i) => `item${i}`).join(' ');
  publishedRows = [
    metadataRow('BIG', { NOTES: query }),
    metadataRow('OTHER', { NOTES: query.replace('item1079', 'other') }),
  ];
  const page = await search({ db: 'FM08', query });
  expect(page).toMatchObject({ total: 1, series: [{ code: 'BIG' }] });
});

it.each(['SQLite', 'portable'])(
  'deduplicates the first matching occurrence and batches extra paths on %s',
  async (backend) => {
    if (backend === 'portable')
      nativeDriver.error = Object.assign(new Error('Missing binding'), {
        code: 'ERR_DLOPEN_FAILED',
      });
    publishedRows = [
      metadataRow('DUP', { FREQUENCY: 'DAILY', LAYER2: 1 }),
      metadataRow('DUP', { LAYER2: 2 }),
      metadataRow('DUP', { LAYER2: 3 }),
      metadataRow('DUP', { LAYER2: 2 }),
      metadataRow('REST', { NAME_OF_TIME_SERIES: 'DUP rate', CATEGORY: 'Rates' }),
    ];
    md09Rows = [metadataRow('DUP')];
    await getCatalog().refresh(new AbortController().signal);
    const options = { frequency: 'M', limit: 1 };
    for (const query of [undefined, 'exchange', 'DUP']) {
      const first = await search({ ...options, query });
      expect(first).toMatchObject({
        total: query === 'exchange' ? 2 : 3,
        excluded_co_matches: query === 'exchange' ? 1 : 2,
        series: [
          {
            db: 'FM08',
            code: 'DUP',
            ordinal: 2,
            other_layers: [
              [1, 1, 0, 0, 0],
              [1, 3, 0, 0, 0],
            ],
          },
        ],
      });
      expect(first.next_cursor).toBeTruthy();
      const next = await search({ ...options, query, cursor: first.next_cursor ?? '' });
      expect(next.series[0]?.qualified_code).toBe(query ? "MD09'DUP" : "FM08'REST");
    }
  },
);

it('paginates exact bare codes ahead of earlier metadata matches', async () => {
  publishedRows = [metadataRow('OTHER', { NAME_OF_TIME_SERIES: 'FXERD' }), metadataRow('FXERD')];
  const input = { db: 'FM08', query: 'fxerd', limit: 1 };
  const first = await search(input);
  expect(first).toMatchObject({ total: 2, series: [{ code: 'FXERD' }], has_more: true });
  expect(await search({ ...input, cursor: first.next_cursor ?? '' })).toMatchObject({
    total: 2,
    series: [{ code: 'OTHER' }],
    has_more: false,
  });
  expect(await search({ ...input, query: "FM08'FXERD" })).toMatchObject({
    total: 1,
    series: [{ code: 'FXERD' }],
  });
});

it('advertises and renders normalized catalog ranges without changing compact bounds', async () => {
  publishedRows = [
    metadataRow('', { LAYER2: 0 }),
    metadataRow('CALENDAR', {
      FREQUENCY: 'ANNUAL',
      START_OF_THE_TIME_SERIES: 2025,
      END_OF_THE_TIME_SERIES: 2026,
    }),
    metadataRow('FISCAL', {
      FREQUENCY: 'ANNUAL(MAR)',
      START_OF_THE_TIME_SERIES: 2025,
      END_OF_THE_TIME_SERIES: 2026,
    }),
    metadataRow('HALF', {
      FREQUENCY: 'SEMIANNUAL',
      START_OF_THE_TIME_SERIES: 202502,
      END_OF_THE_TIME_SERIES: 202601,
    }),
    metadataRow('FISCAL-HALF', {
      FREQUENCY: 'SEMIANNUAL(SEP)',
      START_OF_THE_TIME_SERIES: 202502,
      END_OF_THE_TIME_SERIES: 202601,
    }),
    metadataRow('MISSING', { START_OF_THE_TIME_SERIES: '', END_OF_THE_TIME_SERIES: '000000' }),
    metadataRow('WEEK', {
      FREQUENCY: 'WEEKLY(FRIDAY)',
      START_OF_THE_TIME_SERIES: 20260102,
      END_OF_THE_TIME_SERIES: 20260109,
    }),
    metadataRow('INVALID-WEEK', {
      FREQUENCY: 'WEEKLY(FRIDAY)',
      START_OF_THE_TIME_SERIES: 202601,
      END_OF_THE_TIME_SERIES: 20260109,
    }),
    metadataRow('DAY', {
      FREQUENCY: 'DAILY',
      START_OF_THE_TIME_SERIES: 20260103,
      END_OF_THE_TIME_SERIES: 20260104,
    }),
  ];
  const result = await search({ db: 'FM08' });
  expect(result.series).toMatchObject([
    { code: 'CALENDAR', start: '2025', end: '2026', recorded_start: '2025', recorded_end: '2026' },
    { code: 'FISCAL', recorded_start: '2025', recorded_end: '2026' },
    {
      code: 'HALF',
      start: '202502',
      end: '202601',
      recorded_start: '2025-H2',
      recorded_end: '2026-H1',
    },
    { code: 'FISCAL-HALF', recorded_start: '2025-H2', recorded_end: '2026-H1' },
    { code: 'MISSING', start: '', end: '000000', recorded_start: null, recorded_end: null },
    { code: 'WEEK', recorded_start: '2026-01-02', recorded_end: '2026-01-09' },
    {
      code: 'INVALID-WEEK',
      start: '202601',
      end: '20260109',
      recorded_start: null,
      recorded_end: '2026-01-09',
    },
    { code: 'DAY', recorded_start: '2026-01-03', recorded_end: '2026-01-04' },
  ]);
  const headers = await runToolContract(bojListReference, { topic: 'layers', db: 'FM08' });
  const header = resultPayload(headers, bojListReference.output.parse).layers?.[0];
  expect(header).toBeDefined();
  expect(header).not.toHaveProperty('recorded_start');
  expect(header).not.toHaveProperty('recorded_end');
  expect(z.toJSONSchema(bojSearchSeries.output)).toMatchObject({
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
  const reference = z.toJSONSchema(bojListReference.output);
  expect(reference).not.toHaveProperty('properties.layers.items.properties.recorded_start');
  expect(reference).not.toHaveProperty('properties.layers.items.properties.recorded_end');
});

it.each(['SQLite', 'portable'])(
  'finds code fragments in a reopened %s catalog',
  async (backend) => {
    if (backend === 'portable')
      nativeDriver.error = Object.assign(new Error('Native binding could not load.'), {
        code: 'ERR_DLOPEN_FAILED',
      });
    publishedRows = [
      metadataRow('FXERD01'),
      metadataRow('OTHER', { NAME_OF_TIME_SERIES: 'FXERD exchange rate' }),
      metadataRow('FXERD02', { FREQUENCY: 'WEEKLY(FRIDAY)' }),
      metadataRow('FXERD37', { NAME_OF_TIME_SERIES: '(Discontinued) series' }),
      metadataRow('PRCG20_XERD_S'),
    ];
    await search({ db: 'FM08' });
    await closeCatalog();
    const input = { db: 'FM08', query: 'ＦＸＥＲＤ exchange', limit: 1 };
    const first = await search(input);
    expect(first).toMatchObject({ total: 3, series: [{ code: 'OTHER' }], has_more: true });
    const second = await search({ ...input, cursor: first.next_cursor ?? '' });
    expect(second).toMatchObject({ total: 3, series: [{ code: 'FXERD01' }], has_more: true });
    expect(await search({ ...input, cursor: second.next_cursor ?? '' })).toMatchObject({
      total: 3,
      series: [{ code: 'FXERD02' }],
      has_more: false,
    });
    const [version, selection, generation] = JSON.parse(
      Buffer.from(first.next_cursor ?? '', 'base64url').toString(),
    );
    const pastEnd = Buffer.from(JSON.stringify([version, selection, generation, 3])).toString(
      'base64url',
    );
    expect(await search({ ...input, cursor: pastEnd })).toMatchObject({
      total: 3,
      series: [],
      next_cursor: null,
    });
    expect(await search({ db: 'FM08', query: 'xerd', frequency: 'M', limit: 101 })).toMatchObject({
      total: 3,
      series: [{ code: 'FXERD01' }, { code: 'OTHER' }, { code: 'PRCG20_XERD_S' }],
      notice: expect.stringContaining('applied 100'),
    });
    expect(await search({ db: 'FM08', query: '20_xerd' })).toMatchObject({
      total: 1,
      series: [{ code: 'PRCG20_XERD_S' }],
    });
    expect(await search({ db: 'FM08', query: "FM08'FXERD" })).toMatchObject({
      total: 0,
      series: [],
    });
    expect(fetched).toEqual(['FM08']);
  },
);

it('suggests including discontinued series only on an empty active-only result', async () => {
  publishedRows = [metadataRow('FXERD37', { NAME_OF_TIME_SERIES: '(Discontinued) series' })];
  const input = { query: "FM08'FXERD37" };
  expect(await search(input)).toMatchObject({
    total: 0,
    hint: expect.stringContaining('active_only: false'),
  });
  const all = await search({ ...input, active_only: false });
  expect(all).toMatchObject({ total: 1, series: [{ code: 'FXERD37', discontinued: true }] });
  expect(all.hint).toBeUndefined();
  const missing = await search({ query: "FM08'UNKNOWN", active_only: false });
  expect(missing).toMatchObject({
    total: 0,
    hint: expect.stringContaining('Try fewer search words'),
  });
  expect(missing.hint).not.toContain('active_only');
  expect(fetched).toEqual(['FM08']);
});

it('continues code-fragment cursors in source order across a name and code collision', async () => {
  publishedRows = [
    metadataRow('RATE'),
    metadataRow('RATE-X', { NAME_OF_TIME_SERIES: 'Corporate' }),
    metadataRow('OTHER', { NAME_OF_TIME_SERIES: 'Call rate' }),
  ];
  const browse = await search({ db: 'FM08', limit: 1 });
  const [version, , generation] = JSON.parse(
    Buffer.from(browse.next_cursor ?? '', 'base64url').toString(),
  );
  const selection = fingerprint(['search', 'rate', 'FM08', undefined, true, 1]);
  const cursor = Buffer.from(
    JSON.stringify([version, selection, `code-fragments:${generation.split(':').at(-1)}`, 1]),
  ).toString('base64url');
  const input = { db: 'FM08', query: 'rate', limit: 1 };
  const second = await search({ ...input, cursor });
  expect(second).toMatchObject({ total: 3, series: [{ code: 'RATE-X' }] });
  expect(await search({ ...input, cursor: second.next_cursor ?? '' })).toMatchObject({
    total: 3,
    series: [{ code: 'OTHER' }],
    next_cursor: null,
  });
});

it('continues a pre-upgrade text cursor with its original match set', async () => {
  publishedRows = [
    metadataRow('TEXT-A', { NAME_OF_TIME_SERIES: 'FXERD exchange' }),
    metadataRow('FXERD01'),
    metadataRow('TEXT-B', { NAME_OF_TIME_SERIES: 'FXERD exchange' }),
    metadataRow('TEXT-C', { NAME_OF_TIME_SERIES: 'FXERD exchange' }),
  ];
  const browse = await search({ db: 'FM08', limit: 1 });
  const [version, , generation] = JSON.parse(
    Buffer.from(browse.next_cursor ?? '', 'base64url').toString(),
  );
  const query = 'FXERD exchange';
  const oldSelection = fingerprint(['search', query, 'FM08', undefined, true, 1]);
  const legacyCursor = Buffer.from(
    JSON.stringify([version, oldSelection, generation.split(':').at(-1), 1]),
  ).toString('base64url');
  const input = { db: 'FM08', query, limit: 1 };
  const legacyPage = await search({ ...input, cursor: legacyCursor });
  expect(legacyPage).toMatchObject({ total: 3, series: [{ code: 'TEXT-B' }], has_more: true });
  expect(await search({ ...input, cursor: legacyPage.next_cursor ?? '' })).toMatchObject({
    total: 3,
    series: [{ code: 'TEXT-C' }],
    next_cursor: null,
  });
  const newPage = await search(input);
  expect(newPage).toMatchObject({ total: 4, series: [{ code: 'TEXT-A' }], has_more: true });
  const second = await search({ ...input, cursor: newPage.next_cursor ?? '' });
  expect(second).toMatchObject({ total: 4, series: [{ code: 'TEXT-B' }] });
  const third = await search({ ...input, cursor: second.next_cursor ?? '' });
  expect(third).toMatchObject({ total: 4, series: [{ code: 'TEXT-C' }] });
  expect(await search({ ...input, cursor: third.next_cursor ?? '' })).toMatchObject({
    total: 4,
    series: [{ code: 'FXERD01' }],
    next_cursor: null,
  });
});

it('deduplicates qualified codes across separators and expires pre-upgrade offsets', async () => {
  publishedRows = [metadataRow('USD', { LAYER2: 1 }), metadataRow('USD', { LAYER2: 2 })];
  for (const query of ["CO'USD", 'co’usd', 'CO＇USD']) {
    expect(await search({ query, limit: 1 })).toMatchObject({
      total: 1,
      series: [{ db: 'CO', code: 'USD', layer: [1, 1, 0, 0, 0], other_layers: [[1, 2, 0, 0, 0]] }],
      next_cursor: null,
    });
  }
  for (const [query, db, generation] of [
    ["co'usd", undefined, 'old'],
    [undefined, 'CO', 'old'],
    ['usd', 'CO', 'ranked:old'],
  ] as const) {
    const legacy = fingerprint(['search', query ?? '', db, undefined, true, 1]);
    const cursor = Buffer.from(JSON.stringify([1, legacy, generation, 1])).toString('base64url');
    expectToolError(
      await runToolContract(bojSearchSeries, { query, db, limit: 1, cursor }),
      'cursor_expired',
      'without a cursor',
    );
  }
  expect(fetched).toEqual(['CO']);
});

it('rejects unknown and conflicting qualified search databases before catalog I/O', async () => {
  for (const separator of ["'", '’', '＇']) {
    expectToolError(
      await runToolContract(bojSearchSeries, { query: `FM8${separator}USD`, db: 'FM08' }),
      'invalid_database',
      'boj_list_reference',
    );
    expectToolError(
      await runToolContract(bojSearchSeries, { query: `CO${separator}USD`, db: 'FM08' }),
      'database_mismatch',
      'set it to CO',
    );
  }
  expect(fetched).toEqual([]);
  expect(await readdir(directory)).toEqual([]);
});

it('loads one database on demand, paginates bilingual literal matches, and preserves blanks', async () => {
  const input = { db: ' fm08 ', query: 'ドル exchange', limit: 1 };
  const first = await search(input);
  expect(first).toMatchObject({
    series: [
      {
        code: 'TEST-SECOND',
        qualified_code: "FM08'TEST-SECOND",
        nameJa: '為替レート',
        unitJa: '',
        notesJa: 'ドル',
        ordinal: 3,
      },
    ],
    total: 3,
    has_more: true,
    excluded_co_matches: null,
  });
  const second = await search({ ...input, cursor: first.next_cursor ?? '' });
  expect(second.series.map(({ code }) => code)).toEqual(['USD']);
  const third = await search({ ...input, cursor: second.next_cursor ?? '' });
  expect(third).toMatchObject({ series: [{ code: 'WEEK' }], next_cursor: null, has_more: false });
  expect(fetched).toEqual(['FM08']);
  expect(
    (await search({ db: 'FM08', query: 'USD', active_only: false })).series.map(({ code }) => code),
  ).toEqual(['USD', 'OLD']);
  expect(
    await search({ db: 'FM08', query: 'ＥＸＣＨＡＮＧＥ ドル', frequency: 'W', limit: 1000 }),
  ).toMatchObject({
    series: [{ code: 'WEEK', frequency: 'W5' }],
    notice: expect.stringContaining('applied 100'),
  });
  for (const [frequency, codes] of [
    ['weekly', ['WEEK']],
    ['Weekly(Friday)', ['WEEK']],
    ['WEEKLY(MONDAY)', []],
    [' monthly ', ['TEST-SECOND', 'USD']],
  ] as const) {
    expect(
      (await search({ db: 'FM08', frequency })).series.map(({ code }) => code),
      frequency,
    ).toEqual(codes);
  }
  expectToolError(
    await runToolContract(bojSearchSeries, { db: 'FM08', frequency: 'WEEKLY (MONDAY)' }),
    'invalid_frequency',
    'boj_list_reference',
  );
  expect(await search({ db: 'FM08', query: 'no results here' })).toMatchObject({
    total: 0,
    series: [],
    has_more: false,
    hint: expect.stringContaining('Try fewer search words'),
  });
  expectToolError(
    await runToolContract(bojSearchSeries, {
      ...input,
      query: 'other',
      cursor: first.next_cursor ?? '',
    }),
    'invalid_cursor',
  );
});

it.each(['SQLite', 'portable'])(
  'ranks distinct codes across databases on %s and preserves legacy occurrences',
  async (backend) => {
    if (backend === 'portable')
      nativeDriver.error = Object.assign(new Error('Missing binding'), {
        code: 'ERR_DLOPEN_FAILED',
      });
    publishedRows = [
      metadataRow('FIRST', { NAME_OF_TIME_SERIES: 'Corporate', NOTES: 'call' }),
      metadataRow('PREFIX', { NAME_OF_TIME_SERIES: 'Callback', CATEGORY: 'Rates' }),
      metadataRow('DUP', { NAME_OF_TIME_SERIES: 'Call rates', LAYER2: 1 }),
      metadataRow('DUP', { NAME_OF_TIME_SERIES: '_Call rate (overnight)', LAYER2: 2 }),
      metadataRow('CALL', { NAME_OF_TIME_SERIES: 'Rates' }),
      metadataRow('OLD', { NAME_OF_TIME_SERIES: '(Discontinued) Call rates' }),
      metadataRow('HALF', { NAME_OF_TIME_SERIES: 'Recall' }),
    ];
    md09Rows = [
      metadataRow('FULL', { NAME_OF_TIME_SERIES: 'ＣＡＬＬ／Ｒａｔｅ' }),
      metadataRow('CATS', { NAME_OF_TIME_SERIES: 'Monthly', CATEGORY: 'Call rate' }),
    ];
    await getCatalog().refresh(new AbortController().signal);
    const input = { query: 'call rate', limit: 2 };
    let page = await search(input);
    const occurrences: [string, number][] = [];
    const [version, selection, generation] = JSON.parse(
      Buffer.from(page.next_cursor ?? '', 'base64url').toString(),
    );
    expect(generation).toMatch(/^series:/);
    for (let turn = 0; turn < 3; turn++) {
      expect(page).toMatchObject({ total: 6, excluded_co_matches: 4, has_more: turn < 2 });
      for (const row of page.series) occurrences.push([row.code, row.ordinal]);
      if (page.next_cursor) page = await search({ ...input, cursor: page.next_cursor });
    }
    expect(occurrences).toEqual([
      ['DUP', 3],
      ['FULL', 1],
      ['PREFIX', 2],
      ['CATS', 2],
      ['FIRST', 1],
      ['CALL', 5],
    ]);
    expect(page.next_cursor).toBeNull();
    for (const prefix of ['', 'code-fragments:']) {
      const cursor = Buffer.from(
        JSON.stringify([version, selection, prefix + generation.slice(7), 2]),
      ).toString('base64url');
      const continuation = await search({ ...input, cursor });
      expect(continuation).toMatchObject({
        total: prefix ? 7 : 6,
        excluded_co_matches: prefix ? 5 : 4,
        series: [
          { code: 'DUP', ordinal: 3 },
          { code: 'DUP', ordinal: 4 },
        ],
      });
    }
    const bare = await search({ query: 'call', db: 'FM08', active_only: false });
    expect(bare.series.map((row) => row.code)).toEqual([
      'CALL',
      'DUP',
      'PREFIX',
      'FIRST',
      'HALF',
      'OLD',
    ]);
    expect(await search({ query: "FM08'CALL" })).toMatchObject({
      total: 1,
      series: [{ code: 'CALL' }],
    });
  },
);

it('suggests coverage sources only for a ready, empty, unscoped selection', async () => {
  const cold = await search({ query: 'GDP' });
  expect(cold.status).toBe('catalog_loading');
  expect(cold.hint).not.toContain('coverage_gaps');
  await getCatalog().refresh(new AbortController().signal);
  for (const query of ['CPI', 'GDP', '国内総生産', '消費者物価指数']) {
    const empty = await search({ query });
    expect(empty.total).toBe(0);
    expect(empty.hint).toContain('boj_list_reference with topic coverage_gaps');
    expect(empty.hint).toContain('active_only: false');
  }
  for (const input of [
    { db: 'FM08', query: 'GDP' },
    { query: "FM08'GDP" },
    { query: 'exchange' },
  ]) {
    expect((await search(input)).hint ?? '').not.toContain('coverage_gaps');
  }
  expect((await search({ query: 'GDP', active_only: false })).hint).not.toContain('active_only');
});

it('returns cold global loading, then exact totals with CO excluded under the same filters', async () => {
  const cold = await search({ query: 'ドル', frequency: 'M' });
  expect(cold).toMatchObject({
    status: 'catalog_loading',
    series: [],
    total: null,
    has_more: false,
    missing: expect.arrayContaining(['FM08']),
    hint: expect.any(String),
  });
  expect(cold.missing).not.toContain('CO');
  await getCatalog().refresh(new AbortController().signal);
  const ready = await search({ query: 'ドル', frequency: 'M' });
  expect(ready).toMatchObject({
    status: 'ready',
    total: 2,
    excluded_co_matches: 2,
    excluded_co_status: 'complete',
    series: [
      { db: 'FM08', code: 'TEST-SECOND' },
      { db: 'FM08', code: 'USD' },
    ],
  });
  expect((await search({ db: 'co', frequency: 'M' })).series.map(({ db }) => db)).toEqual([
    'CO',
    'CO',
  ]);
  expect(fetched).toHaveLength(50);
  const paths = resultPayload(
    await runToolContract(bojListReference, { topic: 'databases', limit: 100 }),
    bojListReference.output.parse,
  );
  expect(paths.total).toBe(50);
  expect(paths.entries.find(({ code }) => code === 'FM08')).toMatchObject({
    count: 4,
    frequencies: ['M', 'W5'],
    status: 'ready',
    publication: '2026-11-30T09:00:00+09:00',
  });
});

it('preserves duplicate MD09 codes in both branches and resolves each code only once', async () => {
  md09Rows = [
    metadataRow('MA03021001F', { LAYER1: 2, LAYER2: 33 }),
    metadataRow('MA03021001F', { LAYER1: 2, LAYER2: 60 }),
    metadataRow('MA03021001S', { LAYER1: 1, LAYER2: 1 }),
    metadataRow('MA03021001S', { LAYER1: 1, LAYER2: 34 }),
  ];
  const signal = new AbortController().signal;
  const catalog = getCatalog();
  const outcomes = await Promise.all([
    catalog.matchBranch({ db: 'MD09', layer: [2, 33], frequency: 'M' }, signal),
    catalog.matchBranch({ db: 'MD09', layer: [2, 60], frequency: 'M' }, signal),
    catalog.resolveCodes(["MD09'MA03021001F", "MD09'MA03021001S"], signal),
  ]);
  expect(outcomes).toMatchObject([
    { total: 1, rows: [{ code: 'MA03021001F', layer: [2, 33, 0, 0, 0] }] },
    { total: 1, rows: [{ code: 'MA03021001F', layer: [2, 60, 0, 0, 0] }] },
    {
      ambiguous: [],
      missing: [],
      rows: [
        { code: 'MA03021001F', ordinal: 1 },
        { code: 'MA03021001S', ordinal: 3 },
      ],
    },
  ]);
  await expect(catalog.verify()).resolves.toMatchObject({ ready: ['MD09'] });
  expect(fetched).toEqual(['MD09']);
});

it('seeks by code for the first active occurrence on a reopened catalog', async () => {
  md09Rows = [
    metadataRow('SAME', { NAME_OF_TIME_SERIES: '(Discontinued) first', LAYER2: 1 }),
    metadataRow('OTHER', { LAYER2: 2 }),
    metadataRow('SAME', { LAYER2: 3 }),
    metadataRow('SAME', { LAYER2: 4 }),
  ];
  const signal = new AbortController().signal;
  const storage = await createSqliteCatalog(directory);
  try {
    await storage.replace('MD09', signal, false);
  } finally {
    await storage.close();
  }

  const inspect = vi.fn((handle: SqliteHandle) => vi.spyOn(handle, 'prepare'));
  nativeDriver.inspect = inspect;
  const reopened = await createSqliteCatalog(directory);
  try {
    const generation = await reopened.generation('MD09');
    if (!generation) throw new Error('Expected the published MD09 generation.');
    const codes = ['SAME', 'OTHER', 'MISSING'];
    const filter = { codes, activeOnly: true, uniqueCodes: true };
    expect(await reopened.select(generation, filter, 1, 1, signal)).toMatchObject({
      total: 2,
      rows: [{ code: 'SAME', ordinal: 3, layer: [1, 3, 0, 0, 0] }],
    });
    const handle = inspect.mock.calls[0]?.[0];
    if (!handle) throw new Error('Expected to observe the catalog connection.');
    const calls = vi.mocked(handle.prepare).mock.calls;
    const queries = calls.map(([sql]) => sql).filter((sql) => sql.includes('AS occurrence'));
    expect(queries).toHaveLength(2);
    for (const sql of queries) {
      const paging = sql.includes('LIMIT') ? [1, 1] : [];
      const details = handle
        .prepare<{ detail: string }>(`EXPLAIN QUERY PLAN ${sql}`)
        .all('MD09', generation.id, JSON.stringify(codes), ...paging)
        .map(({ detail }) => detail);
      expect(details).toContainEqual(expect.stringMatching(/SEARCH occurrence .+\([^)]*\bcode=\?/));
      expect(details).toContainEqual(
        expect.stringContaining(
          'SEARCH r USING INDEX catalog_code_db_generation_idx (code=? AND db=? AND generation=?)',
        ),
      );
    }
    const start = calls.length;
    expect(
      await reopened.select(
        generation,
        { exactMode: 'only', exact: 'SAME', activeOnly: true },
        1,
        1,
        signal,
      ),
    ).toMatchObject({ total: 2, rows: [{ ordinal: 4 }] });
    const exactQueries = calls
      .slice(start)
      .map(([sql]) => sql)
      .filter((sql) => sql.includes('r.code = ?'));
    expect(exactQueries).toHaveLength(2);
    for (const sql of exactQueries) {
      const details = handle
        .prepare<{ detail: string }>(`EXPLAIN QUERY PLAN ${sql}`)
        .all('MD09', generation.id, 'SAME', ...(sql.includes('LIMIT') ? [1, 1] : []))
        .map(({ detail }) => detail);
      expect(details).toContainEqual(
        expect.stringContaining(
          'SEARCH r USING INDEX catalog_code_db_generation_idx (code=? AND db=? AND generation=?)',
        ),
      );
    }
    expect(await reopened.select(generation, filter, 1, 2, signal)).toEqual({ total: 2, rows: [] });
    expect(
      await reopened.select(generation, { ...filter, codes: ['MISSING'] }, 1, 0, signal),
    ).toEqual({ total: 0, rows: [] });
  } finally {
    await reopened.close();
  }
});

it('looks up branch-page payloads by roster ordinal and generation', async () => {
  publishedRows = [
    metadataRow('B', { LAYER3: 1 }),
    metadataRow('A', { LAYER3: 2 }),
    metadataRow('B', { LAYER3: 3 }),
    metadataRow('C', { LAYER3: 4 }),
  ];
  const signal = new AbortController().signal;
  const inspect = vi.fn((handle: SqliteHandle) => vi.spyOn(handle, 'prepare'));
  nativeDriver.inspect = inspect;
  const sqlite = await createSqliteCatalog(directory);
  const portable = createFlatCatalog(directory);
  try {
    await sqlite.replace('FM08', signal, false);
    await portable.replace('FM08', signal, false);
    const generation = await sqlite.generation('FM08');
    const flatGeneration = await portable.generation('FM08');
    const handle = inspect.mock.calls[0]?.[0];
    if (!handle || !generation || !flatGeneration) throw new Error('Expected both catalogs.');
    handle
      .prepare(
        "INSERT INTO catalog (id, db, generation, code, ordinal) VALUES ('stale', 'FM08', 'old', 'A', 2)",
      )
      .run();
    const page = await sqlite.branch(generation, [1, 2], 'M', 2, 1, signal);
    expect(page).toMatchObject({
      exists: true,
      total: 4,
      selectedTotal: 3,
      availableFrequencies: ['M'],
      hasRepeatedSeries: true,
      rows: [
        { code: 'A', ordinal: 2 },
        { code: 'C', ordinal: 4 },
      ],
    });
    expect(page).toEqual(await portable.branch(flatGeneration, [1, 2], 'M', 2, 1, signal));
    expect(await sqlite.branch(generation, [1, 2], 'M', 2, 3, signal)).toMatchObject({
      rows: [],
      selectedTotal: 3,
    });
    const [sql] =
      vi.mocked(handle.prepare).mock.calls.find(([query]) => query.includes('row.payload')) ?? [];
    if (!sql) throw new Error('Expected a roster payload query.');
    const details = handle
      .prepare<{ detail: string }>(`EXPLAIN QUERY PLAN ${sql}`)
      .all('FM08', generation.id, 'M', 1, 2, 2, 1, 'FM08', generation.id)
      .map(({ detail }) => detail);
    expect(details).toContain('MATERIALIZE roster');
    expect(details).toContainEqual(
      expect.stringContaining(
        'SEARCH row USING INDEX catalog_db_generation_ordinal_idx (db=? AND generation=? AND ordinal=?)',
      ),
    );
  } finally {
    await sqlite.close();
    await portable.close();
  }
});

it('serves the previous generation during a failed refresh and invalidates its cursor after replacement', async () => {
  const input = { db: 'FM08', query: 'exchange', limit: 1 };
  const first = await search(input);
  expect(first.next_cursor).toEqual(expect.any(String));
  vi.setSystemTime(new Date('2026-12-01T00:00:00Z'));
  failExport = true;
  expect(await search(input)).toMatchObject({
    status: 'ready',
    total: 3,
    stale: [{ db: 'FM08', ageMs: 86_400_000 }],
  });
  const signal = new AbortController().signal;
  await expect(
    getCatalog().resolveCodes(["FM08'USD"], signal, { refresh: true }),
  ).rejects.toThrow();
  expect((await search(input)).next_cursor).toBe(first.next_cursor);
  await expect(
    getCatalog().resolveCodes(["FM08'USD"], signal, { refresh: true }),
  ).rejects.toThrow();

  failExport = false;
  publishedRows = [metadataRow('USD')];
  await expect(
    getCatalog().resolveCodes(["FM08'USD"], signal, { refresh: true }),
  ).resolves.toMatchObject({
    status: 'ready',
    stale: [],
    rows: [{ code: 'USD' }],
  });
  expectToolError(
    await runToolContract(bojSearchSeries, {
      ...input,
      cursor: first.next_cursor ?? '',
    }),
    'cursor_expired',
    'without a cursor',
  );
  for (const changed of [
    { ...input, cursor: 'invalid!' },
    { ...input, limit: 2, cursor: first.next_cursor ?? '' },
  ]) {
    expectToolError(await runToolContract(bojSearchSeries, changed), 'invalid_cursor');
  }
});

it('expires reference cursors when the catalog changes before checking the parent', async () => {
  publishedRows = [
    metadataRow('', { NAME_OF_TIME_SERIES: 'Parent' }),
    metadataRow('', { NAME_OF_TIME_SERIES: 'Child 1', LAYER3: 1 }),
    metadataRow('', { NAME_OF_TIME_SERIES: 'Child 2', LAYER3: 2 }),
  ];
  const layers = { topic: 'layers' as const, db: 'FM08', layer: [1, 2], limit: 1 };
  const databases = { topic: 'databases' as const, limit: 1 };
  const cursors = [];
  for (const input of [layers, databases]) {
    const result = resultPayload(
      await runToolContract(bojListReference, input),
      bojListReference.output.parse,
    );
    expect(result.has_more).toBe(true);
    cursors.push(result.next_cursor ?? '');
  }
  publishedRows = [metadataRow('USD', { LAYER2: 9 })];
  const signal = new AbortController().signal;
  await getCatalog().resolveCodes(["FM08'USD"], signal, { refresh: true });
  expectToolError(
    await runToolContract(bojListReference, { ...layers, cursor: cursors[0] }),
    'cursor_expired',
    'without a cursor',
  );
  expectToolError(
    await runToolContract(bojListReference, { ...databases, cursor: cursors[1] }),
    'cursor_expired',
    'without a cursor',
  );
  expectToolError(await runToolContract(bojListReference, layers), 'unknown_branch', 'path');
});

it('reports an unavailable database when no validated publication exists', async () => {
  failExport = true;
  expect(await search({ db: 'FM08' })).toMatchObject({
    status: 'catalog_unavailable',
    failed: ['FM08'],
    missing: ['FM08'],
    total: null,
    series: [],
    hint: expect.any(String),
  });
});

it('applies the search cap to a larger result and returns the last entry on continuation', async () => {
  publishedRows = Array.from({ length: 101 }, (_, index) =>
    metadataRow(`CODE-${String(index).padStart(3, '0')}`),
  );
  const first = await search({ db: 'FM08', limit: 102 });
  expect(first).toMatchObject({
    total: 101,
    has_more: true,
    notice: 'Requested 102 series; applied 100.',
  });
  expect(first.series).toHaveLength(100);
  expect(first.series.at(-1)?.code).toBe('CODE-099');
  expect(await search({ db: 'FM08', limit: 100, cursor: first.next_cursor ?? '' })).toMatchObject({
    series: [{ code: 'CODE-100' }],
    total: 101,
    has_more: false,
    next_cursor: null,
  });
});

it('pages bilingual layer headers and validates filters on reference topics', async () => {
  const input = { topic: 'layers', db: 'fm08', limit: 1 } as const;
  const first = resultPayload(
    await runToolContract(bojListReference, input),
    bojListReference.output.parse,
  );
  expect(first).toMatchObject({
    total: 2,
    layers: [{ name: 'Rates', layer: [1, 0, 0, 0, 0] }],
    has_more: true,
  });
  expect(first.layers?.[0]).not.toHaveProperty('qualified_code');
  expect(JSON.parse(Buffer.from(first.next_cursor ?? '', 'base64url').toString())[1]).toBe(
    'ZH4w4lrN29PNGo7R6-A4W9hemkwAc4oBYJVRI9Jt0-A',
  );
  const next = resultPayload(
    await runToolContract(bojListReference, {
      ...input,
      cursor: first.next_cursor ?? '',
    }),
    bojListReference.output.parse,
  );
  expect(next).toMatchObject({
    layers: [{ name: 'Spot', nameJa: '直物', layer: [1, 2, 4, 0, 0] }],
    next_cursor: null,
  });
  expectToolError(
    await runToolContract(bojListReference, { topic: 'layers' }),
    'database_required',
  );
  expectToolError(
    await runToolContract(bojListReference, { topic: 'coverage_gaps', db: 'FM08' }),
    'invalid_reference_filter',
  );
});

it.each(['SQLite', 'portable'])('pages nested immediate children on %s', async (backend) => {
  if (backend === 'portable')
    nativeDriver.error = Object.assign(new Error('Native binding could not load.'), {
      code: 'ERR_DLOPEN_FAILED',
    });
  publishedRows = [
    metadataRow('', { NAME_OF_TIME_SERIES: 'Parent' }),
    metadataRow('', { NAME_OF_TIME_SERIES: 'Child 4', LAYER3: 4 }),
    metadataRow('', { NAME_OF_TIME_SERIES: 'Grandchild', LAYER3: 4, LAYER4: 2 }),
    metadataRow('', { NAME_OF_TIME_SERIES: 'Child 1', LAYER3: 1 }),
    metadataRow('', { NAME_OF_TIME_SERIES: 'Deep leaf', LAYER3: 1, LAYER4: 3, LAYER5: 7 }),
    metadataRow('SERIES', { LAYER3: 2, LAYER4: 3, LAYER5: 4 }),
    ...Array.from({ length: 101 }, (_, i) =>
      metadataRow('', { NAME_OF_TIME_SERIES: `Other child ${i + 1}`, LAYER2: 3, LAYER3: i + 1 }),
    ),
  ];
  const read = async (input: Parameters<typeof runToolContract<typeof bojListReference>>[1]) =>
    resultPayload(await runToolContract(bojListReference, input), bojListReference.output.parse);
  const input = { topic: 'layers', db: 'FM08', limit: 1 } as const;
  const first = await read({ ...input, layer: '1, 2' });
  expect(first).toMatchObject({
    total: 2,
    layers: [{ name: 'Child 4', layer: [1, 2, 4, 0, 0], path: [1, 2, 4] }],
    has_more: true,
  });
  const cursor = first.next_cursor ?? '';
  expect(await read({ ...input, layer: [1, 2], cursor })).toMatchObject({
    total: 2,
    layers: [{ name: 'Child 1', layer: [1, 2, 1, 0, 0] }],
    next_cursor: null,
  });
  expect(await read({ ...input, layer: first.layers?.[0]?.path })).toMatchObject({
    total: 1,
    layers: [{ name: 'Grandchild', layer: [1, 2, 4, 2, 0] }],
  });
  const capped = await read({ ...input, layer: [1, 3], limit: 101 });
  expect(capped).toMatchObject({
    total: 101,
    has_more: true,
    notice: 'Requested 101 entries; applied 100.',
  });
  expect(capped.layers).toHaveLength(100);
  expect(
    await read({ ...input, layer: '1,3', limit: 100, cursor: capped.next_cursor ?? '' }),
  ).toMatchObject({
    total: 101,
    layers: [{ name: 'Other child 101', layer: [1, 3, 101, 0, 0] }],
    next_cursor: null,
  });
  for (const layer of [
    [1, 2, 4, 2],
    [1, 2, 1, 3, 7],
  ]) {
    expect(await read({ ...input, layer })).toMatchObject({
      total: 0,
      layers: [],
      next_cursor: null,
      hint: expect.stringContaining('boj_get_series_observations'),
    });
  }
  for (const layer of [[999], [1, 2, 4, 2, 9]]) {
    expectToolError(
      await runToolContract(bojListReference, { ...input, layer }),
      'unknown_branch',
      'path',
    );
  }
  for (const layer of [
    [1, 2, 2],
    [1, 2, 2, 3, 4],
  ]) {
    expect(await read({ ...input, layer })).toMatchObject({
      status: 'ready',
      total: 0,
      layers: [],
      next_cursor: null,
      hint: expect.stringContaining('boj_get_series_observations'),
    });
  }
  for (const layer of [undefined, [1, 3]]) {
    expectToolError(
      await runToolContract(bojListReference, { ...input, ...(layer && { layer }), cursor }),
      'invalid_cursor',
    );
  }
  const full = await read(input);
  expectToolError(
    await runToolContract(bojListReference, {
      ...input,
      layer: [1, 2],
      cursor: full.next_cursor ?? '',
    }),
    'invalid_cursor',
  );
  expectToolError(
    await runToolContract(bojListReference, { topic: 'frequencies', layer: [1] }),
    'invalid_reference_filter',
    'layer',
  );
  expect(bojListReference.input.safeParse({ ...input, layer: [1, '*'] }).success).toBe(false);
  for (const layer of ['1,*', '1,0', [1, 0], '9007199254740993']) {
    const invalid = await runToolContract(bojListReference, { ...input, layer });
    expect(invalid).toMatchObject({
      isError: true,
      structuredContent: { error: { code: -32602 } },
      content: [{ type: 'text', text: expect.stringContaining('layer') }],
    });
  }

  const [version, selection, generation] = JSON.parse(Buffer.from(cursor, 'base64url').toString());
  expect(
    await read({
      ...input,
      layer: [1, 2],
      cursor: Buffer.from(JSON.stringify([version, selection, generation, 20])).toString(
        'base64url',
      ),
    }),
  ).toMatchObject({ total: 2, layers: [], next_cursor: null });
});

it('serves static reference pages on a cold catalog', async () => {
  const read = async (input: Parameters<typeof runToolContract<typeof bojListReference>>[1]) =>
    resultPayload(await runToolContract(bojListReference, input), bojListReference.output.parse);
  expect(await read({ topic: 'frequencies', limit: 1000 })).toMatchObject({
    total: 15,
    notice: expect.stringContaining('applied 100'),
    entries: expect.arrayContaining([
      { code: 'W5', name: 'Weekly (Friday)', format: 'YYYY-MM-DD' },
    ]),
  });
  const coverage = { topic: 'coverage_gaps', limit: 2 } as const;
  const first = await read(coverage);
  expect(first).toMatchObject({
    total: 4,
    entries: [
      {
        url: 'https://www.mof.go.jp/english/policy/jgbs/reference/interest_rate/index.htm',
        description: expect.stringContaining('boj_get_jgb_yields'),
      },
      { url: 'https://www.boj.or.jp/en/mopo/mpmsche_minu/index.htm' },
    ],
  });
  expect(await read({ ...coverage, cursor: first.next_cursor ?? '' })).toMatchObject({
    total: 4,
    next_cursor: null,
    entries: [
      {
        name: 'Consumer Price Index',
        url: 'https://www.stat.go.jp/english/data/cpi/index.html',
        description: expect.stringContaining('Statistics Bureau'),
      },
      {
        name: 'GDP and national accounts',
        url: 'https://www.esri.cao.go.jp/en/sna/menu.html',
        description: expect.stringContaining('Cabinet Office'),
      },
    ],
  });
  expect(await read({ topic: 'policy_rates' })).toMatchObject({
    total: 5,
    entries: expect.arrayContaining([expect.objectContaining({ code: 'MADR1Z@D', db: 'IR01' })]),
  });
  expect(await read({ topic: 'attribution' })).toMatchObject({
    total: 3,
    entries: [
      { url: 'https://www.stat-search.boj.or.jp/info/api_notice_en.pdf' },
      {
        url: 'https://www.boj.or.jp/en/copyright.htm',
        description: expect.stringContaining('not for commercial reproduction'),
      },
      {
        url: 'https://www.mof.go.jp/english/notice.htm',
        description: expect.stringContaining('Processed from Ministry of Finance'),
      },
    ],
  });
  expect(fetched).toEqual([]);
});

it('keeps the portable file generation visible after an invalid replacement', async () => {
  const storage = createFlatCatalog(directory);
  const signal = new AbortController().signal;
  await storage.replace('FM08', signal, false);
  const generation = await storage.generation('FM08');
  expect(generation).toMatchObject({ count: 4, frequencies: ['M', 'W5'] });
  if (!generation) throw new Error('Expected the portable catalog to publish');
  const filter = { tokens: ['ドル', 'exchange'], activeOnly: true };
  expect(await storage.select(generation, filter, 1, 1, signal)).toMatchObject({
    rows: [{ code: 'USD', nameJa: '為替レート' }],
    total: 3,
  });
  expect(await storage.select(generation, filter, 1, 9, signal)).toEqual({ rows: [], total: 3 });
  failExport = true;
  publishedRows = [metadataRow('WRONG')];
  await expect(storage.replace('FM08', signal, true)).rejects.toMatchObject({
    data: { reason: 'invalid_upstream_response' },
  });
  expect(await storage.generation('FM08')).toEqual(generation);
  await storage.verify();
  await storage.close();
});

it.each([
  ['ERR_DLOPEN_FAILED', 'Native binding could not load.'],
  [
    'MODULE_NOT_FOUND',
    "Cannot find module '/app/node_modules/better-sqlite3/build/Release/better_sqlite3.node'",
  ],
])('uses the portable catalog after a native driver %s and on reopen', async (code, message) => {
  nativeDriver.error = Object.assign(new Error(message), { code });
  expect(await search({ query: "fm08'usd", db: '', frequency: '', cursor: '' })).toMatchObject({
    status: 'ready',
    series: [{ code: 'USD', db: 'FM08' }],
    total: 1,
  });
  expect(await readdir(directory)).toEqual(['FM08.ndjson']);
  await closeCatalog();
  expect(await search({ query: "FM08'USD" })).toMatchObject({ total: 1 });
  expect(fetched).toEqual(['FM08']);
});

it('rejects a db filter that contradicts a qualified query before loading a catalog', async () => {
  expectToolError(
    await runToolContract(bojSearchSeries, { query: "fm08'usd", db: 'MD09' }),
    'database_mismatch',
    'set it to FM08',
  );
  expect(fetched).toEqual([]);
});

it('propagates storage failures outside the native-driver fallback cases', async () => {
  nativeDriver.error = Object.assign(new Error('Read-only cache directory'), { code: 'EROFS' });
  const result = await runToolContract(bojSearchSeries, { db: 'FM08' });
  expect(result).toMatchObject({ isError: true, structuredContent: { error: { code: -32603 } } });
  expect(await readdir(directory)).toEqual([]);
  expect(fetched).toEqual([]);
});

it.each(['SQLite', 'portable'])(
  'keeps Tankan exact and alternate availability consistent on %s',
  async (backend) => {
    if (backend === 'portable')
      nativeDriver.error = Object.assign(new Error('Driver unavailable.'), {
        code: 'ERR_DLOPEN_FAILED',
      });
    const row = (typeFrequency: string, frequency: string, discontinued = false) =>
      metadataRow(`TK99F1140601${typeFrequency}01000`, {
        FREQUENCY: frequency,
        NAME_OF_TIME_SERIES: discontinued ? '(Discontinued) Fixture' : 'Active fixture',
      });
    publishedRows = [
      row('GFH', 'SEMIANNUAL(SEP)', true),
      row('GFH', 'SEMIANNUAL(SEP)'),
      row('GCQ', 'QUARTERLY', true),
      row('DFY', 'ANNUAL(MAR)', true),
      row('DFY', 'ANNUAL(MAR)'),
      row('BFY', 'ANNUAL(MAR)', true),
    ];
    const input = {
      aggregation: 'F',
      detailItem: '000',
      frequency: 'FY',
      horizons: ['0'],
      includeDiscontinued: false,
      industries: ['1140'],
      item: '601',
      seriesType: 'G',
      sizes: ['1'],
    };
    const select = (includeDiscontinued: boolean) =>
      getCatalog().selectTankan({ ...input, includeDiscontinued }, new AbortController().signal);
    await expect(select(false)).resolves.toMatchObject({
      rows: [],
      unavailable: [
        {
          industry: '1140',
          size: '1',
          horizon: '0',
          availableFrequencies: ['FH'],
          discontinuedFrequencies: ['Q'],
          availableSeriesTypes: ['D'],
        },
      ],
    });
    await expect(select(true)).resolves.toMatchObject({
      rows: [],
      unavailable: [
        {
          industry: '1140',
          size: '1',
          horizon: '0',
          availableFrequencies: ['Q', 'FH'],
          discontinuedFrequencies: ['Q'],
          availableSeriesTypes: ['B', 'D'],
        },
      ],
    });
  },
);
