/** Write observation page fragments to private disk and read bounded newest-first slices. */
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from '@cyanheads/mcp-ts-core';
import type { BojCanvasRow, BojCanvasSeries } from './boj-canvas.js';
import type { DataSeries } from './boj-client.js';
import type { PlannedSeries } from './boj-observations-plan.js';

const fragmentSchema = z.array(z.object({ period: z.string(), value: z.number().nullable() }));
type Points = DataSeries['observations'];

export type WindowSeries = PlannedSeries & {
  fragments: Fragment[];
  count: number;
  nullCount: number;
};

type Fragment = {
  path: string;
  count: number;
  nullCount: number;
  first: string;
  last: string;
};

/** Create a process-private directory for a roster window. */
export function createSpool() {
  return mkdtemp(join(tmpdir(), 'boj-window-'));
}

/** Remove the spool after its retry window ends. */
export function removeSpool(directory: string) {
  return rm(directory, { recursive: true, force: true });
}

/** Write a fragment at its tentative page coordinate. The caller publishes only after all writes. */
export async function storeFragment(directory: string, key: string, points: Points) {
  const first = points[0];
  const last = points.at(-1);
  if (!first || !last) return;
  const path = join(directory, key);
  await writeFile(path, JSON.stringify(points), { mode: 0o600 });
  return {
    path,
    count: points.length,
    nullCount: points.reduce((count, { value }) => count + Number(value === null), 0),
    first: first.period,
    last: last.period,
  };
}

function visibleCount(fragment: Fragment, includeNulls: boolean) {
  return fragment.count - (includeNulls ? 0 : fragment.nullCount);
}

async function readFragment(fragment: Fragment, signal: AbortSignal) {
  return fragmentSchema.parse(
    JSON.parse(await readFile(fragment.path, { encoding: 'utf8', signal })),
  );
}

/** Read one chronological slice at an offset measured from the end of the visible observations. */
export async function sliceSeries(
  series: WindowSeries,
  offset: number,
  limit: number,
  includeNulls: boolean,
  signal: AbortSignal,
) {
  const result: { date: string; value: number | null }[] = [];
  for (let index = series.fragments.length - 1; index >= 0; index--) {
    const fragment = series.fragments[index];
    if (!fragment) throw new Error('Observation fragment index is absent.');
    const count = visibleCount(fragment, includeNulls);
    if (offset >= count) {
      offset -= count;
      continue;
    }
    const points = (await readFragment(fragment, signal)).filter(
      ({ value }) => includeNulls || value !== null,
    );
    const end = count - offset;
    const start = Math.max(0, end - limit + result.length);
    result.unshift(
      ...points.slice(start, end).map(({ period, value }) => ({ date: period, value })),
    );
    if (result.length === limit) break;
    offset = 0;
  }
  return result;
}

/** Build manifest entries, including resolved series whose windows were empty. */
export function windowManifest(series: WindowSeries[]): BojCanvasSeries[] {
  return series.map(({ metadata, recordedStart, recordedEnd, fragments, count, nullCount }) => ({
    db: metadata.db,
    code: metadata.code,
    name: metadata.name,
    unit: metadata.unit,
    frequency: metadata.frequency,
    recorded_start: recordedStart,
    recorded_end: recordedEnd,
    staged_start: fragments[0]?.first ?? null,
    staged_end: fragments.at(-1)?.last ?? null,
    last_update: metadata.lastUpdate || null,
    row_count: count,
    null_count: nullCount,
  }));
}

/** Stream the complete window, including dated null rows, to the SQL staging service. */
export async function* windowRows(
  series: WindowSeries[],
  signal: AbortSignal,
): AsyncGenerator<BojCanvasRow> {
  for (const {
    metadata: { db, code, name, unit, frequency },
    fragments,
  } of series) {
    for (const fragment of fragments) {
      for (const point of await readFragment(fragment, signal)) {
        signal.throwIfAborted();
        yield { db, code, name, unit, frequency, ...point };
      }
    }
  }
}
