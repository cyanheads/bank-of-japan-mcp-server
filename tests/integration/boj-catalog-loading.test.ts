/** tests/integration/boj-catalog-loading.test.ts — scoped catalog deadlines and shared loads. */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openSqliteHandle } from '@cyanheads/mcp-ts-core/mirror';
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { bojGetTankan } from '@/mcp-server/tools/definitions/boj-get-tankan.tool.js';
import { bojSearchSeries } from '@/mcp-server/tools/definitions/boj-search-series.tool.js';
import { closeCatalog, getCatalog } from '@/services/boj-runtime.js';
import { metadataResponse, metadataRow, resultPayload } from '../helpers/boj-fixtures.js';

let directory: string;
const signal = new AbortController().signal;
const starts: string[] = [];
const search = async (db?: string) =>
  resultPayload(
    await runToolContract(bojSearchSeries, { query: 'exchange', ...(db && { db }) }),
    bojSearchSeries.output.parse,
  );
const answer = (db: string) => metadataResponse(db, [metadataRow('USD')]);
let respond: (db: string) => Response | Promise<Response>;
let now = 0;

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'boj-loading-'));
  vi.stubEnv('BOJ_CATALOG_DIR', directory);
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  vi.spyOn(performance, 'now').mockImplementation(() => now);
  starts.length = 0;
  vi.stubGlobal('fetch', async (url: URL, init: { signal: AbortSignal }) => {
    const db = url.searchParams.get('db') ?? '';
    starts.push(db);
    now += 2000;
    return Promise.race([
      respond(db),
      new Promise<never>((_, reject) => {
        init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true });
      }),
    ]);
  });
});

afterEach(async () => {
  await closeCatalog();
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  await rm(directory, { recursive: true, force: true });
});

it('shares a cold load across callers and keeps it alive after one cancels', async () => {
  const started = Promise.withResolvers<void>();
  const held = Promise.withResolvers<Response>();
  respond = () => {
    started.resolve();
    return held.promise;
  };
  const caller = new AbortController();
  const first = getCatalog().resolveCodes(["FM08'USD"], caller.signal);
  await started.promise;
  const second = search('FM08');
  caller.abort();
  await expect(first).rejects.toMatchObject({ name: 'AbortError' });
  held.resolve(answer('FM08'));
  expect(await second).toMatchObject({ status: 'ready', total: 1 });
  expect(starts).toEqual(['FM08']);
});

it('promotes a queued database ahead of the global backlog with only one extra slot', async () => {
  const held = Promise.withResolvers<Response>();
  const started = Promise.withResolvers<void>();
  respond = (db) => {
    if (starts.length === 1) {
      started.resolve();
      return held.promise;
    }
    return answer(db);
  };
  expect(await search()).toMatchObject({ status: 'catalog_loading' });
  await started.promise;
  const first = search('FM08');
  const second = search('FM08');
  await vi.advanceTimersByTimeAsync(0);
  expect(starts).toEqual([expect.any(String), 'FM08']);
  expect(await first).toMatchObject({ status: 'ready', total: 1 });
  expect(await second).toMatchObject({ status: 'ready', total: 1 });
  expect(await search('CO')).toMatchObject({ status: 'ready', total: 1 });
  expect(starts).toEqual([expect.any(String), 'FM08', 'CO']);
});

it('bounds concurrent selectors, including queued work, and closes both loads', async () => {
  const started = Promise.withResolvers<void>();
  respond = () => {
    if (starts.length === 2) started.resolve();
    return new Promise<Response>(() => {});
  };
  const catalog = getCatalog();
  const input = { db: 'FF', layer: [1], frequency: 'M' };
  const requests = [
    catalog.layers('FF', { limit: 1, offset: 0 }, signal),
    catalog.matchBranch(input, signal),
    catalog.resolveCodes(["FM08'USD", "IR01'USD"], signal),
  ];
  const tankan = runToolContract(bojGetTankan, {});
  await started.promise;
  await vi.advanceTimersByTimeAsync(20_000);
  const pending = { status: 'catalog_loading', ready: [], failed: [] };
  expect(await Promise.all(requests)).toEqual([
    { ...pending, missing: ['FF'] },
    { ...pending, missing: ['FF'] },
    { ...pending, missing: ['FM08', 'IR01'] },
  ]);
  expect(resultPayload(await tankan, bojGetTankan.output.parse)).toMatchObject({
    ...pending,
    missing: ['CO'],
  });
  await closeCatalog();
  expect(starts).toHaveLength(2);
});

it('requires new evidence for reconciliation but serves ordinary reads while it waits', async () => {
  respond = answer;
  expect(await search('FM08')).toMatchObject({ status: 'ready' });
  const started = Promise.withResolvers<void>();
  respond = () => {
    started.resolve();
    return new Promise<Response>(() => {});
  };
  const forced = getCatalog().resolveCodes(["FM08'USD"], signal, { refresh: true });
  await started.promise;
  expect(await search('FM08')).toMatchObject({ status: 'ready' });
  await vi.advanceTimersByTimeAsync(20_000);
  expect(await forced).toEqual({
    status: 'catalog_loading',
    ready: [],
    missing: ['FM08'],
    failed: [],
  });
});

it('isolates a failed source from ready and still loading databases', async () => {
  respond = answer;
  expect(await search('FM08')).toMatchObject({ status: 'ready' });
  const started = Promise.withResolvers<void>();
  respond = (db) => {
    if (db === 'FF') return answer('WRONG');
    started.resolve();
    return new Promise<Response>(() => {});
  };
  const held = search('CO');
  await started.promise;
  expect(await search('FF')).toMatchObject({ status: 'catalog_unavailable', failed: ['FF'] });
  const mixed = getCatalog().resolveCodes(["FM08'USD", "FF'USD", "CO'USD"], signal);
  await vi.advanceTimersByTimeAsync(20_000);
  expect(await mixed).toEqual({
    status: 'catalog_unavailable',
    ready: ['FM08'],
    missing: ['CO', 'FF'],
    failed: ['FF'],
  });
  expect(await held).toMatchObject({ status: 'catalog_loading', failed: [] });
});

it('checkpoints the sweep when a scoped request already owns its last database', async () => {
  const penultimate = Promise.withResolvers<Response>();
  const last = Promise.withResolvers<Response>();
  const sweeping = Promise.withResolvers<void>();
  const overlapping = Promise.withResolvers<void>();
  respond = (db) => {
    if (db === 'PS01') {
      sweeping.resolve();
      return penultimate.promise;
    }
    if (db === 'PS02') {
      overlapping.resolve();
      return last.promise;
    }
    return answer(db);
  };
  const sweep = getCatalog().refresh(signal);
  await sweeping.promise;
  const scoped = search('PS02');
  await overlapping.promise;
  const joined = search('PS01');
  penultimate.resolve(answer('PS01'));
  await joined;
  await vi.advanceTimersByTimeAsync(0);
  last.resolve(answer('PS02'));
  await Promise.all([scoped, sweep]);
  expect(starts.filter((db) => db === 'PS02')).toHaveLength(1);
  const handle = await openSqliteHandle(join(directory, 'catalog.sqlite'));
  try {
    expect(handle.prepare('SELECT checkpoint, cursor FROM mirror_sync_state').get()).toEqual({
      checkpoint: expect.any(String),
      cursor: null,
    });
  } finally {
    handle.close();
  }
});

it('reports pending databases at 20 seconds and publishes for the retry', async () => {
  const held = Promise.withResolvers<Response>();
  const started = Promise.withResolvers<void>();
  respond = () => {
    started.resolve();
    return held.promise;
  };
  const pending = search('FM08');
  await started.promise;
  const settled = vi.fn();
  const observed = pending.then(settled);
  await vi.advanceTimersByTimeAsync(19999);
  expect(settled).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  held.resolve(answer('FM08'));
  await observed;
  expect(settled).toHaveBeenCalledWith(
    expect.objectContaining({
      status: 'catalog_loading',
      ready: [],
      missing: ['FM08'],
      failed: [],
    }),
  );
  expect(await search('FM08')).toMatchObject({ status: 'ready', total: 1 });
  expect(starts).toEqual(['FM08']);
});
