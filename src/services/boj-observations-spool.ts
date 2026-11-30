/** Write observation page fragments to private disk and read bounded newest-first slices. */
import { randomUUID } from 'node:crypto';
import { type FileHandle, open, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from '@cyanheads/mcp-ts-core';
import { serviceUnavailable } from '@cyanheads/mcp-ts-core/errors';
import type { BojCanvasRow, BojCanvasSeries } from './boj-canvas.js';
import type { DataSeries } from './boj-client.js';
import type { PlannedSeries } from './boj-observations-plan.js';

const fragmentSchema = z.array(z.object({ period: z.string(), value: z.number().nullable() }));
type Points = DataSeries['observations'];

export type WindowSeries = PlannedSeries & {
  fragments: Fragment[];
  count: number;
  nullCount: number;
  /** LAST_UPDATE of the first export page that carried this series in the window. */
  revision?: string;
};

type Fragment = {
  file: FileHandle;
  offsetBytes: number;
  sizeBytes: number;
  count: number;
  nullCount: number;
  first: string;
  last: string;
};

const GiB = 1024 ** 3;

const defaultLimits = {
  workspaces: 128,
  tenantWorkspaces: 16,
  // 250 daily series across the 1850–2050 range fit at 58 JSON bytes per point.
  workspaceBytes: GiB,
  tenantBytes: 2 * GiB,
  totalBytes: 4 * GiB,
};

type Usage = { workspaces: number; bytes: number };

export const observationCapacityRecovery =
  'Start without a cursor and narrow the date range or reduce series_limit, or retry after active windows expire.';

function capacityError(cause?: unknown) {
  return serviceUnavailable(
    `Observation workspace disk capacity reached. ${observationCapacityRecovery}`,
    { reason: 'observation_workspace_capacity', recovery: { hint: observationCapacityRecovery } },
    { cause },
  );
}

/** Reserve workspace admission and bytes before asynchronous I/O. */
export class ObservationSpoolPool {
  private readonly total: Usage = { workspaces: 0, bytes: 0 };
  private readonly tenants = new Map<string | undefined, Usage>();
  private readonly pending = new Set<ObservationSpool>();
  private readonly limits: typeof defaultLimits;

  constructor(limits = defaultLimits, privateDirectory = tmpdir()) {
    this.limits = limits;
    this.directory = privateDirectory;
  }

  private readonly directory: string;

  reserve(tenantId: string | undefined) {
    const tenant = this.tenants.get(tenantId) ?? { workspaces: 0, bytes: 0 };
    if (
      this.total.workspaces >= this.limits.workspaces ||
      tenant.workspaces >= this.limits.tenantWorkspaces
    )
      throw serviceUnavailable(
        'Observation workspace is busy. Retry after active windows finish.',
        {
          reason: 'observation_workspace_busy',
        },
      );
    this.total.workspaces++;
    tenant.workspaces++;
    this.tenants.set(tenantId, tenant);
    const workspace = new ObservationSpool(
      this.directory,
      (currentBytes, deltaBytes) => {
        if (
          deltaBytes > 0 &&
          (currentBytes + deltaBytes > this.limits.workspaceBytes ||
            tenant.bytes + deltaBytes > this.limits.tenantBytes ||
            this.total.bytes + deltaBytes > this.limits.totalBytes)
        )
          throw capacityError();
        tenant.bytes += deltaBytes;
        this.total.bytes += deltaBytes;
      },
      () => {
        this.total.workspaces--;
        tenant.workspaces--;
        if (tenant.workspaces === 0) this.tenants.delete(tenantId);
        this.pending.delete(workspace);
      },
    );
    return workspace;
  }

  /** Keep a failed disposal eligible for retry until the path and descriptor are both gone. */
  async dispose(spool: ObservationSpool) {
    this.pending.add(spool);
    await spool.close();
  }

  get hasPendingCleanup() {
    return this.pending.size > 0;
  }

  async retryCleanup() {
    await Promise.all([...this.pending].map((spool) => spool.close()));
  }
}

/** An admitted workspace opens one private file lazily and unlinks it before any data is written. */
export class ObservationSpool {
  private file: FileHandle | undefined;
  private path: string | undefined;
  private closing: Promise<void> | undefined;
  private closed = false;
  private readonly directory: string;
  private readonly account: (currentBytes: number, deltaBytes: number) => void;
  private readonly release: () => void;
  private sizeBytes = 0;

  constructor(
    directory: string,
    account: (currentBytes: number, deltaBytes: number) => void,
    release: () => void,
  ) {
    this.directory = directory;
    this.account = account;
    this.release = release;
  }

  get endOffsetBytes() {
    return this.sizeBytes;
  }

  async append(bytes: Buffer) {
    const offsetBytes = this.sizeBytes;
    this.account(offsetBytes, bytes.length);
    this.sizeBytes += bytes.length;
    try {
      return await this.write(bytes, offsetBytes);
    } catch (error) {
      if (
        error instanceof Error &&
        'code' in error &&
        (error.code === 'ENOSPC' || error.code === 'EDQUOT' || error.code === 'EFBIG')
      )
        throw capacityError(error);
      throw error;
    }
  }

  private async write(bytes: Buffer, offsetBytes: number) {
    if (!this.file) {
      const path = join(this.directory, `boj-window-${randomUUID()}`);
      this.file = await open(path, 'wx+', 0o600);
      this.path = path;
      await this.unlinkPath();
    }
    const file = this.file;
    let written = 0;
    while (written < bytes.length) {
      const { bytesWritten } = await file.write(
        bytes,
        written,
        bytes.length - written,
        offsetBytes + written,
      );
      if (!bytesWritten) throw new Error('Writing the observation fragment made no progress.');
      written += bytesWritten;
    }
    return { file, offsetBytes, sizeBytes: bytes.length };
  }

  async rollback(offsetBytes: number) {
    if (this.sizeBytes === offsetBytes) return;
    if (this.path) throw new Error('The observation spool could not be unlinked.');
    await this.file?.truncate(offsetBytes);
    this.account(this.sizeBytes, offsetBytes - this.sizeBytes);
    this.sizeBytes = offsetBytes;
  }

  private async unlinkPath() {
    if (!this.path) return;
    try {
      await unlink(this.path);
    } catch (error) {
      if (!(error instanceof Error) || !('code' in error) || error.code !== 'ENOENT') throw error;
    }
    this.path = undefined;
  }

  async close() {
    if (this.closed) return;
    this.closing ??= this.finishClose();
    try {
      await this.closing;
    } finally {
      this.closing = undefined;
    }
  }

  private async finishClose() {
    await this.unlinkPath();
    await this.file?.close();
    this.account(this.sizeBytes, -this.sizeBytes);
    this.release();
    this.closed = true;
  }
}

/** Append a tentative fragment. The caller publishes it only when the page commits. */
export async function storeFragment(spool: ObservationSpool, points: Points) {
  const first = points[0];
  const last = points.at(-1);
  if (!first || !last) return;
  const span = await spool.append(Buffer.from(JSON.stringify(points)));
  return {
    ...span,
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
  const bytes = Buffer.alloc(fragment.sizeBytes);
  let read = 0;
  while (read < bytes.length) {
    signal.throwIfAborted();
    const { bytesRead } = await fragment.file.read(
      bytes,
      read,
      bytes.length - read,
      fragment.offsetBytes + read,
    );
    if (!bytesRead) throw new Error('The observation fragment ended early.');
    read += bytesRead;
  }
  signal.throwIfAborted();
  return fragmentSchema.parse(JSON.parse(bytes.toString('utf8')));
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
