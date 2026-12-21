/** SQLite catalog with lease-fenced ingestion and per-database publication markers. */
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import {
  defineMirror,
  type MirrorRow,
  type SqliteMirrorStoreSpec,
  type SqlValue,
  type SyncContext,
  type SyncPage,
  sqliteMirrorStore,
} from '@cyanheads/mcp-ts-core/mirror';
import {
  type CatalogFilter,
  type CatalogGeneration,
  type CatalogStorage,
  catalogRowSchema,
  generationChanged,
  generationSchema,
  matchesFrequency,
  refreshDay,
  type SearchRanks,
  searchRank,
  searchText,
  toCatalogRow,
} from './boj-catalog-model.js';
import { metadataRows } from './boj-client.js';
import { BOJ_DATABASES } from './boj-databases.js';

const BATCH_SIZE = 100;
// Small generations are cheaper to scan than to open FTS posting lists shared by all databases.
const INDEXED_SEARCH_MIN_ROWS = 10_000;
const CODE_INDEX = 'catalog_code_db_generation_idx';
const CODE_FTS = 'catalog_code_fts';
const GENERATION_INDEX = 'catalog_db_generation_idx';
// Publication markers keep their rowid across refreshes, outside later generations' row spans.
const generationBounds = `rowid BETWEEN
  (SELECT rowid FROM catalog INDEXED BY ${GENERATION_INDEX} WHERE db = ? AND generation = ? AND ordinal > 0 ORDER BY rowid LIMIT 1) AND
  (SELECT rowid FROM catalog INDEXED BY ${GENERATION_INDEX} WHERE db = ? AND generation = ? AND ordinal > 0 ORDER BY rowid DESC LIMIT 1)`;

function selector(generation: CatalogGeneration, filter: CatalogFilter) {
  const where = [
    'r.db = ?',
    'r.generation = ?',
    'r.ordinal > 0',
    filter.headers ? "r.code = ''" : "r.code <> ''",
  ];
  const params: SqlValue[] = [generation.db, generation.id];
  if (filter.ordinals) {
    where.push('r.ordinal IN (SELECT value FROM json_each(?))');
    params.push(JSON.stringify(filter.ordinals));
  }
  if (filter.codes) {
    where.push('r.code IN (SELECT value FROM json_each(?))');
    params.push(JSON.stringify(filter.codes));
  }
  if (filter.frequency === 'W') {
    where.push("r.frequency IN ('W','W0','W1','W2','W3','W4','W5','W6')");
  } else if (filter.frequency) {
    where.push('r.frequency = ?');
    params.push(filter.frequency);
  }
  if (filter.activeOnly) where.push('r.discontinued = 0');
  if (filter.uniqueCodes) {
    const active = filter.activeOnly ? 'AND occurrence.discontinued = 0' : '';
    // SQLite favors the ordinal index for MIN, which can scan the generation for each code.
    where.push(
      `r.ordinal = (SELECT MIN(occurrence.ordinal) FROM catalog AS occurrence INDEXED BY ${CODE_INDEX} WHERE occurrence.code = r.code AND occurrence.db = r.db AND occurrence.generation = r.generation ${active})`,
    );
  }
  if (filter.exactMode) {
    where.push(filter.exactMode === 'only' ? 'r.code = ?' : 'r.code <> ?');
    params.push(filter.exact ?? '');
  }
  if (filter.layer) {
    for (const [i, position] of filter.layer.entries()) {
      if (position === '*') {
        where.push(`r.layer${i + 1} > 0`);
      } else {
        where.push(`r.layer${i + 1} = ?`);
        params.push(position);
      }
    }
  }
  let indexCandidates = false;
  if (filter.exactMode !== 'only') {
    for (const token of filter.tokens ?? []) {
      const indexed = /^[a-z0-9]{3,}$/.test(token);
      const metadata = 'instr(r.search, ?) > 0';
      const metadataMatches = 'SELECT rowid FROM catalog_fts WHERE catalog_fts MATCH ?';
      if (indexed) {
        const phrase = `"${token}"`;
        if (filter.metadataOnly) {
          where.push(`r.rowid IN (${metadataMatches})`);
          params.push(phrase);
        } else if (generation.count >= INDEXED_SEARCH_MIN_ROWS) {
          where.push(
            `r.rowid IN (${metadataMatches} AND ${generationBounds} UNION SELECT rowid FROM ${CODE_FTS} WHERE ${CODE_FTS} MATCH ? AND ${generationBounds})`,
          );
          const scope = [generation.db, generation.id, generation.db, generation.id];
          params.push(phrase, ...scope, phrase, ...scope);
          indexCandidates = true;
        }
      }
      where.push(filter.metadataOnly ? metadata : `(instr(r.code, ?) > 0 OR ${metadata})`);
      if (!filter.metadataOnly) params.push(token.toUpperCase());
      params.push(token);
    }
  }
  // Let the candidate list drive rowid lookups instead of scanning the generation's ordinal index.
  const source = indexCandidates ? 'catalog AS r NOT INDEXED' : 'catalog AS r';
  return { sql: `FROM ${source} WHERE ${where.join(' AND ')}`, params };
}

/** Only an absent or incompatible driver falls back. SQLite data and I/O errors propagate. */
export function nativeCatalogUnavailable(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const code = 'code' in error ? error.code : undefined;
  return (
    code === 'ERR_DLOPEN_FAILED' ||
    (code === 'MODULE_NOT_FOUND' &&
      /^Cannot find module '[^\r\n']*[/\\]better-sqlite3[/\\]build[/\\]Release[/\\]better_sqlite3\.node'/u.test(
        error.message,
      )) ||
    (code === 'ERR_MODULE_NOT_FOUND' && error.message.includes('better-sqlite3')) ||
    error.message.includes('Could not locate the bindings file') ||
    (error.cause !== undefined && nativeCatalogUnavailable(error.cause))
  );
}

export async function createSqliteCatalog(directory: string): Promise<CatalogStorage> {
  const spec = {
    path: join(directory, 'catalog.sqlite'),
    table: 'catalog',
    primaryKey: 'id',
    columns: {
      id: 'TEXT',
      db: 'TEXT',
      generation: 'TEXT',
      code: 'TEXT',
      frequency: 'TEXT',
      ordinal: 'INTEGER',
      discontinued: 'INTEGER',
      search: 'TEXT',
      payload: 'TEXT',
      layer1: 'INTEGER',
      layer2: 'INTEGER',
      layer3: 'INTEGER',
      layer4: 'INTEGER',
      layer5: 'INTEGER',
    },
    fts: ['search'],
    ftsTokenizer: 'trigram',
    version: 2,
    migrations: [
      {
        version: 2,
        up(handle) {
          // Keep the index current even when an older process writes to the same catalog.
          handle.exec(`
            CREATE INDEX ${GENERATION_INDEX} ON catalog(db, generation) WHERE ordinal > 0;
            CREATE VIRTUAL TABLE ${CODE_FTS} USING fts5(code, content='catalog', tokenize='trigram');
            INSERT INTO ${CODE_FTS}(${CODE_FTS}) VALUES ('rebuild');
            CREATE TRIGGER ${CODE_FTS}_insert AFTER INSERT ON catalog BEGIN
              INSERT INTO ${CODE_FTS}(rowid, code) VALUES (NEW.rowid, NEW.code);
            END;
            CREATE TRIGGER ${CODE_FTS}_delete AFTER DELETE ON catalog BEGIN
              INSERT INTO ${CODE_FTS}(${CODE_FTS}, rowid, code) VALUES ('delete', OLD.rowid, OLD.code);
            END;
            CREATE TRIGGER ${CODE_FTS}_update AFTER UPDATE ON catalog
            WHEN OLD.rowid IS NOT NEW.rowid OR OLD.code IS NOT NEW.code BEGIN
              INSERT INTO ${CODE_FTS}(${CODE_FTS}, rowid, code) VALUES ('delete', OLD.rowid, OLD.code);
              INSERT INTO ${CODE_FTS}(rowid, code) VALUES (NEW.rowid, NEW.code);
            END;
          `);
        },
      },
    ],
    indexes: [
      { name: CODE_INDEX, columns: ['code', 'db', 'generation'] },
      { columns: ['db', 'generation', 'frequency', 'ordinal'] },
      { columns: ['db', 'generation', 'ordinal'] },
    ],
  } satisfies SqliteMirrorStoreSpec;
  const store = sqliteMirrorStore(spec);
  const handle = await store.raw();
  const marker = handle.prepare<{ payload: string }>('SELECT payload FROM catalog WHERE id = ?');
  // Seek either side of the published generation so large current catalogs aren't scanned.
  const obsoleteRows = ['<', '>'].map((direction) =>
    handle.prepare<{ id: string }>(
      `SELECT id FROM catalog WHERE db = ? AND generation ${direction} ? AND ordinal > 0 LIMIT ?`,
    ),
  );
  const generation = (db: string) => {
    const row = marker.get(db);
    return row ? generationSchema.parse(JSON.parse(row.payload)) : undefined;
  };
  async function* sweep(db: string, keep: string, signal: AbortSignal, cursor?: string) {
    for (const collect of obsoleteRows) {
      for (;;) {
        signal.throwIfAborted();
        const keys = collect.all(db, keep, BATCH_SIZE);
        if (!keys.length) break;
        yield { records: [], tombstones: keys.map(({ id }) => id), cursor };
        await setImmediate(undefined, { signal });
      }
    }
  }
  async function* ingest(
    db: string,
    force: boolean,
    checkpoint: string | undefined,
    { signal, cursor }: SyncContext,
  ): AsyncGenerator<SyncPage> {
    const previous = generation(db);
    if (force || !previous || refreshDay(Date.parse(previous.refreshedAt)) !== refreshDay()) {
      // All stored generation IDs are nonempty UUIDs, including unpublished ones.
      yield* sweep(db, previous?.id ?? '', signal, cursor);
      const id = randomUUID();
      const rows = metadataRows(db, signal, directory);
      const frequencies = new Set<string>();
      let count = 0;
      let batch: MirrorRow[] = [];
      try {
        let next = await rows.next();
        while (!next.done) {
          const row = toCatalogRow(db, next.value);
          if (row.code) {
            count++;
            frequencies.add(row.frequency);
          }
          const [layer1 = 0, layer2 = 0, layer3 = 0, layer4 = 0, layer5 = 0] = row.layer;
          batch.push({
            id: row.code
              ? `${db}:${id}:series:${row.code}/${row.ordinal}`
              : `${db}:${id}:layer:${row.layer.join('.')}/${row.ordinal}`,
            db,
            generation: id,
            code: row.code,
            frequency: row.frequency,
            ordinal: row.ordinal,
            layer1,
            layer2,
            layer3,
            layer4,
            layer5,
            discontinued: Number(row.discontinued),
            search: row.code ? searchText(row) : null,
            payload: JSON.stringify(row),
          });
          if (batch.length === BATCH_SIZE) {
            yield { records: batch };
            await setImmediate(undefined, { signal });
            batch = [];
          }
          next = await rows.next();
        }
        const summary = {
          db,
          id,
          publication: next.value,
          refreshedAt: new Date().toISOString(),
          count,
          frequencies: [...frequencies].sort(),
        };
        yield {
          records: [
            ...batch,
            { id: db, db, generation: id, ordinal: 0, payload: JSON.stringify(summary) },
          ],
          cursor: db,
        };
      } finally {
        await rows.return('');
      }
    }
    const current = generation(db);
    if (!current) throw new Error('Catalog sync completed without a generation marker.');
    yield* sweep(db, current.id, signal, db);
    if (checkpoint) yield { records: [], cursor: db, checkpoint };
  }

  /**
   * One mirror run owns the lease, cursor and checkpoint. Interleave independent
   * producers inside it, pulling each next page only after the previous commit.
   * Wake the writer on arrival instead of racing every page against a slow fetch.
   */
  type Load = {
    pages: (ctx: SyncContext) => AsyncGenerator<SyncPage>;
    done: PromiseWithResolvers<void>;
  };
  function batch(first: Load, signal: AbortSignal) {
    const loads = new Set([first]);
    const readers = new Map<Load, AsyncGenerator<SyncPage>>();
    const events: { load: Load; result: IteratorResult<SyncPage> | { error: unknown } }[] = [];
    let wake = Promise.withResolvers<void>();
    let accepting = true;
    function pull(load: Load, reader: AsyncGenerator<SyncPage>) {
      const report = (result: IteratorResult<SyncPage> | { error: unknown }) => {
        events.push({ load, result });
        wake.resolve();
      };
      return reader.next().then(report, (error: unknown) => report({ error }));
    }
    const stop = new AbortController();
    const mirror = defineMirror({
      name: 'boj-catalog',
      store,
      async *sync(ctx) {
        const context = { ...ctx, signal: AbortSignal.any([ctx.signal, stop.signal]) };
        const pulls = new Map<Load, Promise<void>>();
        try {
          while (loads.size) {
            for (const load of loads) {
              if (pulls.has(load)) continue;
              const reader = readers.get(load) ?? load.pages(context);
              readers.set(load, reader);
              pulls.set(load, pull(load, reader));
            }
            const event = events.shift();
            if (!event) {
              await wake.promise;
              wake = Promise.withResolvers<void>();
              continue;
            }
            const { load, result } = event;
            pulls.delete(load);
            if ('error' in result || result.done) {
              readers.delete(load);
              if (loads.size === 1) {
                if ('error' in result) throw result.error;
                return;
              }
              loads.delete(load);
              if ('error' in result) load.done.reject(result.error);
              else load.done.resolve();
            } else {
              yield result.value;
              context.cursor = result.value.cursor;
            }
          }
        } finally {
          accepting = false;
          stop.abort();
          await Promise.allSettled(
            Array.from(readers.values(), (reader) => reader.return(undefined)),
          );
        }
      },
    });
    const finished = mirror.runSync({ mode: 'refresh', signal }).then(
      () => {
        current = undefined;
        for (const load of loads) load.done.resolve();
      },
      (error: unknown) => {
        current = undefined;
        for (const load of loads) load.done.reject(error);
      },
    );
    return {
      finished,
      join(load: Load, lifecycle: AbortSignal) {
        if (!accepting || lifecycle !== signal) return false;
        loads.add(load);
        wake.resolve();
        return true;
      },
    };
  }
  let current: ReturnType<typeof batch> | undefined;
  return {
    generation,
    exists(snapshot, layer, signal) {
      signal.throwIfAborted();
      return handle.transaction(() => {
        if (generation(snapshot.db)?.id !== snapshot.id) throw generationChanged();
        const positions = layer.map((_, i) => `layer${i + 1} = ?`);
        const where = ['db = ?', 'generation = ?', 'ordinal > 0', ...positions];
        return Boolean(
          handle
            .prepare(`SELECT 1 FROM catalog WHERE ${where.join(' AND ')} LIMIT 1`)
            .get(snapshot.db, snapshot.id, ...layer),
        );
      });
    },
    branch(snapshot, layer, frequency, limit, offset, signal) {
      signal.throwIfAborted();
      return handle.transaction(() => {
        if (generation(snapshot.db)?.id !== snapshot.id) throw generationChanged();
        const all = selector(snapshot, { layer });
        const counts = handle
          .prepare<{ frequency: string; count: number }>(
            `SELECT r.frequency, COUNT(*) AS count ${all.sql} GROUP BY r.frequency ORDER BY r.frequency`,
          )
          .all(...all.params);
        const total = counts.reduce((sum, row) => sum + row.count, 0);
        const selectedOccurrences = counts.reduce(
          (sum, row) => sum + (matchesFrequency(row.frequency, frequency) ? row.count : 0),
          0,
        );
        const selected = selector(snapshot, { layer, frequency });
        const distinct = handle
          .prepare<{ total: number }>(`SELECT COUNT(DISTINCT r.code) AS total ${selected.sql}`)
          .get(...selected.params);
        if (!distinct) throw new Error('Catalog branch failed to return its count.');
        const selectedTotal = distinct.total;
        const rows =
          limit > 0 && offset < selectedTotal
            ? handle
                .prepare<{ payload: string }>(
                  `WITH roster AS MATERIALIZED (
                     SELECT MIN(r.ordinal) AS ordinal ${selected.sql} GROUP BY r.code ORDER BY ordinal LIMIT ? OFFSET ?
                   )
                   SELECT row.payload FROM roster CROSS JOIN catalog AS row
                   WHERE row.db = ? AND row.generation = ? AND row.ordinal = roster.ordinal ORDER BY row.ordinal`,
                )
                .all(...selected.params, limit, offset, snapshot.db, snapshot.id)
                .map(({ payload }) => ({
                  ...catalogRowSchema.parse(JSON.parse(payload)),
                  publication: snapshot.publication,
                }))
            : [];
        const headers = selector(snapshot, { layer, headers: true });
        const exists =
          total > 0 ||
          Boolean(handle.prepare(`SELECT 1 ${headers.sql} LIMIT 1`).get(...headers.params));
        return {
          exists,
          total,
          selectedTotal,
          hasRepeatedSeries: selectedOccurrences > selectedTotal,
          rows,
          availableFrequencies: counts.map((row) => row.frequency),
        };
      });
    },
    rank(snapshot, filter, signal) {
      signal.throwIfAborted();
      return handle.transaction(() => {
        if (generation(snapshot.db)?.id !== snapshot.id) throw generationChanged();
        const { sql, params } = selector(snapshot, filter);
        const matches = handle
          .prepare<{ ordinal: number; name: string; category: string }>(
            `SELECT r.ordinal, json_extract(r.payload, '$.name') AS name, json_extract(r.payload, '$.category') AS category ${sql} ORDER BY r.ordinal`,
          )
          .all(...params);
        const ranks: SearchRanks = { whole: [], prefix: [], substring: [] };
        for (const row of matches) ranks[searchRank(row, filter.tokens)].push(row.ordinal);
        return ranks;
      });
    },
    select(snapshot, filter, limit, offset, signal) {
      signal.throwIfAborted();
      return handle.transaction(() => {
        if (generation(snapshot.db)?.id !== snapshot.id) throw generationChanged();
        const { sql, params } = selector(snapshot, filter);
        const count = handle
          .prepare<{ total: number }>(`SELECT COUNT(*) AS total ${sql}`)
          .get(...params);
        if (!count) throw new Error('Catalog query failed to return its count.');
        const rows =
          limit > 0 && offset < count.total
            ? handle
                .prepare<{ payload: string }>(
                  `SELECT r.payload ${sql} ORDER BY r.ordinal LIMIT ? OFFSET ?`,
                )
                .all(...params, limit, offset)
                .map(({ payload }) => ({
                  ...catalogRowSchema.parse(JSON.parse(payload)),
                  publication: snapshot.publication,
                }))
            : [];
        return { rows, total: count.total };
      });
    },
    async replace(db, signal, force, checkpoint) {
      const load: Load = {
        pages: (ctx) => ingest(db, force, checkpoint, ctx),
        done: Promise.withResolvers<void>(),
      };
      while (current && !current.join(load, signal)) await current.finished;
      current ??= batch(load, signal);
      return load.done.promise;
    },
    async verify() {
      // FTS5's PRAGMA integrity hook can read cached segments replaced by another connection.
      await using verifier = sqliteMirrorStore(spec);
      const integrity = await verifier.integrityCheck();
      if (!integrity.ok) throw new Error('SQLite catalog integrity check failed.');
      const check = await verifier.raw();
      check.transaction(() => {
        check
          .prepare(`INSERT INTO ${CODE_FTS}(${CODE_FTS}, rank) VALUES ('integrity-check', 1)`)
          .run();
        const markers = check.prepare<{ payload: string }>(
          'SELECT payload FROM catalog WHERE id = ?',
        );
        const counts = check.prepare<{ frequency: string; count: number }>(
          "SELECT frequency, COUNT(*) AS count FROM catalog WHERE db = ? AND generation = ? AND code <> '' GROUP BY frequency ORDER BY frequency",
        );
        for (const { code } of BOJ_DATABASES) {
          const row = markers.get(code);
          if (!row) continue;
          const snapshot = generationSchema.parse(JSON.parse(row.payload));
          const rows = counts.all(code, snapshot.id);
          if (
            rows.reduce((sum, row) => sum + row.count, 0) !== snapshot.count ||
            JSON.stringify(rows.map((entry) => entry.frequency)) !==
              JSON.stringify(snapshot.frequencies)
          ) {
            throw new Error(`Catalog counts do not match the rows for ${code}.`);
          }
        }
      }, 'immediate');
    },
    close: () => store.close(),
  };
}
