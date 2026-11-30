/** Catalog-backed MCP discovery over real temporary SQLite, with fixture metadata exports. */
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { SqliteHandle } from '@cyanheads/mcp-ts-core/mirror';
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { bojListReference } from '@/mcp-server/tools/definitions/boj-list-reference.tool.js';
import { bojSearchSeries } from '@/mcp-server/tools/definitions/boj-search-series.tool.js';
import { createFlatCatalog } from '@/services/boj-catalog-flat.js';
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

const search = async (input: Parameters<typeof runToolContract<typeof bojSearchSeries>>[1]) =>
  resultPayload(await runToolContract(bojSearchSeries, input), bojSearchSeries.output.parse);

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

it('shares qualified search cursors across separators and recognizes CO', async () => {
  publishedRows = [metadataRow('USD', { LAYER2: 1 }), metadataRow('USD', { LAYER2: 2 })];
  const first = await search({ query: "CO'USD", limit: 1 });
  expect(first).toMatchObject({
    total: 2,
    series: [{ db: 'CO', code: 'USD', layer: [1, 1, 0, 0, 0] }],
    has_more: true,
  });
  for (const query of ['co’usd', 'CO＇USD']) {
    expect(await search({ query, limit: 1, cursor: first.next_cursor ?? '' })).toMatchObject({
      total: 2,
      series: [{ db: 'CO', code: 'USD', layer: [1, 2, 0, 0, 0] }],
      next_cursor: null,
    });
  }
  const [version, , generation, offset] = JSON.parse(
    Buffer.from(first.next_cursor ?? '', 'base64url').toString(),
  );
  const query = "co'usd";
  const legacy = fingerprint(['search', query, undefined, undefined, true, 1]);
  const cursor = Buffer.from(JSON.stringify([version, legacy, generation, offset])).toString(
    'base64url',
  );
  expect(await search({ query, limit: 1, cursor })).toMatchObject({
    series: [{ db: 'CO', code: 'USD', layer: [1, 2, 0, 0, 0] }],
    next_cursor: null,
  });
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
    }
    expect(await reopened.select(generation, filter, 1, 2, signal)).toEqual({ total: 2, rows: [] });
    expect(
      await reopened.select(generation, { ...filter, codes: ['MISSING'] }, 1, 0, signal),
    ).toEqual({ total: 0, rows: [] });
  } finally {
    await reopened.close();
  }
});

it('serves the previous generation during a failed refresh and invalidates its cursor after replacement', async () => {
  const first = await search({ db: 'FM08', limit: 1 });
  vi.setSystemTime(new Date('2026-12-01T00:00:00Z'));
  failExport = true;
  expect(await search({ db: 'FM08', limit: 1 })).toMatchObject({
    status: 'ready',
    total: 3,
    stale: [{ db: 'FM08', ageMs: 86_400_000 }],
  });
  const signal = new AbortController().signal;
  await expect(
    getCatalog().resolveCodes(["FM08'USD"], signal, { refresh: true }),
  ).rejects.toThrow();
  expect((await search({ db: 'FM08', limit: 1 })).next_cursor).toBe(first.next_cursor);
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
      db: 'FM08',
      limit: 1,
      cursor: first.next_cursor ?? '',
    }),
    'invalid_cursor',
  );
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
    metadataRow('SERIES', { LAYER3: 2 }),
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
    layers: [{ name: 'Child 4', layer: [1, 2, 4, 0, 0] }],
    has_more: true,
  });
  const cursor = first.next_cursor ?? '';
  expect(await read({ ...input, layer: [1, 2], cursor })).toMatchObject({
    total: 2,
    layers: [{ name: 'Child 1', layer: [1, 2, 1, 0, 0] }],
    next_cursor: null,
  });
  expect(await read({ ...input, layer: [1, 2, 4] })).toMatchObject({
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
    [1, 2, 4, 2, 9],
  ]) {
    expect(await read({ ...input, layer })).toMatchObject({
      total: 0,
      layers: [],
      next_cursor: null,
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
  expect(await read({ topic: 'coverage_gaps' })).toMatchObject({
    entries: [
      { url: 'https://www.mof.go.jp/english/policy/jgbs/reference/interest_rate/index.htm' },
      { url: 'https://www.boj.or.jp/en/mopo/mpmsche_minu/index.htm' },
    ],
  });
  expect(await read({ topic: 'policy_rates' })).toMatchObject({
    total: 5,
    entries: expect.arrayContaining([expect.objectContaining({ code: 'MADR1Z@D', db: 'IR01' })]),
  });
  expect(await read({ topic: 'attribution' })).toMatchObject({
    total: 1,
    entries: [{ url: 'https://www.stat-search.boj.or.jp/info/api_notice_en.pdf' }],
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
