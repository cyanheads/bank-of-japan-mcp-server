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
  qualifiedCode,
  refreshDay,
  type SearchSeries,
  type SeriesMetadata,
} from './boj-catalog-model.js';
import { rankOrder, searchTerms } from './boj-catalog-search.js';
import { createSqliteCatalog, nativeCatalogUnavailable } from './boj-catalog-sqlite.js';
import { BOJ_DATABASES } from './boj-databases.js';
import { fingerprint } from './boj-pagination.js';
import { TANKAN_REFERENCE } from './boj-tankan-codebook.js';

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
  order?: 'ranked' | 'code-fragments' | 'metadata';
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

/** Catalog-backed availability for an unselected Tankan combination. */
export interface TankanUnavailable {
  availableAggregations: string[];
  availableCombinations: { aggregation: string; frequency: string; series_type: string }[];
  availableFrequencies: string[];
  availableSeriesTypes: string[];
  discontinuedFrequencies: string[];
  horizon: string;
  industry: string;
  size: string;
}

interface CatalogJob {
  checkpoint?: string | undefined;
  db: string;
  done: Promise<void>;
  force: boolean;
  priority: boolean;
  settle: () => void;
}

const ALL_CODES = BOJ_DATABASES.map(({ code }) => code).sort();
const SCOPED_WAIT_MS = 20_000;
const GLOBAL_SEARCH_CODES = ALL_CODES.filter((code) => code !== 'CO');
const TANKAN_WIRE_FREQUENCIES = ['CQ', 'FH', 'FY'] as const;
const TANKAN_AGGREGATIONS = TANKAN_REFERENCE.filter(
  ({ dimension }) => dimension === 'aggregation',
).map(({ code }) => code);
const TANKAN_DIAGNOSTIC_BATCH = 128;
const TANKAN_SERIES_TYPES = TANKAN_REFERENCE.filter(
  ({ dimension }) => dimension === 'series_type',
).map(({ code }) => code);
const TANKAN_TUPLES = TANKAN_AGGREGATIONS.flatMap((aggregation) =>
  TANKAN_WIRE_FREQUENCIES.flatMap((wire) =>
    TANKAN_SERIES_TYPES.map((series_type) => ({
      wire,
      combination: { aggregation, frequency: wire === 'CQ' ? 'Q' : wire, series_type },
    })),
  ),
);
const QUALIFIED_CODE = /^([A-Za-z0-9]+)['’＇]([^\s,'’＇]+)$/u;
const BARE_CODE = /^[^\s,'’＇]+$/u;
/** Bare Tankan identifiers resolve exclusively in CO. */
export const TANKAN_CODE = /^TK99[A-Z0-9]{16}$/;

/** Canonicalize identifier spelling without changing literal search terms. */
export function normalizeQualifiedCode(value: string): string | undefined {
  const match = QUALIFIED_CODE.exec(value.trim());
  const prefix = match?.[1]?.toUpperCase();
  const code = match?.[2];
  if (!prefix || !code) return undefined;
  if (ALL_CODES.includes(prefix) || (/[A-Z]/.test(prefix) && /\d/.test(prefix))) {
    return qualifiedCode(prefix, code.toUpperCase());
  }
  return undefined;
}

function databaseCode(value: string): string {
  const code = value.trim().toUpperCase();
  if (!ALL_CODES.includes(code)) {
    throw validationError('Unknown BOJ database. Use boj_list_reference with topic databases.', {
      reason: 'invalid_database',
      db: code,
    });
  }
  return code;
}

function seriesIdentity(value: string) {
  const code = value.trim().toUpperCase();
  const match = QUALIFIED_CODE.exec(value.trim());
  if (match?.[1] && match[2]) {
    const db = databaseCode(match[1]);
    const series = match[2].toUpperCase();
    return { original: qualifiedCode(db, series), db, code: series };
  }
  if (BARE_CODE.test(code)) return { original: code, db: undefined, code };
  throw validationError("Use a bare series code or a qualified DB'CODE identifier.", {
    reason: 'invalid_code',
    code,
  });
}

function freshness(snapshot: CatalogGeneration): CatalogStaleness | null {
  const refreshedAt = Date.parse(snapshot.refreshedAt);
  const ageMs = Math.max(0, Date.now() - refreshedAt);
  return refreshDay(refreshedAt) !== refreshDay()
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

async function waitFor(jobs: readonly Promise<void>[], signal: AbortSignal, timeoutMs?: number) {
  signal.throwIfAborted();
  let cancel: (() => void) | undefined;
  const aborted = new Promise<never>((_, reject) => {
    cancel = () => reject(signal.reason);
    signal.addEventListener('abort', cancel, { once: true });
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    // A callback on the shared jobs would retain the caller until the last load finishes.
    const waits: Promise<Array<void> | false>[] = [Promise.all(jobs), aborted];
    if (timeoutMs !== undefined) {
      waits.push(
        new Promise<false>((resolve) => {
          timer = setTimeout(() => resolve(false), timeoutMs);
        }),
      );
    }
    return (await Promise.race(waits)) !== false;
  } finally {
    clearTimeout(timer);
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
  const running = new Set<Promise<void>>();

  async function load(job: CatalogJob) {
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

  function dispatch() {
    // Reserve the second slot for a caller waiting on a specific database.
    if (running.size >= 2) return;
    const index = queue.findIndex((job) => job.priority);
    if (index < 0 && running.size) return;
    const [job] = queue.splice(Math.max(0, index), 1);
    if (!job) return;
    const task = load(job).finally(() => {
      running.delete(task);
      dispatch();
    });
    running.add(task);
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
  ): Promise<void> {
    lifecycle.signal.throwIfAborted();
    const existing = active.get(db);
    if (existing) {
      const index = queue.indexOf(existing);
      // An in-flight replace already captured its arguments. Revisit the
      // published generation under the lease to persist the sweep checkpoint.
      if (index === -1 && checkpoint) {
        return existing.done.then(async () => {
          if (!failures.has(db)) await enqueue(db, { checkpoint });
        });
      }
      if (index !== -1) {
        existing.force ||= force;
        existing.checkpoint ??= checkpoint;
        if (priority && !existing.priority) {
          existing.priority = true;
          dispatch();
        }
      }
      return existing.done;
    }
    const { promise, resolve } = Promise.withResolvers<void>();
    const job = { db, force, checkpoint, priority, done: promise, settle: resolve };
    active.set(db, job);
    queue.push(job);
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
        const wait = !global && (force || !snapshot);
        const done = enqueue(db, { force, priority: wait });
        if (wait) return done;
      }
      return [];
    });
    if (!global && (absent.length || force)) {
      const complete = await waitFor(jobs, signal, SCOPED_WAIT_MS);
      signal.throwIfAborted();
      const previous = generations;
      generations = await Promise.all(codes.map((db) => store.generation(db)));
      // Forced reconciliation needs fresh source evidence even if a stale snapshot exists.
      const unavailable = force
        ? codes.filter((db, i) => failures.has(db) || generations[i]?.id === previous[i]?.id)
        : [];
      if (unavailable.length && !complete && unavailable.every((db) => active.has(db))) {
        return {
          status: 'catalog_loading',
          ready: codes.filter((db) => !unavailable.includes(db)),
          missing: unavailable,
          failed: [],
        } satisfies CatalogPending;
      }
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
      const identity = query && normalizeQualifiedCode(query);
      const qualified = identity ? seriesIdentity(identity) : undefined;
      const qualifiedDb = qualified?.db;
      const database = input.db ? databaseCode(input.db) : qualifiedDb;
      if (qualifiedDb && database !== qualifiedDb) {
        throw validationError(
          `The qualified series code belongs to ${qualifiedDb}, not ${database}.`,
          {
            reason: 'database_mismatch',
            db: database,
            qualifiedDb,
            recovery: { hint: `Omit db or set it to ${qualifiedDb}.` },
          },
        );
      }
      const current = !input.order || input.order === 'ranked';
      const exact = qualified?.code ?? (current ? query?.normalize('NFKC') : query)?.toUpperCase();
      const { terms, expanded } =
        current && query && !qualified ? searchTerms(query) : { terms: [], expanded: [] };
      const tokens = !current && query ? normalizeSearch(query).split(/\s+/u).filter(Boolean) : [];
      const prepared = await prepare(database ? [database] : GLOBAL_SEARCH_CODES, signal, {
        global: !database,
      });
      if ('status' in prepared) return { ...prepared, expanded };
      const { store, snapshots } = prepared;
      const filter = {
        activeOnly: input.activeOnly,
        frequency: input.frequency,
        exact,
        tokens,
        terms,
        uniqueCodes: current,
        ...(input.order === 'metadata' && { metadataOnly: true }),
      };
      const rows: SearchSeries[] = [];
      let remainingOffset = input.offset;
      let total = 0;
      const passOrder: CatalogFilter['exactMode'][] = qualified
        ? ['only']
        : exact && BARE_CODE.test(exact)
          ? ['only', 'exclude']
          : [undefined];
      const passes = passOrder.map((exactMode) => ({ ...filter, ...(exactMode && { exactMode }) }));
      for (const pass of passes) {
        if (terms.length && pass.exactMode !== 'only' && rows.length < input.limit) {
          const databases = [];
          for (const snapshot of snapshots) {
            databases.push({ snapshot, ranks: await store.rank(snapshot, pass, signal) });
          }
          // Rank globally, then keep database and publication order inside each tier.
          for (const tier of rankOrder) {
            for (const { snapshot, ranks } of databases) {
              const matches = ranks[tier];
              const ordinals = matches.slice(
                remainingOffset,
                remainingOffset + input.limit - rows.length,
              );
              if (ordinals.length) {
                const page = await store.select(snapshot, { ordinals }, ordinals.length, 0, signal);
                rows.push(...page.rows);
              }
              total += matches.length;
              remainingOffset = Math.max(0, remainingOffset - matches.length);
            }
          }
          continue;
        }
        for (const snapshot of snapshots) {
          const page = await store.select(
            snapshot,
            pass,
            input.limit - rows.length,
            remainingOffset,
            signal,
          );
          rows.push(...page.rows);
          total += page.total;
          remainingOffset = Math.max(0, remainingOffset - page.total);
        }
      }
      if (current && rows.length) {
        const byDb = Map.groupBy(rows, (row) => row.db);
        for (const snapshot of snapshots) {
          const page = byDb.get(snapshot.db);
          if (page) await store.addLayers(snapshot, page, signal);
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
          for (const pass of passes) {
            excludedCoMatches += (await store.select(co, pass, 0, 0, signal)).total;
          }
          excludedCoStatus = 'complete';
        } else {
          excludedCoStatus = failures.has('CO') ? 'unavailable' : 'pending';
          enqueue('CO');
        }
      }
      return {
        ...readyState(participating),
        rows,
        total,
        excludedCoMatches,
        excludedCoStatus,
        expanded,
      };
    },

    async resolveCodes(
      codes: readonly string[],
      signal: AbortSignal,
      options: { refresh?: boolean } = {},
    ) {
      const identities = codes.map((value) => {
        const identity = seriesIdentity(value);
        const scope = identity.db
          ? [identity.db]
          : TANKAN_CODE.test(identity.code)
            ? ['CO']
            : GLOBAL_SEARCH_CODES;
        return { ...identity, scope };
      });
      const global = identities.some(({ db }) => !db);
      const databases = [...new Set(identities.flatMap(({ scope }) => scope))].sort();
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
            identities.filter(({ scope }) => scope.includes(snapshot.db)).map(({ code }) => code),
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
        const matches = (byCode.get(identity.code) ?? []).filter((row) =>
          identity.scope.includes(row.db),
        );
        const [match] = matches;
        if (!match) missing.add(identity.original);
        else if (matches.length > 1)
          ambiguous.set(
            identity.original,
            matches.map(({ db, code }) => qualifiedCode(db, code)),
          );
        else resolved.set(qualifiedCode(match.db, match.code), match);
      }
      return {
        ...readyState(snapshots),
        rows: [...resolved.values()],
        missing: [...missing],
        ambiguous: [...ambiguous].map(([code, choices]) => ({ code, choices })),
      };
    },

    async layers(
      db: string,
      { limit, offset }: Page,
      signal: AbortSignal,
      parent?: readonly number[],
    ) {
      const prepared = await prepare([databaseCode(db)], signal);
      if ('status' in prepared) return prepared;
      const { snapshots, store } = prepared;
      const [snapshot] = snapshots;
      if (!snapshot) throw new Error('Ready catalog has no database generation.');
      const state = readyState(snapshots);
      const headers = { headers: true };
      if (!parent) {
        const page = await store.select(snapshot, headers, limit, offset, signal);
        return { ...state, ...page, parentMissing: false };
      }
      // A child has one positive position after the parent and zeros at all deeper positions.
      const remainingDepth = 5 - parent.length;
      const page = remainingDepth
        ? await store.select(
            snapshot,
            {
              ...headers,
              layer: [...parent, '*', ...Array<number>(remainingDepth - 1).fill(0)],
            },
            limit,
            offset,
            signal,
          )
        : { rows: [], total: 0 };
      const parentMissing = page.total === 0 && !(await store.exists(snapshot, parent, signal));
      return { ...state, ...page, parentMissing };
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
      const combinations = [];
      for (const industry of new Set(input.industries)) {
        for (const size of new Set(input.sizes)) {
          for (const horizon of new Set(input.horizons)) {
            const code = (aggregation: string, seriesType: string, wire: string) =>
              `TK99${aggregation}${industry}${input.item}${seriesType}${wire}${horizon}${size}${input.detailItem}`;
            const exactCodes = TANKAN_WIRE_FREQUENCIES.map((wire) =>
              code(input.aggregation, input.seriesType, wire),
            );
            combinations.push({ industry, size, horizon, code, exactCodes });
          }
        }
      }
      const activeOnly = !input.includeDiscontinued;
      const codes = combinations.flatMap(({ exactCodes }) => exactCodes);
      const { rows } = await store.select(
        snapshot,
        { codes, activeOnly, uniqueCodes: true },
        codes.length,
        0,
        signal,
      );
      const byCode = new Map(rows.map((row) => [row.code, row]));
      const unselected = combinations.flatMap((combination) => {
        const availableFrequencies = combination.exactCodes.flatMap(
          (code) => byCode.get(code)?.frequency ?? [],
        );
        return availableFrequencies.includes(input.frequency)
          ? []
          : [{ ...combination, availableFrequencies }];
      });
      const unavailable: TankanUnavailable[] = [];
      const alternativeTuples = TANKAN_TUPLES.filter(
        ({ combination }) =>
          combination.aggregation !== input.aggregation ||
          combination.series_type !== input.seriesType,
      );
      // Batch misses so ordinary portable lookups scan once without allocating every candidate at once.
      for (let offset = 0; offset < unselected.length; offset += TANKAN_DIAGNOSTIC_BATCH) {
        const batch = unselected.slice(offset, offset + TANKAN_DIAGNOSTIC_BATCH);
        // A duplicate with an active occurrence is not available only as discontinued.
        const exactChecks = batch.flatMap(({ exactCodes }) =>
          exactCodes.filter((code) =>
            activeOnly ? !byCode.has(code) : byCode.get(code)?.discontinued,
          ),
        );
        const candidates = batch.flatMap(({ code }) =>
          alternativeTuples.map(({ wire, combination: { aggregation, series_type } }) =>
            code(aggregation, series_type, wire),
          ),
        );
        const diagnostics = await store.select(
          snapshot,
          { codes: [...exactChecks, ...candidates] },
          snapshot.count,
          0,
          signal,
        );
        const activeCodes = new Set<string>();
        const discontinuedByCode = new Map<string, string>();
        const availableByCode = new Map<string, string>();
        for (const candidate of batch.flatMap(({ exactCodes }) => exactCodes)) {
          const match = byCode.get(candidate);
          if (match) availableByCode.set(candidate, match.frequency);
        }
        for (const row of diagnostics.rows) {
          if (!row.discontinued) activeCodes.add(row.code);
          else if (!discontinuedByCode.has(row.code))
            discontinuedByCode.set(row.code, row.frequency);
          if (!activeOnly || !row.discontinued) availableByCode.set(row.code, row.frequency);
        }
        for (const { industry, size, horizon, code, exactCodes, availableFrequencies } of batch) {
          const discontinuedFrequencies = exactCodes.flatMap((candidate) => {
            if (activeOnly) return discontinuedByCode.get(candidate) ?? [];
            const row = byCode.get(candidate);
            return row?.discontinued && !activeCodes.has(candidate) ? [row.frequency] : [];
          });
          const availableCombinations = TANKAN_TUPLES.flatMap(({ wire, combination }) => {
            const { aggregation, frequency, series_type } = combination;
            return availableByCode.get(code(aggregation, series_type, wire)) === frequency
              ? [combination]
              : [];
          });
          const atRequestedFrequency = availableCombinations.filter(
            ({ frequency }) => frequency === input.frequency,
          );
          unavailable.push({
            industry,
            size,
            horizon,
            availableFrequencies,
            discontinuedFrequencies,
            availableSeriesTypes: atRequestedFrequency
              .filter(
                ({ aggregation, series_type }) =>
                  aggregation === input.aggregation && series_type !== input.seriesType,
              )
              .map(({ series_type }) => series_type),
            availableCombinations,
            availableAggregations: atRequestedFrequency
              .filter(
                ({ aggregation, series_type }) =>
                  aggregation !== input.aggregation && series_type === input.seriesType,
              )
              .map(({ aggregation }) => aggregation),
          });
        }
      }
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
      await Promise.all(running);
      if (backend) await (await backend).close();
    },
  };
}
