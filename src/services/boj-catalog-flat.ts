/** Portable catalog backed by one atomically published line-oriented file per database. */
import { randomUUID } from 'node:crypto';
import { type FileHandle, mkdir, open, rename, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import {
  type CatalogStorage,
  catalogRowSchema,
  generationChanged,
  generationSchema,
  matchesCatalogRow,
  matchesFrequency,
  matchesLayer,
  pageLayers,
  refreshDay,
  type SeriesMetadata,
  toCatalogRow,
} from './boj-catalog-model.js';
import { emptyRanks, foldedText, searchRank } from './boj-catalog-search.js';
import { metadataRows } from './boj-client.js';
import { BOJ_DATABASES } from './boj-databases.js';

const OFFSET_BYTES = 16;
const WRITE_BATCH_SIZE = 500;

async function readUtf8(file: FileHandle, offset: number, size: number): Promise<string> {
  const buffer = Buffer.alloc(size);
  let read = 0;
  while (read < size) {
    const { bytesRead } = await file.read(buffer, read, size - read, offset + read);
    if (!bytesRead) throw new Error('Catalog file ended before its generation footer.');
    read += bytesRead;
  }
  return buffer.toString('utf8');
}

async function readFooter(file: FileHandle) {
  const { size } = await file.stat();
  const footerEnd = size - OFFSET_BYTES;
  if (footerEnd <= 0) throw new Error('Catalog file is missing its generation footer.');
  const offsetField = await readUtf8(file, footerEnd, OFFSET_BYTES);
  const offset = Number(offsetField);
  if (!/^\d{16}$/.test(offsetField) || !Number.isSafeInteger(offset) || offset >= footerEnd) {
    throw new Error('Catalog generation footer has an invalid position.');
  }
  const generation = generationSchema.parse(
    JSON.parse(await readUtf8(file, offset, footerEnd - offset)),
  );
  return { generation, offset };
}

export function createFlatCatalog(directory: string): CatalogStorage {
  const path = (db: string) => join(directory, `${db}.ndjson`);

  async function generation(db: string) {
    try {
      await using file = await open(path(db));
      const footer = await readFooter(file);
      if (footer.generation.db !== db)
        throw new Error('Catalog file contains a different database.');
      return footer.generation;
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return;
      throw error;
    }
  }

  async function* readRows(
    expected: Awaited<ReturnType<typeof readFooter>>['generation'],
    signal: AbortSignal,
  ) {
    await using file = await open(path(expected.db));
    const footer = await readFooter(file);
    if (footer.generation.id !== expected.id) throw generationChanged();
    if (!footer.offset) return;
    const input = file.createReadStream({
      encoding: 'utf8',
      start: 0,
      end: footer.offset - 1,
      autoClose: false,
      signal,
    });
    let remainder = '';
    for await (const chunk of input) {
      const lines = (remainder + String(chunk)).split('\n');
      remainder = lines.pop() ?? '';
      for (const line of lines) {
        signal.throwIfAborted();
        const row = catalogRowSchema.parse(JSON.parse(line));
        if (row.db !== expected.db) throw new Error('Catalog row contains a different database.');
        yield row;
      }
    }
    signal.throwIfAborted();
    if (remainder) throw new Error('Catalog file ends with an incomplete record.');
  }

  return {
    generation,
    async exists(snapshot, layer, signal) {
      signal.throwIfAborted();
      for await (const row of readRows(snapshot, signal)) {
        if (matchesLayer(row, layer)) return true;
      }
      return false;
    },
    async branch(snapshot, layer, frequency, limit, offset, signal) {
      let exists = false;
      let total = 0;
      let selectedOccurrences = 0;
      const frequencies = new Set<string>();
      const selected = new Set<string>();
      const rows: SeriesMetadata[] = [];
      for await (const row of readRows(snapshot, signal)) {
        if (!matchesLayer(row, layer)) continue;
        exists = true;
        if (!row.code) continue;
        total++;
        frequencies.add(row.frequency);
        if (!matchesFrequency(row.frequency, frequency)) continue;
        selectedOccurrences++;
        if (selected.has(row.code)) continue;
        if (selected.size >= offset && rows.length < limit)
          rows.push({ ...row, publication: snapshot.publication });
        selected.add(row.code);
      }
      return {
        exists,
        total,
        selectedTotal: selected.size,
        rows,
        hasRepeatedSeries: selectedOccurrences > selected.size,
        availableFrequencies: [...frequencies].sort(),
      };
    },
    async addLayers(snapshot, rows, signal) {
      const add = pageLayers(rows);
      for await (const row of readRows(snapshot, signal)) add(row.code, row.layer);
    },
    async rank(snapshot, filter, signal) {
      const ranks = emptyRanks();
      const seen = new Set<string>();
      for await (const row of readRows(snapshot, signal)) {
        if (seen.has(row.code)) continue;
        const text = foldedText(row);
        if (!matchesCatalogRow(row, filter, text)) continue;
        seen.add(row.code);
        ranks[searchRank(row, snapshot.publication, text, filter.terms)].push(row.ordinal);
      }
      return ranks;
    },
    async select(snapshot, filter, limit, offset, signal) {
      let total = 0;
      const rows: SeriesMetadata[] = [];
      const codes = filter.codes && new Set(filter.codes);
      const ordinals = filter.ordinals && new Set(filter.ordinals);
      const seen = filter.uniqueCodes ? new Set<string>() : undefined;
      for await (const row of readRows(snapshot, signal)) {
        if (ordinals && !ordinals.has(row.ordinal)) continue;
        if (codes && !codes.has(row.code)) continue;
        if (!matchesCatalogRow(row, filter)) continue;
        if (seen?.has(row.code)) continue;
        seen?.add(row.code);
        if (total >= offset && rows.length < limit)
          rows.push({ ...row, publication: snapshot.publication });
        total++;
        if (ordinals && total === ordinals.size) break;
      }
      return { rows, total };
    },
    async replace(db, signal, force) {
      const previous = await generation(db);
      if (!force && previous && refreshDay(Date.parse(previous.refreshedAt)) === refreshDay())
        return;
      await mkdir(directory, { recursive: true, mode: 0o700 });
      const id = randomUUID();
      const temp = join(directory, `.${db}-${id}.tmp`);
      const frequencies = new Set<string>();
      let count = 0;
      let bytes = 0;
      let published = false;
      try {
        {
          await using file = await open(temp, 'wx', 0o600);
          const rows = metadataRows(db, signal, directory);
          try {
            let next = await rows.next();
            let lines: string[] = [];
            while (!next.done) {
              const row = toCatalogRow(db, next.value);
              const line = `${JSON.stringify(row)}\n`;
              lines.push(line);
              if (lines.length === WRITE_BATCH_SIZE) {
                await file.writeFile(lines.join(''));
                lines = [];
              }
              bytes += Buffer.byteLength(line);
              if (row.code) {
                count++;
                frequencies.add(row.frequency);
              }
              next = await rows.next();
            }
            if (lines.length) await file.writeFile(lines.join(''));
            const footer = {
              db,
              id,
              count,
              frequencies: [...frequencies].sort(),
              publication: next.value,
              refreshedAt: new Date().toISOString(),
            };
            await file.writeFile(
              `${JSON.stringify(footer)}${String(bytes).padStart(OFFSET_BYTES, '0')}`,
            );
            await file.sync();
          } finally {
            await rows.return('');
          }
        }
        signal.throwIfAborted();
        // A later job from another process may already have published this database.
        if ((await generation(db))?.id !== previous?.id) return;
        await rename(temp, path(db));
        published = true;
      } finally {
        if (!published) {
          await unlink(temp).catch((error: unknown) => {
            if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT'))
              throw error;
          });
        }
      }
    },
    async verify() {
      const signal = AbortSignal.timeout(300_000);
      for (const db of BOJ_DATABASES) {
        const snapshot = await generation(db.code);
        if (!snapshot) continue;
        let count = 0;
        const frequencies = new Set<string>();
        for await (const row of readRows(snapshot, signal)) {
          if (!row.code) continue;
          count++;
          frequencies.add(row.frequency);
        }
        if (
          count !== snapshot.count ||
          JSON.stringify([...frequencies].sort()) !== JSON.stringify(snapshot.frequencies)
        ) {
          throw new Error(`Catalog counts do not match the rows for ${db.code}.`);
        }
      }
    },
    async close() {},
  };
}
