/** SQLite catalog migration, batch, and lease regression tests. */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openSqliteHandle, type SqliteHandle } from '@cyanheads/mcp-ts-core/mirror';
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, expect, it, type MockInstance, vi } from 'vitest';
import { bojSearchSeries } from '@/mcp-server/tools/definitions/boj-search-series.tool.js';
import { searchTerms } from '@/services/boj-catalog-search.js';
import { createSqliteCatalog } from '@/services/boj-catalog-sqlite.js';
import { closeCatalog } from '@/services/boj-runtime.js';
import {
  expectToolError,
  metadataResponse,
  metadataRow,
  resultPayload,
} from '../helpers/boj-fixtures.js';

const observer = vi.hoisted(() => ({
  inspect: undefined as ((handle: SqliteHandle) => void) | undefined,
}));

vi.mock('@cyanheads/mcp-ts-core/mirror', async (importOriginal) => {
  const mirror = await importOriginal<typeof import('@cyanheads/mcp-ts-core/mirror')>();
  return {
    ...mirror,
    sqliteMirrorStore(...args: Parameters<typeof mirror.sqliteMirrorStore>) {
      const store = mirror.sqliteMirrorStore(...args);
      const inspect = observer.inspect;
      if (inspect) {
        const raw = store.raw.bind(store);
        vi.spyOn(store, 'raw').mockImplementation(async () => {
          const sql = await raw();
          inspect(sql);
          return sql;
        });
      }
      return store;
    },
  };
});

const signal = new AbortController().signal;
const sample = [
  metadataRow('AA-FXERD', { NAME_OF_TIME_SERIES: 'Monthly rates' }),
  metadataRow('FXERD', { NAME_OF_TIME_SERIES: 'Other rates' }),
  metadataRow('DUP', { NAME_OF_TIME_SERIES: 'FXERD rates e.u.', NOTES_J: '日本語' }),
  metadataRow('DUP', { NAME_OF_TIME_SERIES: '(Discontinued) FXERD rates' }),
];
const partial = Array.from({ length: 650 }, (_, index) => metadataRow(`PART-${index}`));
let directory: string;
let handle: SqliteHandle;
let catalog: Awaited<ReturnType<typeof createSqliteCatalog>>;
let response: (db: string) => Response | Promise<Response>;
let monotonic = 0;
const search = async (input: Parameters<typeof runToolContract<typeof bojSearchSeries>>[1]) =>
  resultPayload(await runToolContract(bojSearchSeries, input), bojSearchSeries.output.parse);

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'boj-sqlite-test-'));
  vi.stubEnv('BOJ_CATALOG_DIR', directory);
  vi.spyOn(performance, 'now').mockImplementation(() => monotonic);
  response = (db) => metadataResponse(db, sample);
  vi.stubGlobal(
    'fetch',
    vi.fn((url: URL) => {
      monotonic += 2_000;
      return response(url.searchParams.get('db') ?? '');
    }),
  );
  catalog = await createSqliteCatalog(directory);
  handle = await openSqliteHandle(join(directory, 'catalog.sqlite'));
});

afterEach(async () => {
  await closeCatalog();
  handle.close();
  await catalog.close();
  observer.inspect = undefined;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  await rm(directory, { recursive: true, force: true });
});

const generations = (db: string) =>
  handle
    .prepare<{ generation: string; rows: number }>(
      'SELECT generation, COUNT(*) AS rows FROM catalog WHERE db = ? AND ordinal > 0 GROUP BY generation ORDER BY generation',
    )
    .all(db);

it('keeps exact precedence, mixed tokens, and terminal pages on both result surfaces', async () => {
  await catalog.replace('FM08', signal, true);
  const query = { db: 'FM08', query: 'fxerd', limit: 1 };
  const first = await search(query);
  expect(first).toMatchObject({ total: 3, series: [{ code: 'FXERD' }], has_more: true });
  const second = await search({ ...query, cursor: first.next_cursor ?? '' });
  expect(second).toMatchObject({ total: 3, series: [{ code: 'DUP' }], has_more: true });
  expect(await search({ ...query, cursor: second.next_cursor ?? '' })).toMatchObject({
    total: 3,
    series: [{ code: 'AA-FXERD' }],
    next_cursor: null,
  });
  for (const token of ['e.u.', '日本語']) {
    expect(await search({ ...query, query: `FXERD ${token}` })).toMatchObject({
      total: 1,
      series: [{ code: 'DUP' }],
    });
  }
  expect(await search({ ...query, query: 'aa xerd' })).toMatchObject({
    total: 1,
    series: [{ code: 'AA-FXERD' }],
  });
  expect(await search({ ...query, query: 'no-match' })).toMatchObject({
    total: 0,
    series: [],
    next_cursor: null,
  });
  expectToolError(
    await runToolContract(bojSearchSeries, { ...query, cursor: 'invalid!' }),
    'invalid_cursor',
  );
});

it('backfills folded metadata and alternative trigrams without refreshing a v2 catalog', async () => {
  response = (db) =>
    metadataResponse(db, [
      metadataRow('SP', { NAME_OF_TIME_SERIES: 'Services–Producer Price Index' }),
      metadataRow('XSPPI'),
      metadataRow('LITERAL', { NAME_OF_TIME_SERIES: 'SPPI' }),
    ]);
  await catalog.replace('FM08', signal, true);
  const generation = await catalog.generation('FM08');
  await catalog.close();
  handle.exec(`
    DROP TRIGGER catalog_folded_fts_insert;
    DROP TRIGGER catalog_folded_fts_update;
    DROP TRIGGER catalog_folded_fts_delete;
    DROP TABLE catalog_folded_fts;
    ALTER TABLE catalog DROP COLUMN folded;`);
  handle.exec('UPDATE schema_version SET version=2;');
  const inspect = vi.fn((sql: SqliteHandle) => vi.spyOn(sql, 'prepare'));
  observer.inspect = inspect;
  catalog = await createSqliteCatalog(directory);
  expect(await catalog.generation('FM08')).toEqual(generation);
  expect(await search({ db: 'FM08', query: 'SPPI' })).toMatchObject({
    total: 3,
    series: [{ code: 'SP' }, { code: 'LITERAL' }, { code: 'XSPPI' }],
  });
  expect(
    handle
      .prepare('SELECT rowid FROM catalog_folded_fts WHERE catalog_folded_fts MATCH ?')
      .all('"services producer"'),
  ).toHaveLength(1);
  expect(fetch).toHaveBeenCalledTimes(1);
  if (!generation) throw new Error('Expected migrated generation.');
  const terms = searchTerms('sppi').terms;
  const large = { ...generation, count: 10000 };
  expect(await catalog.rank(large, { terms }, signal)).toMatchObject({
    whole: [1, 3],
    substring: [2],
  });
  expect(await catalog.select(large, { terms, uniqueCodes: true }, 0, 0, signal)).toEqual({
    rows: [],
    total: 3,
  });
  const reader = inspect.mock.calls[0]?.[0];
  if (!reader) throw new Error('Expected a reopened connection.');
  const queries = vi
    .mocked(reader.prepare)
    .mock.calls.map(([sql]) => sql)
    .filter((sql) => sql.includes('catalog_folded_fts MATCH'));
  expect(queries).toHaveLength(2);
  for (const sql of queries) {
    const scope = ['FM08', generation.id];
    const details = reader
      .prepare<{ detail: string }>(`EXPLAIN QUERY PLAN ${sql}`)
      .all(
        ...scope,
        '"sppi" OR "services producer price index"',
        ...scope,
        ...scope,
        '"SPPI"',
        ...scope,
        ...scope,
        'SPPI',
        'sppi',
        'services producer price index',
      )
      .map(({ detail }) => detail);
    expect(details).toContainEqual(expect.stringContaining('SEARCH r USING INTEGER PRIMARY KEY'));
    for (const index of ['catalog_folded_fts', 'catalog_code_fts'])
      expect(details).toContainEqual(expect.stringContaining(`${index} VIRTUAL TABLE INDEX`));
  }
  await catalog.verify();
});

it('backfills the code trigram index on an existing catalog, preserving its generation', async () => {
  await catalog.replace('FM08', signal, true);
  const generation = await catalog.generation('FM08');
  if (!generation) throw new Error('Expected a published catalog.');
  await catalog.close();
  // Re-create a version 1 fixture by removing later schema objects.
  handle.exec(`
    DROP TRIGGER IF EXISTS catalog_folded_fts_insert;
    DROP TRIGGER IF EXISTS catalog_folded_fts_update;
    DROP TRIGGER IF EXISTS catalog_folded_fts_delete;
    DROP TABLE IF EXISTS catalog_folded_fts;
    ALTER TABLE catalog DROP COLUMN folded;
    DROP TRIGGER IF EXISTS catalog_code_fts_insert;
    DROP TRIGGER IF EXISTS catalog_code_fts_update;
    DROP TRIGGER IF EXISTS catalog_code_fts_delete;
    DROP TABLE IF EXISTS catalog_code_fts;
    DROP INDEX IF EXISTS catalog_db_generation_idx;
    UPDATE schema_version SET version = 1;
    WITH RECURSIVE filler(ordinal) AS (
      VALUES (5) UNION ALL SELECT ordinal + 1 FROM filler WHERE ordinal < 10000
    )
    INSERT INTO catalog (id, db, generation, ordinal, code, frequency, search, payload)
    SELECT 'FILLER-' || ordinal, 'FM08', (SELECT generation FROM catalog WHERE id = 'FM08'),
      ordinal, 'FILLER', 'M', 'unrelated', json_set((SELECT payload FROM catalog WHERE ordinal=1),'$.name','unrelated','$.code','FILLER','$.ordinal',ordinal) FROM filler;
    UPDATE catalog SET payload = json_set(payload, '$.count', 10000) WHERE id = 'FM08';
  `);
  const inspect = vi.fn((sql: SqliteHandle) => vi.spyOn(sql, 'prepare'));
  observer.inspect = inspect;
  catalog = await createSqliteCatalog(directory);
  expect(await catalog.generation('FM08')).toEqual({ ...generation, count: 10_000 });
  await expect(catalog.verify()).resolves.toBeUndefined();
  expect(
    handle
      .prepare<{ code: string }>(
        'SELECT code FROM catalog_code_fts WHERE catalog_code_fts MATCH ? ORDER BY rowid',
      )
      .all('"xerd"'),
  ).toEqual([{ code: 'AA-FXERD' }, { code: 'FXERD' }]);
  const migrated = await catalog.generation('FM08');
  if (!migrated) throw new Error('Expected the migrated generation.');
  expect(await catalog.select(migrated, { tokens: ['xerd'] }, 1, 4, signal)).toEqual({
    total: 4,
    rows: [],
  });
  expect(await catalog.select(migrated, { tokens: ['xerd'] }, 1, 1, signal)).toMatchObject({
    total: 4,
    rows: [{ code: 'FXERD' }],
  });
  const reader = inspect.mock.calls[0]?.[0];
  if (!reader) throw new Error('Expected to observe the reopened catalog connection.');
  const selects = vi
    .mocked(reader.prepare)
    .mock.calls.map(([sql]) => sql)
    .filter((sql) => /SELECT (?:COUNT\(\*\)|r\.payload) .*?FROM catalog AS r/s.test(sql));
  expect(selects).toHaveLength(3);
  for (const sql of selects) {
    const scope = ['FM08', generation.id];
    const params = [
      ...scope,
      '"xerd"',
      ...scope,
      ...scope,
      '"xerd"',
      ...scope,
      ...scope,
      'XERD',
      'xerd',
    ];
    const page = sql.startsWith('SELECT r.payload') ? [1, 1] : [];
    const plan = reader
      .prepare<{ detail: string }>(`EXPLAIN QUERY PLAN ${sql}`)
      .all(...params, ...page)
      .map(({ detail }) => detail);
    expect(plan).toContainEqual(expect.stringContaining('SEARCH r USING INTEGER PRIMARY KEY'));
    expect(plan).toContainEqual(
      expect.stringMatching(/catalog_code_fts VIRTUAL TABLE INDEX .*M\d.*[<>]/),
    );
    expect(plan).toContainEqual(
      expect.stringMatching(/SEARCH catalog USING (COVERING )?INDEX catalog_db_generation_idx/),
    );
  }
  expect(await search({ db: 'FM08', query: 'fxerd', limit: 3 })).toMatchObject({
    total: 3,
    series: [{ code: 'FXERD' }, { code: 'DUP' }, { code: 'AA-FXERD' }],
  });
  // An older connection continues writing the same catalog table after migration.
  handle.prepare("UPDATE catalog SET code = 'WRITTEN-OLD' WHERE db = 'FM08' AND ordinal = 1").run();
  expect(
    handle
      .prepare<{ code: string }>('SELECT code FROM catalog_code_fts WHERE catalog_code_fts MATCH ?')
      .all('"written"'),
  ).toEqual([{ code: 'WRITTEN-OLD' }]);
  handle.prepare("DELETE FROM catalog WHERE db = 'FM08' AND ordinal = 1").run();
  expect(
    handle
      .prepare('SELECT rowid FROM catalog_code_fts WHERE catalog_code_fts MATCH ?')
      .all('"written"'),
  ).toEqual([]);
});

it('commits only full 100-row batches from a failed ingest', async () => {
  response = () => metadataResponse('WRONG-DB', partial);
  await expect(catalog.replace('CO', signal, true)).rejects.toMatchObject({
    data: { reason: 'invalid_upstream_response' },
  });
  expect(generations('CO')).toEqual([{ generation: expect.any(String), rows: 600 }]);
  expect(await catalog.generation('CO')).toBeUndefined();
});

it('verifies after another catalog replaces indexed rows and still detects index drift', async () => {
  const previous = Array.from({ length: 10_000 }, (_, index) => metadataRow(`PREVIOUS-${index}`));
  response = (db) => metadataResponse(db, previous);
  await catalog.replace('CO', signal, true);
  const published = await catalog.generation('CO');
  if (!published) throw new Error('Expected a published catalog.');
  expect(await catalog.select(published, { tokens: ['previous'] }, 1, 0, signal)).toMatchObject({
    total: previous.length,
  });
  await expect(catalog.verify()).resolves.toBeUndefined();

  const writer = await createSqliteCatalog(directory);
  try {
    response = (db) => metadataResponse(db, partial);
    await writer.replace('CO', signal, true);
    expect((await catalog.generation('CO'))?.id).not.toBe(published.id);
  } finally {
    await writer.close();
  }

  const closes: MockInstance[] = [];
  observer.inspect = (sql) => closes.push(vi.spyOn(sql, 'close'));
  await expect(catalog.verify()).resolves.toBeUndefined();
  handle.exec(`
    INSERT INTO catalog_code_fts (catalog_code_fts, rowid, code)
    SELECT 'delete', rowid, code FROM catalog WHERE db = 'CO' AND ordinal = 1;
  `);
  await expect(catalog.verify()).rejects.toMatchObject({ code: 'SQLITE_CORRUPT_VTAB' });
  expect(closes).toHaveLength(2);
  for (const close of closes) expect(close).toHaveBeenCalledExactlyOnceWith();
});

it.each([false, true])(
  'cleans orphans before a retry (published generation: %s)',
  async (published) => {
    await catalog.replace('FM08', signal, true, '2026-11-30T00:00:00Z');
    if (published) await catalog.replace('CO', signal, true);
    const previous = await catalog.generation('CO');
    response = () => metadataResponse('WRONG-DB', partial);
    await expect(catalog.replace('CO', signal, true)).rejects.toThrow();
    const first = generations('CO');
    expect(first).toHaveLength(published ? 2 : 1);
    const beforeFetch = vi.fn();
    response = () => {
      beforeFetch(
        handle.prepare<{ owner: string }>('SELECT owner FROM mirror_sync_lease').get()?.owner,
        generations('CO'),
      );
      return metadataResponse('WRONG-DB', partial);
    };
    await expect(catalog.replace('CO', signal, true)).rejects.toThrow();
    expect(beforeFetch).toHaveBeenCalledExactlyOnceWith(
      expect.any(String),
      previous ? [{ generation: previous.id, rows: 4 }] : [],
    );
    expect(generations('CO')).toHaveLength(published ? 2 : 1);
    expect(await catalog.generation('CO')).toEqual(previous);
    expect(generations('FM08')).toEqual([{ generation: expect.any(String), rows: 4 }]);
    expect(handle.prepare('SELECT checkpoint, cursor FROM mirror_sync_state').get()).toEqual({
      cursor: null,
      checkpoint: '2026-11-30T00:00:00Z',
    });
  },
);

it('holds the lease through pre-cleanup and keeps published cursors valid on cancellation', async () => {
  await catalog.replace('FM08', signal, true, '2026-11-30T00:00:00Z');
  const input = { db: 'FM08', query: 'fxerd', limit: 1 };
  const first = await search(input);
  const page = { ...input, cursor: first.next_cursor ?? '' };
  response = () => metadataResponse('WRONG-DB', partial);
  await expect(catalog.replace('FM08', signal, true)).rejects.toThrow();
  // Model a previous run that stopped after recording a volatile progress cursor.
  handle.prepare("UPDATE mirror_sync_state SET cursor = 'FM08'").run();
  const published = await catalog.generation('FM08');
  const entered = Promise.withResolvers<void>();
  const continueFetch = Promise.withResolvers<Response>();
  response = () => {
    entered.resolve();
    return continueFetch.promise;
  };
  const abort = new AbortController();
  const competitor = await createSqliteCatalog(directory);
  const pending = catalog.replace('FM08', abort.signal, true);
  try {
    await entered.promise;
    expect(generations('FM08')).toEqual([{ generation: published?.id, rows: 4 }]);
    expect(handle.prepare('SELECT checkpoint, cursor FROM mirror_sync_state').get()).toEqual({
      cursor: 'FM08',
      checkpoint: '2026-11-30T00:00:00Z',
    });
    await expect(competitor.replace('FM08', signal, true)).rejects.toMatchObject({
      data: { reason: 'sync_locked' },
    });
    expect(await search(page)).toMatchObject({ series: [{ code: 'DUP', ordinal: 3 }] });
    abort.abort();
    continueFetch.resolve(metadataResponse('FM08', sample));
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    expect(await catalog.generation('FM08')).toEqual(published);
    expect(await search(page)).toMatchObject({ series: [{ code: 'DUP', ordinal: 3 }] });
    response = (db) => metadataResponse(db, sample);
    await catalog.replace('FM08', signal, true);
    expectToolError(
      await runToolContract(bojSearchSeries, page),
      'cursor_expired',
      'without a cursor',
    );
  } finally {
    abort.abort();
    continueFetch.resolve(metadataResponse('FM08', sample));
    await Promise.allSettled([pending]);
    await competitor.close();
  }
});
