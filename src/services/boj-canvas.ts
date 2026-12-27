/**
 * @fileoverview Stages complete BOJ windows and owns their tenant-scoped series manifests.
 * @module services/boj-canvas
 */

import { randomUUID } from 'node:crypto';
import { addAbortListener } from 'node:events';
import type { Context } from '@cyanheads/mcp-ts-core';
import type { CanvasInstance, ColumnSchema, DataCanvas } from '@cyanheads/mcp-ts-core/canvas';
import { McpError, notFound, serviceUnavailable } from '@cyanheads/mcp-ts-core/errors';
import { BOJ_ATTRIBUTION, MOF_ATTRIBUTION } from './boj-databases.js';
import { periodDates } from './boj-period.js';
import { decodeTankan } from './boj-tankan-codebook.js';

/** Identity and descriptive metadata common to staged rows and the manifest. */
type SeriesIdentity = {
  db: string;
  code: string;
  name: string;
  unit: string;
  frequency: string;
};

/** One native-frequency observation, including dated gaps. */
export type BojCanvasRow = SeriesIdentity & { period: string; value: number | null };

/** Provenance and exact counts for one series, including windows with no rows. */
export type BojCanvasSeries = SeriesIdentity & {
  recorded_start: string | null;
  recorded_end: string | null;
  staged_start: string | null;
  staged_end: string | null;
  last_update: string | null;
  row_count: number;
  null_count: number;
};

const columns: ColumnSchema[] = [
  { name: 'db', type: 'VARCHAR', nullable: false },
  { name: 'code', type: 'VARCHAR', nullable: false },
  { name: 'name', type: 'VARCHAR', nullable: false },
  { name: 'unit', type: 'VARCHAR', nullable: false },
  { name: 'frequency', type: 'VARCHAR', nullable: false },
  { name: 'period', type: 'VARCHAR', nullable: false },
  { name: 'value', type: 'DOUBLE', nullable: true },
  { name: 'period_start', type: 'DATE', nullable: false },
  { name: 'period_end', type: 'DATE', nullable: false },
];

const labels = [
  'item',
  'series_type',
  'aggregation',
  'industry',
  'size',
  'horizon',
  'detail_item',
] as const;
const tankanColumns = [
  ...columns,
  ...labels.map((name): ColumnSchema => ({ name, type: 'VARCHAR', nullable: true })),
];

type StagingRows = Iterable<BojCanvasRow> | AsyncIterable<BojCanvasRow>;

async function* stagedRows(rows: StagingRows, tankan: boolean) {
  // The spool streams consecutive periods of each series together.
  let previousCode: string | undefined;
  let dimensions: Record<string, string | null> | undefined;
  for await (const row of rows) {
    if (tankan && row.code !== previousCode) {
      const decoded = decodeTankan(row.code);
      dimensions = Object.fromEntries(labels.map((name) => [name, decoded[name].label ?? null]));
      previousCode = row.code;
    }
    yield { ...row, ...periodDates(row.frequency, row.period), ...dimensions };
  }
}

const unavailableHint =
  'Set CANVAS_PROVIDER_TYPE=duckdb on a supported npm install or HTTP deployment that includes DuckDB. Desktop bundles support inline observation continuation.';

type CanvasState = {
  manifests: Map<string, readonly BojCanvasSeries[]>;
  generation: number;
  operations: number;
  expiresAtMs: number;
  tail: Promise<void>;
};
const states = new Map<string, CanvasState>();
let canvas: DataCanvas | undefined;
let sweep: ReturnType<typeof setInterval> | undefined;
let nativeAvailable: Promise<boolean> | undefined;

/** Bind the framework canvas in setup, or release the local manifest state in teardown. */
export function setBojCanvas(service: DataCanvas | undefined): void {
  canvas = service;
  if (sweep) clearInterval(sweep);
  states.clear();
  sweep = service
    ? setInterval(() => {
        for (const [key, state] of states) {
          if (state.operations === 0 && Date.now() >= state.expiresAtMs) states.delete(key);
        }
      }, 60_000).unref()
    : undefined;
}

/** Serialize operations on each canvas so staged tables and manifests become visible together. */
async function withCanvas<T>(
  service: DataCanvas,
  canvasId: string | undefined,
  ctx: Context,
  run: (instance: CanvasInstance, state: CanvasState) => Promise<T>,
  signal = ctx.signal,
): Promise<T> {
  let instance = await service.acquire(canvasId, ctx, { signal });
  const key = JSON.stringify([instance.tenantId, instance.canvasId]);
  const state: CanvasState = states.get(key) ?? {
    manifests: new Map<string, readonly BojCanvasSeries[]>(),
    generation: 0,
    operations: 0,
    expiresAtMs: Date.parse(instance.expiresAt),
    tail: Promise.resolve(),
  };
  states.set(key, state);
  const previous = state.tail;
  const done = Promise.withResolvers<void>();
  state.tail = previous.then(() => done.promise);
  state.expiresAtMs = Date.parse(instance.expiresAt);
  state.operations++;
  try {
    signal.throwIfAborted();
    const aborted = Promise.withResolvers<never>();
    // The old operation retains its lock; a cancelled waiter releases only its own turn.
    {
      using _listener = addAbortListener(signal, () => aborted.reject(signal.reason));
      await Promise.race([previous, aborted.promise]);
    }
    signal.throwIfAborted();
    if (!instance.isNew) {
      instance = await service.acquire(instance.canvasId, ctx, { signal });
    }
    return await run(instance, state);
  } finally {
    state.expiresAtMs = Math.max(state.expiresAtMs, Date.parse(instance.expiresAt));
    state.operations--;
    done.resolve();
  }
}

async function loadCanvas(): Promise<DataCanvas | undefined> {
  if (!canvas) return undefined;
  nativeAvailable ??= import('@duckdb/node-api').then(
    () => true,
    () => false,
  );
  return (await nativeAvailable) ? canvas : undefined;
}

/** Verify an explicit canvas in the caller's tenant when native staging is available. */
export async function checkBojCanvas(canvasId: string, ctx: Context): Promise<void> {
  const service = await loadCanvas();
  if (service) await service.acquire(canvasId, ctx, { signal: ctx.signal });
}

async function requireCanvas(): Promise<DataCanvas> {
  const service = await loadCanvas();
  if (!service) {
    throw serviceUnavailable('DataCanvas is unavailable.', {
      reason: 'canvas_unavailable',
      recovery: { hint: unavailableHint },
    });
  }
  return service;
}

/** Run an operation against an existing canvas and expose its matching manifests. */
export async function withBojCanvas<T>(
  canvasId: string,
  ctx: Context,
  run: (
    instance: CanvasInstance,
    manifests: ReadonlyMap<string, readonly BojCanvasSeries[]>,
    generation: number,
  ) => Promise<T>,
  signal = ctx.signal,
): Promise<T> {
  const service = await requireCanvas();
  return withCanvas(
    service,
    canvasId,
    ctx,
    (instance, state) => run(instance, state.manifests, state.generation),
    signal,
  );
}

/** Stream a complete window to DuckDB and publish its handle after its manifest is committed. */
export async function stageBojWindow(
  input: {
    canvasId?: string;
    tankan?: boolean;
    rows: StagingRows;
    series: readonly BojCanvasSeries[];
  },
  ctx: Context,
) {
  const service = await loadCanvas();
  if (!service) return { status: 'unavailable', hint: unavailableHint } as const;

  return withCanvas(service, input.canvasId, ctx, async (instance, state) => {
    const name = `boj_${randomUUID().replaceAll('-', '')}`;
    try {
      const table = await instance.registerTable(
        name,
        stagedRows(input.rows, input.tankan ?? false),
        {
          schema: input.tankan ? tankanColumns : columns,
          signal: ctx.signal,
        },
      );
      try {
        state.manifests.set(name, structuredClone(input.series));
      } catch (error) {
        await instance.drop(name);
        throw error;
      }
      state.generation++;
      return {
        status: 'staged',
        handle: {
          canvas_id: instance.canvasId,
          table_name: name,
          row_count: table.rowCount,
          series_count: input.series.length,
          expires_at: instance.expiresAt,
          hint: 'Call boj_dataframe_describe for table and series metadata, then use boj_dataframe_query to query the staged observations.',
        },
      } as const;
    } catch (error) {
      if (instance.isNew) await service.drop(instance.canvasId, ctx);
      throw error;
    }
  });
}

/** Credit the entire canvas, including series that have no rows in the requested window. */
export function canvasAttribution(manifests: ReadonlyMap<string, readonly BojCanvasSeries[]>) {
  let boj = false;
  let mof = false;
  for (const series of manifests.values()) {
    // Each staging call belongs to one provider. Only BOJ selections can resolve no series.
    if (series[0]?.db === 'MOF') mof = true;
    else boj = true;
    if (boj && mof) return `${BOJ_ATTRIBUTION} ${MOF_ATTRIBUTION}`;
  }
  return mof ? MOF_ATTRIBUTION : BOJ_ATTRIBUTION;
}

/** Drop a table and credit the sources visible immediately before removal. */
export async function dropBojCanvasTable(canvasId: string, name: string, ctx: Context) {
  const service = await requireCanvas();
  try {
    return await withCanvas(service, canvasId, ctx, async (instance, state) => {
      const attribution = canvasAttribution(state.manifests);
      const removed = await instance.drop(name);
      if (removed) {
        state.manifests.delete(name);
        state.generation++;
      }
      return { removed, attribution };
    });
  } catch (error) {
    if (error instanceof McpError && error.data?.reason === 'canvas_not_found')
      return { removed: false, attribution: BOJ_ATTRIBUTION };
    throw error;
  }
}

/** Report a missing staged table with the canvas discovery call. */
export function missingBojCanvasTable() {
  return notFound('Staged table not found.', {
    reason: 'missing_table',
    recovery: { hint: 'Call boj_dataframe_describe with the canvas_id to list its staged tables.' },
  });
}
