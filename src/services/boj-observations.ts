/** Collect complete roster windows, with tenant-bound collection, inline, and selection cursors. */
import { createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { type Context, z } from '@cyanheads/mcp-ts-core';
import {
  McpError,
  serializationError,
  serviceUnavailable,
  validationError,
} from '@cyanheads/mcp-ts-core/errors';
import { checkBojCanvas, stageBojWindow } from './boj-canvas.js';
import {
  type CatalogPending,
  type CatalogStaleness,
  TANKAN_CODE,
  type TankanUnavailable,
} from './boj-catalog.js';
import { qualifiedCode, type SeriesMetadata } from './boj-catalog-model.js';
import { dataCodePage, dataLayerPage } from './boj-client.js';
import { BOJ_ATTRIBUTION } from './boj-databases.js';
import {
  type LayerRequest,
  type ObservationRequest,
  planObservations,
} from './boj-observations-plan.js';
import {
  type ObservationSpool,
  ObservationSpoolPool,
  sliceSeries,
  storeFragment,
  type WindowSeries,
  windowManifest,
  windowRows,
} from './boj-observations-spool.js';
import { fingerprint } from './boj-pagination.js';
import { dateWindow } from './boj-period.js';
import { getCatalog } from './boj-runtime.js';

export type ObservationInput = {
  start_date?: string | undefined;
  end_date?: string | undefined;
  include_nulls?: boolean | undefined;
  series_limit?: number | undefined;
  limit?: number | undefined;
  cursor?: string | undefined;
  stage?: boolean | undefined;
  canvas_id?: string | undefined;
};

export type ObservationSelection = {
  rows: SeriesMetadata[];
  total: number;
  generation: string;
  stale: CatalogStaleness[];
  layerRequest?: LayerRequest;
  not_found?: string[];
  deferred_codes?: string[];
  unprocessed_codes?: string[];
  next_source_position?: number | undefined;
  available_frequencies?: string[];
  unavailable?: TankanUnavailable[];
};

type Select = (
  offset: number,
  limit: number,
  signal: AbortSignal,
) => Promise<ObservationSelection | CatalogPending>;
type Staging = Awaited<ReturnType<typeof stageBojWindow>>;
type Spool = {
  id: string;
  storage: ObservationSpool;
  fingerprint: string;
  selection: ObservationSelection;
  canvasId: string | undefined;
  offset: number;
  rows: WindowSeries[];
  byCode: Map<string, WindowSeries>;
  reconciled: Set<string>;
  reportedMissing: Set<string>;
  requests: ObservationRequest[];
  nextPage: number;
  exportDates: Set<string>;
  expiresAt: number;
  busy: boolean;
  staging?: Staging;
};

/** The series_limit default and cap of each observation tool. */
export const SERIES_LIMITS = {
  boj_get_series_observations: { default: 1, cap: 250, codeDefaultCap: 10 },
  boj_get_tankan: { default: 4, cap: 250 },
} as const;

/** BOJ uses the target quarter, even when the forecast came from the previous survey. */
export const FORECAST_NOTE =
  'BOJ dates quarterly Tankan forecasts at the quarter they predict. Compare them with actuals for the same quarter. The latest complete survey can include a forecast one quarter beyond the latest actual.';

const retryMs = 30 * 60_000;
const callBudgetMs = 35_000;
const pageStartBudgetMs = 8_000;
const spools = new Map<string, Spool>();
const spoolPool = new ObservationSpoolPool();
const cursorKey = randomBytes(32);
const processId = randomBytes(8).toString('base64url');
const cursorSchema = z.union([
  z.tuple([
    z.literal(1),
    z.enum(['collection', 'inline']),
    z.uuid(),
    z.number().int().nonnegative().safe(),
  ]),
  z.tuple([
    z.literal(1),
    z.literal('selection'),
    z.string(),
    z.string(),
    z.number().int().positive().safe(),
    z.string().nullable(),
    z.string().nullable(),
    z.number().int().positive().safe(),
  ]),
]);
type Cursor = z.infer<typeof cursorSchema>;

function makeCursor(data: Cursor) {
  const payload = Buffer.from(JSON.stringify(data)).toString('base64url');
  const signature = createHmac('sha256', cursorKey).update(payload).digest('base64url');
  return `${processId}.${payload}.${signature}`;
}

function invalidCursor(
  reason: 'cursor_mismatch' | 'cursor_expired',
  message = 'The observation cursor is invalid for this traversal.',
) {
  return validationError(message, {
    reason,
    recovery: {
      hint: 'Repeat the original observation call without a cursor to start a new traversal.',
    },
  });
}

function decode(cursor: string) {
  if (cursor.length > 512 || !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{43}$/.test(cursor))
    throw invalidCursor('cursor_mismatch');
  const [owner, payload, signature] = cursor.split('.');
  if (!payload || !signature) throw invalidCursor('cursor_mismatch');
  if (owner !== processId) throw invalidCursor('cursor_expired');
  const expected = createHmac('sha256', cursorKey).update(payload).digest('base64url');
  if (!timingSafeEqual(Buffer.from(signature), Buffer.from(expected)))
    throw invalidCursor('cursor_mismatch');
  let value: unknown;
  try {
    value = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
  } catch {
    throw invalidCursor('cursor_mismatch');
  }
  const parsed = cursorSchema.safeParse(value);
  if (!parsed.success) throw invalidCursor('cursor_mismatch');
  return parsed.data;
}

function expireSpools() {
  const expired = [...spools.values()].filter(
    (spool) => !spool.busy && spool.expiresAt <= Date.now(),
  );
  for (const spool of expired) spools.delete(spool.id);
  return Promise.all([
    spoolPool.retryCleanup(),
    ...expired.map(({ storage }) => spoolPool.dispose(storage)),
  ]);
}

let sweeper: ReturnType<typeof setInterval> | undefined;
function startSweeper(ctx: Context) {
  sweeper ??= setInterval(async () => {
    await expireSpools().catch(() => ctx.log.warning('BOJ observation workspace cleanup failed.'));
    if (!spools.size && !spoolPool.hasPendingCleanup) {
      clearInterval(sweeper);
      sweeper = undefined;
    }
  }, 60_000).unref();
}

/** Dispose observation storage after the server has stopped accepting calls. */
export async function closeObservationSpools() {
  clearInterval(sweeper);
  sweeper = undefined;
  const pending = [...spools.values()];
  spools.clear();
  await Promise.all([
    spoolPool.retryCleanup(),
    ...pending.map(({ storage }) => spoolPool.dispose(storage)),
  ]);
}

async function disposeWorkspace(storage: ObservationSpool, ctx: Context) {
  try {
    await spoolPool.dispose(storage);
  } catch {
    ctx.log.warning('BOJ observation workspace cleanup failed.');
    startSweeper(ctx);
  }
}

async function collectPage(spool: Spool, request: ObservationRequest, signal: AbortSignal) {
  const { db, frequency, rows, startDate, endDate, position, branch, trimStart, trimEnd } = request;
  const partition = {
    ...(startDate && { startDate }),
    ...(endDate && { endDate }),
    ...(trimStart && { trimStart }),
    ...(trimEnd && { trimEnd }),
  };
  const active = rows.filter(
    ({ metadata }) => !spool.reportedMissing.has(qualifiedCode(db, metadata.code)),
  );
  if (!active.length) {
    spool.requests.shift();
    return;
  }
  const params = { db, startDate, endDate, startPosition: position };
  let page: Awaited<ReturnType<typeof dataCodePage>>;
  try {
    page = branch
      ? await dataLayerPage(
          {
            ...params,
            ...branch,
            expected: new Map(active.map((row) => [row.metadata.code, row.frequency])),
          },
          signal,
        )
      : await dataCodePage(
          {
            ...params,
            frequency,
            codes: active.map(({ metadata }) => metadata.code),
            fresh: request.exact,
          },
          signal,
        );
  } catch (error) {
    if (signal.aborted) throw error;
    if (
      !(error instanceof McpError) ||
      !['upstream_unknown_code', 'upstream_frequency_mismatch'].includes(
        String(error.data?.reason),
      ) ||
      typeof error.data?.code !== 'string'
    )
      throw error;
    const rejectedCode = error.data.code;
    const code = qualifiedCode(db, rejectedCode);
    if (spool.reconciled.has(code)) throw error;
    const refreshed = await getCatalog().resolveCodes([code], signal, { refresh: true });
    if (refreshed.status !== 'ready')
      throw serviceUnavailable(
        'Cannot reconcile this series against the BOJ catalog. Retry the request.',
        {
          reason: refreshed.status,
          ready: refreshed.ready,
          missing: refreshed.missing,
          failed: refreshed.failed,
        },
      );
    const refreshedSeries = refreshed.rows[0];
    const original = spool.byCode.get(code);
    if (
      refreshedSeries &&
      (!original ||
        refreshedSeries.frequency !== original.frequency ||
        refreshedSeries.lastUpdate !== original.metadata.lastUpdate)
    )
      throw invalidCursor('cursor_expired');
    if (!refreshedSeries && original?.fragments.length) throw invalidCursor('cursor_expired');
    signal.throwIfAborted();
    spool.reconciled.add(code);
    if (!refreshedSeries) spool.reportedMissing.add(code);
    const remainder = active.filter(
      ({ metadata }) => !request.seen.has(metadata.code) && metadata.code !== rejectedCode,
    );
    spool.requests.shift();
    // A fresh retry checks a rejected identity only once, even if the group had already paged.
    if (remainder.length)
      spool.requests.unshift({
        db,
        frequency,
        rows: remainder,
        ...partition,
        seen: new Set(),
      });
    if (refreshedSeries && original && !request.seen.has(rejectedCode)) {
      spool.requests.unshift({
        db,
        frequency,
        rows: [original],
        ...partition,
        seen: new Set(),
        exact: true,
      });
    }
    return;
  }

  const seen = new Set(request.seen);
  const updates = [];
  for (const entry of page.series) {
    const key = qualifiedCode(db, entry.code);
    const series = spool.byCode.get(key);
    if (!series || seen.has(entry.code))
      throw serializationError('BOJ returned a duplicate or unexpected series.');
    // The catalog revision is a floor; a series' first page sets the revision later pages repeat.
    if (
      series.revision === undefined
        ? entry.lastUpdate !== '' && entry.lastUpdate < series.metadata.lastUpdate
        : entry.lastUpdate !== series.revision
    )
      throw invalidCursor('cursor_expired', 'BOJ revised a series during this traversal.');
    seen.add(entry.code);
    const { startPeriod, endPeriod } = series;
    const points = entry.observations.filter(
      ({ period }) =>
        (!startPeriod || period >= startPeriod) &&
        (!endPeriod || period <= endPeriod) &&
        (!trimStart || period >= trimStart) &&
        (!trimEnd || period <= trimEnd),
    );
    const previous = series.fragments.at(-1);
    if (previous && points[0] && previous.last >= points[0].period)
      throw serializationError('BOJ returned overlapping observation periods.');
    const fragment = await storeFragment(spool.storage, points);
    updates.push({ series, fragment, revision: entry.lastUpdate });
  }

  const missing =
    page.nextPosition === null && !page.noData
      ? active.filter(
          ({ metadata, first, last }) =>
            !seen.has(metadata.code) &&
            first <= last &&
            (!trimStart || last >= trimStart) &&
            (!trimEnd || first <= trimEnd),
        )
      : [];
  if (missing.length && request.exact)
    throw serializationError('BOJ omitted a requested series from its exact export.');
  signal.throwIfAborted();
  for (const { series, fragment, revision } of updates) {
    if (series.revision === undefined) {
      series.revision = revision;
      if (revision && revision !== series.metadata.lastUpdate) {
        series.metadata = { ...series.metadata, lastUpdate: revision };
      }
    }
    if (!fragment) continue;
    series.fragments.push(fragment);
    series.count += fragment.count;
    series.nullCount += fragment.nullCount;
  }
  spool.exportDates.add(page.date);
  spool.nextPage++;
  request.seen = seen;
  if (page.nextPosition !== null) {
    request.position = page.nextPosition;
    return;
  }
  spool.requests.shift();
  // Reconcile unexplained omissions individually. A no-data response then applies to one identity.
  spool.requests.unshift(
    ...missing.map(
      (row): ObservationRequest => ({
        db,
        frequency: row.frequency,
        rows: [row],
        ...partition,
        seen: new Set(),
        exact: true,
      }),
    ),
  );
}

/** Run the common observation pipeline for the regular and Tankan selectors. */
export async function runBojObservations(
  toolName: keyof typeof SERIES_LIMITS,
  selector: unknown,
  input: ObservationInput,
  select: Select,
  ctx: Context,
) {
  const start = input.start_date?.trim() || undefined;
  const end = input.end_date?.trim() || undefined;
  const canvasId = input.canvas_id?.trim() || undefined;
  const stage = input.stage ?? false;
  const explicitStaging = stage || canvasId !== undefined;
  // Validate each supplied bound before catalog I/O. The native planner validates ordering.
  dateWindow('D', start);
  dateWindow('D', undefined, end);
  const includeNulls = input.include_nulls ?? false;
  const seriesLimits = SERIES_LIMITS[toolName];
  const requestedSeries = input.series_limit ?? seriesLimits.default;
  const requestedLimit = input.limit ?? 25;
  const seriesLimit = Math.min(requestedSeries, seriesLimits.cap);
  const limit = Math.min(requestedLimit, 1000);
  const requestFingerprint = fingerprint([
    toolName,
    ctx.tenantId ?? null,
    selector,
    start?.toUpperCase(),
    end?.toUpperCase(),
    includeNulls,
    seriesLimit,
    limit,
    stage,
  ]);
  const base = {
    attribution: BOJ_ATTRIBUTION,
    requested_series_limit: requestedSeries,
    applied_series_limit: seriesLimit,
    requested_limit: requestedLimit,
    applied_limit: limit,
  };
  const rawCursor = input.cursor?.trim();
  let spool: Spool | undefined;
  const cursor = rawCursor ? decode(rawCursor) : undefined;
  const kind = cursor?.[1];
  let slice = 0;
  if (cursor && cursor[1] !== 'selection') {
    const [, , id, position] = cursor;
    spool = spools.get(id);
    slice = position;
    if (!spool || spool.expiresAt <= Date.now()) throw invalidCursor('cursor_expired');
    if (
      spool.fingerprint !== requestFingerprint ||
      canvasId !== spool.canvasId ||
      (kind !== 'inline' && slice !== 0)
    )
      throw invalidCursor('cursor_mismatch');
  }

  const selectionCursor = cursor?.[1] === 'selection' ? cursor : undefined;
  if (selectionCursor) {
    const [, , boundFingerprint, , , previousCanvas, nextCanvas, expiresAt] = selectionCursor;
    if (expiresAt <= Date.now()) throw invalidCursor('cursor_expired');
    if (
      boundFingerprint !== requestFingerprint ||
      (previousCanvas !== (canvasId ?? null) && nextCanvas !== (canvasId ?? null))
    )
      throw invalidCursor('cursor_mismatch');
  }
  if (canvasId && !spool?.staging) await checkBojCanvas(canvasId, ctx);
  if (!spool) {
    const offset = selectionCursor?.[4] ?? 0;
    await expireSpools().catch(() => ctx.log.warning('BOJ observation workspace cleanup failed.'));
    ctx.signal.throwIfAborted();
    const storage = spoolPool.reserve(ctx.tenantId);
    try {
      const selection = await select(offset, seriesLimit, ctx.signal);
      ctx.signal.throwIfAborted();
      if ('status' in selection)
        return {
          ...base,
          ...selection,
          hint: 'Retry after the named catalog databases load, or select a ready database.',
        };
      if (selectionCursor && selectionCursor[3] !== fingerprint(selection.generation))
        throw invalidCursor('cursor_expired');
      if (selectionCursor && offset >= selection.total) throw invalidCursor('cursor_mismatch');
      if (!selection.rows.length) dateWindow('D', start, end);
      const plan = planObservations(selection.rows, start, end, selection.layerRequest);
      const rows: WindowSeries[] = plan.rows.map((row) => ({
        ...row,
        fragments: [],
        count: 0,
        nullCount: 0,
      }));
      spool = {
        id: randomUUID(),
        storage,
        fingerprint: requestFingerprint,
        canvasId,
        selection,
        offset,
        rows,
        byCode: new Map(
          rows.map((row) => [qualifiedCode(row.metadata.db, row.metadata.code), row]),
        ),
        reconciled: new Set(),
        reportedMissing: new Set(selection.not_found),
        requests: plan.requests,
        nextPage: 0,
        exportDates: new Set(),
        expiresAt: Date.now() + retryMs,
        busy: false,
      };
      spools.set(spool.id, spool);
      startSweeper(ctx);
    } finally {
      if (!spool) await disposeWorkspace(storage, ctx);
    }
  }

  if (spool.busy)
    throw serviceUnavailable(
      'This observation window is already being processed. Retry the same cursor shortly.',
      { reason: 'observation_workspace_busy' },
    );
  spool.busy = true;
  try {
    const deadline = AbortSignal.timeout(callBudgetMs);
    const signal = AbortSignal.any([ctx.signal, deadline]);
    const startTime = performance.now();
    for (
      let request = spool.requests[0];
      request && performance.now() - startTime < pageStartBudgetMs;
      request = spool.requests[0]
    ) {
      const checkpoint = spool.storage.endOffsetBytes;
      try {
        await collectPage(spool, request, signal);
      } catch (error) {
        try {
          await spool.storage.rollback(checkpoint);
        } catch {
          spools.delete(spool.id);
          await disposeWorkspace(spool.storage, ctx);
          throw error;
        }
        ctx.signal.throwIfAborted();
        if (error instanceof McpError && error.data?.reason === 'observation_workspace_capacity')
          throw error;
        if (deadline.aborted) break;
        throw error;
      }
    }
    ctx.signal.throwIfAborted();
    const { selection, rows, reportedMissing } = spool;
    const shared = {
      ...base,
      ...(selection.unavailable && spool.offset === 0 && { unavailable: selection.unavailable }),
      ...(selection.unavailable &&
        spool.offset > 0 && { unavailable_count: selection.unavailable.length }),
      stale: selection.stale,
    };
    if (spool.requests.length) {
      const incomplete = new Set(
        spool.requests.flatMap((request) =>
          request.rows
            .filter(({ metadata }) => !request.seen.has(metadata.code))
            .map(({ metadata }) => qualifiedCode(metadata.db, metadata.code)),
        ),
      );
      return {
        ...shared,
        status: 'collecting' as const,
        pages_collected: spool.nextPage,
        series_collected: rows.filter(({ metadata }) => {
          const code = qualifiedCode(metadata.db, metadata.code);
          return !reportedMissing.has(code) && !incomplete.has(code);
        }).length,
        cursor: makeCursor([1, 'collection', spool.id, 0]),
      };
    }

    const done = rows.filter(
      ({ metadata }) => !reportedMissing.has(qualifiedCode(metadata.db, metadata.code)),
    );
    const visible = (row: WindowSeries) => row.count - (includeNulls ? 0 : row.nullCount);
    const overflow = done.some((row) => visible(row) > (slice + 1) * limit);
    if (
      kind === 'inline' &&
      (slice === 0 ||
        !done.some((row) => visible(row) > slice * limit) ||
        spool.staging?.status === 'staged')
    )
      throw invalidCursor('cursor_mismatch');
    const series = [];
    const publications = new Map<string, string>();
    const groups = new Map<string, { notes: string; notesJa: string; codes: string[] }>();
    for (const row of done) {
      if (slice > 0 && visible(row) <= slice * limit) continue;
      const observations = await sliceSeries(row, slice * limit, limit, includeNulls, ctx.signal);
      const { publication, notes, notesJa, start: _start, end: _end, ...metadata } = row.metadata;
      const qualified_code = qualifiedCode(metadata.db, metadata.code);
      publications.set(metadata.db, publication);
      if (notes || notesJa) {
        const pair = JSON.stringify([notes, notesJa]);
        const group = groups.get(pair);
        if (group) group.codes.push(qualified_code);
        else groups.set(pair, { notes, notesJa, codes: [qualified_code] });
      }
      series.push({
        ...metadata,
        qualified_code,
        recorded_start: row.recordedStart,
        recorded_end: row.recordedEnd,
        observations,
        window_count: row.count,
        null_count: row.nullCount,
        returned_count: observations.length,
      });
    }
    if (!spool.staging && slice === 0 && (explicitStaging || overflow)) {
      spool.staging = await stageBojWindow(
        {
          ...(canvasId && { canvasId }),
          tankan: toolName === 'boj_get_tankan',
          rows: windowRows(done, ctx.signal),
          series: windowManifest(done),
        },
        ctx,
      );
    }
    const endOffset = spool.offset + selection.rows.length;
    const hasMoreSeries = endOffset < selection.total;
    const staged = spool.staging?.status === 'staged' ? spool.staging.handle : undefined;
    const complete = {
      ...shared,
      status: 'ready' as const,
      truncated: overflow || hasMoreSeries || Boolean(selection.unprocessed_codes?.length),
      series,
      databases: Array.from(publications, ([db, publication]) => ({ db, publication })),
      notes: [...groups.values()],
      ...(series.some(
        ({ db, frequency, code }) =>
          db === 'CO' && frequency === 'Q' && TANKAN_CODE.test(code) && code[15] === '1',
      ) && { forecast_note: FORECAST_NOTE }),
      series_total: selection.total - (rows.length - done.length),
      window_count: done.reduce((count, row) => count + row.count, 0),
      null_count: done.reduce((count, row) => count + row.nullCount, 0),
      returned_count: series.reduce((count, row) => count + row.returned_count, 0),
      export_dates: [...spool.exportDates],
      not_found: [...reportedMissing],
      ...(reportedMissing.size > 0 && {
        hint: 'Use boj_search_series to find published series codes.',
      }),
      ...(selection.deferred_codes && { deferred_codes: selection.deferred_codes }),
      ...(selection.unprocessed_codes?.length && {
        unprocessed_codes: selection.unprocessed_codes,
        unprocessed_hint:
          'After paging these results, pass unprocessed_codes as codes in a new call.',
      }),
      ...(selection.available_frequencies && {
        available_frequencies: selection.available_frequencies,
      }),
      ...(selection.total === 0 &&
        selection.available_frequencies?.length && {
          hint: `Choose a branch frequency from available_frequencies: ${selection.available_frequencies.join(', ')}.`,
        }),
      ...(selection.next_source_position !== undefined && {
        next_source_position: selection.next_source_position,
      }),
      deferred_count: selection.total - endOffset,
      next_selection_cursor: hasMoreSeries
        ? makeCursor([
            1,
            'selection',
            spool.fingerprint,
            fingerprint(selection.generation),
            endOffset,
            spool.canvasId ?? null,
            staged?.canvas_id ?? spool.canvasId ?? null,
            Date.now() + retryMs,
          ])
        : null,
      next_cursor: !staged && overflow ? makeCursor([1, 'inline', spool.id, slice + 1]) : null,
      ...(staged && { staged }),
      ...(spool.staging?.status === 'unavailable' &&
        explicitStaging && { canvas_hint: spool.staging.hint }),
    };
    if (!complete.next_cursor && kind !== 'collection' && kind !== 'inline') {
      spools.delete(spool.id);
      await disposeWorkspace(spool.storage, ctx);
    }
    return complete;
  } catch (error) {
    // A first call that fails before handing out a cursor cannot be resumed.
    if (
      (kind !== 'collection' && kind !== 'inline') ||
      (error instanceof McpError && error.data?.reason === 'observation_workspace_capacity')
    ) {
      if (spools.delete(spool.id)) await disposeWorkspace(spool.storage, ctx);
    }
    throw error;
  } finally {
    spool.expiresAt = Date.now() + retryMs;
    spool.busy = false;
  }
}
