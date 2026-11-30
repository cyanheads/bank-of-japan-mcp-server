/** Lifecycle-owned BOJ catalog refresh, discovery, and observation selectors. */
import { homedir } from 'node:os';
import { join } from 'node:path';
import { McpError, serviceUnavailable, validationError } from '@cyanheads/mcp-ts-core/errors';
import { createFlatCatalog } from './boj-catalog-flat.js';
import {
  type CatalogFilter,
  type CatalogGeneration,
  type CatalogStorage,
  type LayerPosition,
  normalizeSearch,
  refreshDay,
  type SeriesMetadata,
} from './boj-catalog-model.js';
import { createSqliteCatalog, nativeCatalogUnavailable } from './boj-catalog-sqlite.js';
import { BOJ_DATABASES } from './boj-databases.js';
import { fingerprint } from './boj-pagination.js';

export type { SeriesMetadata } from './boj-catalog-model.js';
export type BojCatalog = ReturnType<typeof createBojCatalog>;

export interface CatalogStaleness {
  ageMs: number;
  db: string;
  refreshedAt: string;
}

export interface CatalogPending {
  failed: string[];
  missing: string[];
  ready: string[];
  status: 'catalog_loading' | 'catalog_unavailable';
}

interface Page {
  limit: number;
  offset: number;
}

interface Search extends Page {
  activeOnly: boolean;
  db?: string | undefined;
  frequency?: string | undefined;
  query?: string | undefined;
}

interface TankanSelection {
  aggregation: string;
  detailItem: string;
  frequency: string;
  horizons: readonly string[];
  includeDiscontinued: boolean;
  industries: readonly string[];
  item: string;
  seriesType: string;
  sizes: readonly string[];
}

interface CatalogJob {
  checkpoint?: string | undefined;
  db: string;
  done: Promise<void>;
  force: boolean;
  settle: () => void;
}

const ALL_CODES = BOJ_DATABASES.map(({ code }) => code).sort();
const GLOBAL_SEARCH_CODES = ALL_CODES.filter((code) => code !== 'CO');
const TANKAN_WIRE_FREQUENCIES = ['CQ', 'FH', 'FY'] as const;
const CODE_FORMAT = /^(?:([A-Z0-9]+)')?([^\s',]+)$/u;

function databaseCode(value: string): string {
  const code = value.trim().toUpperCase();
  if (!ALL_CODES.includes(code)) {
    throw validationError('Unknown BOJ database. Use boj_list_reference with topic databases.', {
      db: code,
    });
  }
  return code;
}

function seriesIdentity(value: string) {
  const code = value.trim().toUpperCase();
  const match = CODE_FORMAT.exec(code);
  if (!match?.[2])
    throw validationError("Use a bare series code or a qualified DB'CODE identifier.", { code });
  return { original: code, db: match[1] ? databaseCode(match[1]) : undefined, code: match[2] };
}

function freshness(snapshot: CatalogGeneration): CatalogStaleness | null {
  const ageMs = Math.max(0, Date.now() - Date.parse(snapshot.refreshedAt));
  return refreshDay(Date.parse(snapshot.refreshedAt)) !== refreshDay()
    ? { db: snapshot.db, refreshedAt: snapshot.refreshedAt, ageMs }
    : null;
}

function readyState(snapshots: readonly CatalogGeneration[]) {
  return {
    status: 'ready' as const,
    generation: fingerprint(snapshots.map(({ db, id }) => [db, id])),
    stale: snapshots.flatMap((snapshot) => freshness(snapshot) ?? []),
  };
}

async function waitFor(jobs: readonly Promise<void>[], signal: AbortSignal) {
  signal.throwIfAborted();
  let cancel: (() => void) | undefined;
  const aborted = new Promise<never>((_, reject) => {
    cancel = () => reject(signal.reason);
    signal.addEventListener('abort', cancel, { once: true });
  });
  try {
    await Promise.race([Promise.all(jobs), aborted]);
  } finally {
    if (cancel) signal.removeEventListener('abort', cancel);
  }
}

/** Create an unopened catalog. Cold loads and refreshes end when close() aborts their lifecycle. */
export function createBojCatalog() {
  const directory =
    process.env.BOJ_CATALOG_DIR?.trim() ||
    join(
      process.env.XDG_CACHE_HOME?.trim() || join(homedir(), '.cache'),
      'bank-of-japan-mcp-server',
    );
  let backend: Promise<CatalogStorage> | undefined;
  const storage = () => {
    backend ??= createSqliteCatalog(directory).catch((error: unknown) => {
      if (nativeCatalogUnavailable(error)) return createFlatCatalog(directory);
      backend = undefined;
      throw error;
    });
    return backend;
  };
  const lifecycle = new AbortController();
  const queue: CatalogJob[] = [];
  const active = new Map<string, CatalogJob>();
  const failures = new Set<string>();
  let running: Promise<void> | undefined;

  async function drain() {
    for (const job of queue.splice(0, 1)) {
      try {
        lifecycle.signal.throwIfAborted();
        const store = await storage();
        await store.replace(job.db, lifecycle.signal, job.force, job.checkpoint);
        failures.delete(job.db);
      } catch (error) {
        if (
          !lifecycle.signal.aborted &&
          !(error instanceof McpError && error.data?.reason === 'sync_locked')
        ) {
          failures.add(job.db);
        }
      } finally {
        active.delete(job.db);
        job.settle();
      }
    }
  }

  function dispatch() {
    if (running || !queue.length) return;
    running = drain().finally(() => {
      running = undefined;
      dispatch();
    });
  }

  function enqueue(
    db: string,
    {
      force = false,
      priority = false,
      checkpoint,
    }: {
      force?: boolean;
      priority?: boolean;
      checkpoint?: string | undefined;
    } = {},
  ) {
    const existing = active.get(db);
    if (existing) {
      const index = queue.indexOf(existing);
      if (index !== -1) {
        existing.force ||= force;
        existing.checkpoint ??= checkpoint;
        if (priority) {
          queue.splice(index, 1);
          queue.unshift(existing);
        }
      }
      return existing.done;
    }
    const { promise, resolve } = Promise.withResolvers<void>();
    const job = { db, force, checkpoint, done: promise, settle: resolve };
    active.set(db, job);
    if (priority) queue.unshift(job);
    else queue.push(job);
    dispatch();
    return promise;
  }

  async function prepare(
    codes: readonly string[],
    signal: AbortSignal,
    { global = false, force = false } = {},
  ) {
    signal.throwIfAborted();
    const store = await storage();
    let generations = await Promise.all(codes.map((db) => store.generation(db)));
    const absent = codes.filter((_, i) => !generations[i]);
    const priorFailures = absent.filter((db) => failures.has(db));
    const jobs = codes.flatMap((db, i) => {
      const snapshot = generations[i];
      if (force || !snapshot || freshness(snapshot)) {
        return enqueue(db, { force, priority: !global });
      }
      return [];
    });
    if (!global && (absent.length || force)) {
      await waitFor(jobs, signal);
      const previous = generations;
      generations = await Promise.all(codes.map((db) => store.generation(db)));
      // Forced reconciliation needs fresh source evidence even if a stale snapshot exists.
      const unavailable = force
        ? codes.filter((db, i) => failures.has(db) || generations[i]?.id === previous[i]?.id)
        : [];
      if (unavailable.length) {
        throw serviceUnavailable(
          'Unable to refresh the BOJ catalog to reconcile the requested series.',
          { databases: unavailable },
        );
      }
    }
    const snapshots = generations.filter((snapshot) => snapshot !== undefined);
    const missing = codes.filter((_, i) => !generations[i]);
    if (!missing.length) return { store, snapshots };
    const failed = missing.filter((db) => failures.has(db) || priorFailures.includes(db));
    const pending: CatalogPending = {
      status: failed.length ? 'catalog_unavailable' : 'catalog_loading',
      ready: snapshots.map(({ db }) => db),
      missing,
      failed,
    };
    return pending;
  }

  return {
    async search(input: Search, signal: AbortSignal) {
      const query = input.query?.trim();
      const qualified = query?.includes("'") ? CODE_FORMAT.exec(query.toUpperCase()) : null;
      const qualifiedDb =
        qualified?.[1] && ALL_CODES.includes(qualified[1]) ? qualified[1] : undefined;
      const database = input.db ? databaseCode(input.db) : qualifiedDb;
      if (qualifiedDb && database !== qualifiedDb) {
        throw validationError('The qualified series code belongs to a different database.', {
          db: database,
          qualifiedDb,
        });
      }
      const exact = qualifiedDb ? qualified?.[2] : query?.toUpperCase();
      const tokens = query ? normalizeSearch(query).split(/\s+/u).filter(Boolean) : [];
      const prepared = await prepare(database ? [database] : GLOBAL_SEARCH_CODES, signal, {
        global: !database,
      });
      if ('status' in prepared) return prepared;
      const { store, snapshots } = prepared;
      const filter = { activeOnly: input.activeOnly, frequency: input.frequency, exact, tokens };
      const rows: SeriesMetadata[] = [];
      let remainingOffset = input.offset;
      let total = 0;
      const passOrder: CatalogFilter['exactMode'][] =
        exact && CODE_FORMAT.test(query?.toUpperCase() ?? '')
          ? qualifiedDb
            ? ['only']
            : ['only', 'exclude']
          : [undefined];
      for (const exactMode of passOrder) {
        for (const snapshot of snapshots) {
          const page = await store.select(
            snapshot,
            { ...filter, ...(exactMode ? { exactMode } : {}) },
            input.limit - rows.length,
            remainingOffset,
            signal,
          );
          rows.push(...page.rows);
          total += page.total;
          remainingOffset = Math.max(0, remainingOffset - page.total);
        }
      }
      let excludedCoMatches: number | null = null;
      let excludedCoStatus: 'complete' | 'pending' | 'unavailable' | 'not_applicable' =
        'not_applicable';
      const participating = [...snapshots];
      if (!database) {
        const co = await store.generation('CO');
        if (co) {
          participating.push(co);
          if (freshness(co)) enqueue('CO');
          excludedCoMatches = 0;
          for (const exactMode of passOrder) {
            excludedCoMatches += (
              await store.select(
                co,
                { ...filter, ...(exactMode ? { exactMode } : {}) },
                0,
                0,
                signal,
              )
            ).total;
          }
          excludedCoStatus = 'complete';
        } else {
          excludedCoStatus = failures.has('CO') ? 'unavailable' : 'pending';
          enqueue('CO');
        }
      }
      return { ...readyState(participating), rows, total, excludedCoMatches, excludedCoStatus };
    },

    async resolveCodes(
      codes: readonly string[],
      signal: AbortSignal,
      options: { refresh?: boolean } = {},
    ) {
      const identities = codes.map(seriesIdentity);
      const scoped = identities.flatMap(({ db }) => (db ? [db] : []));
      const global = identities.some(({ db }) => !db);
      const databases = global ? ALL_CODES : [...new Set(scoped)].sort();
      const prepared = await prepare(databases, signal, {
        global: global && !options.refresh,
        force: Boolean(options.refresh),
      });
      if ('status' in prepared) return prepared;
      const { snapshots, store } = prepared;
      const byCode = new Map<string, SeriesMetadata[]>();
      for (const snapshot of snapshots) {
        const wanted = [
          ...new Set(
            identities.filter(({ db }) => !db || db === snapshot.db).map(({ code }) => code),
          ),
        ];
        const matches = await store.select(
          snapshot,
          { codes: wanted, uniqueCodes: true },
          wanted.length,
          0,
          signal,
        );
        for (const row of matches.rows) {
          const existing = byCode.get(row.code);
          if (existing) existing.push(row);
          else byCode.set(row.code, [row]);
        }
      }
      const resolved = new Map<string, SeriesMetadata>();
      const missing = new Set<string>();
      const ambiguous = new Map<string, string[]>();
      for (const identity of identities) {
        const matches = (byCode.get(identity.code) ?? []).filter(
          (row) => !identity.db || row.db === identity.db,
        );
        const [match] = matches;
        if (!match) missing.add(identity.original);
        else if (matches.length > 1)
          ambiguous.set(
            identity.original,
            matches.map((row) => `${row.db}'${row.code}`),
          );
        else resolved.set(`${match.db}'${match.code}`, match);
      }
      return {
        ...readyState(snapshots),
        rows: [...resolved.values()],
        missing: [...missing],
        ambiguous: [...ambiguous].map(([code, choices]) => ({ code, choices })),
      };
    },

    async layers(db: string, { limit, offset }: Page, signal: AbortSignal) {
      const prepared = await prepare([databaseCode(db)], signal);
      if ('status' in prepared) return prepared;
      const { snapshots, store } = prepared;
      const [snapshot] = snapshots;
      if (!snapshot) throw new Error('Ready catalog has no database generation.');
      return {
        ...readyState(snapshots),
        ...(await store.select(snapshot, { headers: true }, limit, offset, signal)),
      };
    },

    async databases(signal: AbortSignal) {
      signal.throwIfAborted();
      const store = await storage();
      return Promise.all(
        BOJ_DATABASES.map(async (database) => {
          const generation = await store.generation(database.code);
          const status = generation
            ? ('ready' as const)
            : failures.has(database.code)
              ? ('catalog_unavailable' as const)
              : active.has(database.code)
                ? ('catalog_loading' as const)
                : ('cold' as const);
          return {
            ...database,
            status,
            count: generation?.count ?? null,
            frequencies: generation?.frequencies ?? [],
            publication: generation?.publication ?? null,
            refreshedAt: generation?.refreshedAt ?? null,
            stale: generation ? freshness(generation) : null,
          };
        }),
      );
    },

    async matchBranch(
      input: { db: string; layer: readonly LayerPosition[]; frequency: string },
      signal: AbortSignal,
      page?: Page,
    ) {
      const prepared = await prepare([databaseCode(input.db)], signal);
      if ('status' in prepared) return prepared;
      const { snapshots, store } = prepared;
      const [snapshot] = snapshots;
      if (!snapshot) throw new Error('Ready catalog has no database generation.');
      const branch = await store.branch(
        snapshot,
        input.layer,
        input.frequency,
        page?.limit ?? snapshot.count,
        page?.offset ?? 0,
        signal,
      );
      return { ...readyState(snapshots), ...branch };
    },

    async selectTankan(input: TankanSelection, signal: AbortSignal) {
      const prepared = await prepare(['CO'], signal);
      if ('status' in prepared) return prepared;
      const { snapshots, store } = prepared;
      const [snapshot] = snapshots;
      if (!snapshot) throw new Error('Ready catalog has no CO generation.');
      const combinations: { industry: string; size: string; horizon: string; codes: string[] }[] =
        [];
      for (const industry of new Set(input.industries)) {
        for (const size of new Set(input.sizes)) {
          for (const horizon of new Set(input.horizons)) {
            const codes = TANKAN_WIRE_FREQUENCIES.map(
              (wire) =>
                `TK99${input.aggregation}${industry}${input.item}${input.seriesType}${wire}${horizon}${size}${input.detailItem}`,
            );
            combinations.push({ industry, size, horizon, codes });
          }
        }
      }
      const codes = combinations.flatMap((combination) => combination.codes);
      const { rows } = await store.select(
        snapshot,
        { codes, activeOnly: !input.includeDiscontinued, uniqueCodes: true },
        codes.length,
        0,
        signal,
      );
      const byCode = new Map(rows.map((row) => [row.code, row.frequency]));
      const unavailable = combinations.flatMap(({ industry, size, horizon, codes: candidates }) => {
        const availableFrequencies = candidates.flatMap((code) => byCode.get(code) ?? []);
        return availableFrequencies.includes(input.frequency)
          ? []
          : [{ industry, size, horizon, availableFrequencies }];
      });
      return {
        ...readyState(snapshots),
        rows: rows.filter(({ frequency }) => frequency === input.frequency),
        unavailable,
      };
    },

    async refresh(signal: AbortSignal, options: { force?: boolean } = {}) {
      signal.throwIfAborted();
      const store = await storage();
      const failuresInSweep: string[] = [];
      const checkpoint = new Date().toISOString();
      for (const [index, db] of ALL_CODES.entries()) {
        const previous = options.force ? await store.generation(db) : undefined;
        await waitFor(
          [
            enqueue(db, {
              force: Boolean(options.force),
              checkpoint:
                index === ALL_CODES.length - 1 && !failuresInSweep.length ? checkpoint : undefined,
            }),
          ],
          signal,
        );
        const generation = await store.generation(db);
        if (
          failures.has(db) ||
          !generation ||
          freshness(generation) ||
          (previous && generation.id === previous.id)
        )
          failuresInSweep.push(db);
      }
      if (failuresInSweep.length) {
        throw serviceUnavailable(
          'Unable to complete the BOJ catalog refresh. Retry to fill missing or outdated databases.',
          { databases: failuresInSweep },
        );
      }
    },

    async verify() {
      const store = await storage();
      await store.verify();
      const generations = await Promise.all(ALL_CODES.map((db) => store.generation(db)));
      return {
        ready: generations.flatMap((generation) => (generation ? [generation.db] : [])),
        missing: ALL_CODES.filter((_, i) => !generations[i]),
      };
    },

    async close() {
      lifecycle.abort();
      for (const job of queue.splice(0)) {
        active.delete(job.db);
        job.settle();
      }
      await running;
      if (backend) await (await backend).close();
    },
  };
}
