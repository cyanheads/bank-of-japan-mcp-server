/** SQLite catalog with lease-fenced ingestion and per-database publication markers. */
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import {
  defineMirror,
  type MirrorRow,
  type SqlValue,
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
  searchText,
  toCatalogRow,
} from './boj-catalog-model.js';
import { metadataRows } from './boj-client.js';
import { BOJ_DATABASES } from './boj-databases.js';

const BATCH_SIZE = 500;
const CODE_INDEX = 'catalog_code_db_generation_idx';

function selector(generation: CatalogGeneration, filter: CatalogFilter) {
  const where = [
    'r.db = ?',
    'r.generation = ?',
    'r.ordinal > 0',
    filter.headers ? "r.code = ''" : "r.code <> ''",
  ];
  const params: SqlValue[] = [generation.db, generation.id];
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
  if (filter.exactMode !== 'only') {
    for (const token of filter.tokens ?? []) {
      const indexed = /^[a-z0-9]{3,}$/.test(token);
      const literal = 'instr(r.search, ?) > 0';
      const metadata = indexed
        ? `(r.rowid IN (SELECT rowid FROM catalog_fts WHERE catalog_fts MATCH ?) AND ${literal})`
        : literal;
      where.push(filter.metadataOnly ? metadata : `(instr(r.code, ?) > 0 OR ${metadata})`);
      if (!filter.metadataOnly) params.push(token.toUpperCase());
      if (indexed) params.push(`"${token}"`);
      params.push(token);
    }
  }
  return { sql: `FROM catalog AS r WHERE ${where.join(' AND ')}`, params };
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
  const store = sqliteMirrorStore({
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
    indexes: [
      { name: CODE_INDEX, columns: ['code', 'db', 'generation'] },
      { columns: ['db', 'generation', 'frequency', 'ordinal'] },
      { columns: ['db', 'generation', 'ordinal'] },
    ],
  });
  const handle = await store.raw();
  const marker = handle.prepare<{ payload: string }>('SELECT payload FROM catalog WHERE id = ?');
  const superseded = handle.prepare<{ generation: string }>(
    'SELECT DISTINCT generation FROM catalog WHERE db = ? AND generation <> ?',
  );
  const collect = handle.prepare<{ id: string }>(
    'SELECT id FROM catalog WHERE db = ? AND generation = ? LIMIT ?',
  );
  const generation = (db: string) => {
    const row = marker.get(db);
    return row ? generationSchema.parse(JSON.parse(row.payload)) : undefined;
  };
  let pending: { db: string; force: boolean; checkpoint?: string | undefined } | undefined;
  const mirror = defineMirror({
    name: 'boj-catalog',
    store,
    async *sync({ signal }) {
      if (!pending) throw new Error('Catalog sync has no database.');
      const { db, force, checkpoint } = pending;
      const previous = generation(db);
      if (force || !previous || refreshDay(Date.parse(previous.refreshedAt)) !== refreshDay()) {
        const id = randomUUID();
        const rows = metadataRows(db, signal);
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
      for (const { generation: obsolete } of superseded.all(db, current.id)) {
        for (
          let keys = collect.all(db, obsolete, BATCH_SIZE);
          keys.length;
          keys = collect.all(db, obsolete, BATCH_SIZE)
        ) {
          yield { records: [], tombstones: keys.map(({ id }) => id), cursor: db };
          await setImmediate(undefined, { signal });
        }
      }
      if (checkpoint) yield { records: [], cursor: db, checkpoint };
    },
  });
  return {
    generation,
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
      pending = { db, force, checkpoint };
      try {
        await mirror.runSync({ mode: 'refresh', signal });
      } finally {
        pending = undefined;
      }
    },
    async verify() {
      const integrity = await store.integrityCheck();
      if (!integrity.ok) throw new Error('SQLite catalog integrity check failed.');
      handle.transaction(() => {
        const counts = handle.prepare<{ frequency: string; count: number }>(
          "SELECT frequency, COUNT(*) AS count FROM catalog WHERE db = ? AND generation = ? AND code <> '' GROUP BY frequency ORDER BY frequency",
        );
        for (const db of BOJ_DATABASES) {
          const snapshot = generation(db.code);
          if (!snapshot) continue;
          const rows = counts.all(db.code, snapshot.id);
          if (
            rows.reduce((sum, row) => sum + row.count, 0) !== snapshot.count ||
            JSON.stringify(rows.map((row) => row.frequency)) !==
              JSON.stringify(snapshot.frequencies)
          ) {
            throw new Error(`Catalog counts do not match the rows for ${db.code}.`);
          }
        }
      });
    },
    close: () => mirror.close(),
  };
}
