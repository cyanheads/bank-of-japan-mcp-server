/** Build BOJ requests and exact per-series trim bounds for a roster page. */
import { serializationError } from '@cyanheads/mcp-ts-core/errors';
import type { SeriesMetadata } from './boj-catalog-model.js';
import {
  type BranchFrequency,
  dateWindow,
  type NativeFrequency,
  recordedPeriod,
} from './boj-period.js';

export type LayerRequest = {
  layer: readonly (number | '*')[];
  frequency: BranchFrequency;
};

export type PlannedSeries = {
  metadata: SeriesMetadata;
  frequency: NativeFrequency;
  /** Caller window in native periods. Exported observations are trimmed to it. */
  startPeriod: string | undefined;
  endPeriod: string | undefined;
  /** The window clipped to the catalog's recorded range, where an omitted series is unexplained. */
  first: string;
  last: string;
  recordedStart: string | null;
  recordedEnd: string | null;
};

export type ObservationRequest = {
  db: string;
  rows: PlannedSeries[];
  frequency: NativeFrequency;
  branch?: LayerRequest;
  startDate?: string;
  endDate?: string;
  trimStart?: string;
  trimEnd?: string;
  position?: number;
  seen: Set<string>;
  exact?: boolean;
};

/** Preserve source order while grouping requests by database and exact native frequency. */
export function planObservations(
  roster: SeriesMetadata[],
  start: string | undefined,
  end: string | undefined,
  branch?: LayerRequest,
) {
  const groups = new Map<string, ObservationRequest>();
  const rows = roster.map((metadata): PlannedSeries => {
    // Catalog normalization validates native frequency before publishing the generation.
    const frequency = metadata.frequency as NativeFrequency;
    const window = dateWindow(frequency, start, end);
    const startBound = recordedPeriod(metadata.start, frequency);
    const endBound = recordedPeriod(metadata.end, frequency);
    for (const bound of [startBound, endBound]) {
      if (bound.status === 'invalid') {
        throw serializationError('The BOJ catalog contains an invalid recorded period.', {
          cause: bound.cause,
        });
      }
    }
    const { period: recordedStart } = startBound;
    const { period: recordedEnd } = endBound;
    const { startPeriod, endPeriod } = window;
    const lower = startPeriod ?? '';
    const upper = endPeriod ?? '~';
    const first = recordedStart !== null && recordedStart > lower ? recordedStart : lower;
    const last = recordedEnd !== null && recordedEnd < upper ? recordedEnd : upper;
    const row = {
      metadata,
      frequency,
      startPeriod,
      endPeriod,
      first,
      last,
      recordedStart,
      recordedEnd,
    };
    // The daily catalog's recorded end can trail BOJ, so only its recorded start skips a request.
    if (!branch && endPeriod && recordedStart && endPeriod < recordedStart) return row;
    const key = branch ? metadata.db : `${metadata.db}/${frequency}`;
    let group = groups.get(key);
    if (!group) {
      group = {
        db: metadata.db,
        frequency,
        rows: [],
        ...(branch && { branch }),
        ...(window.startDate && { startDate: window.startDate }),
        ...(window.endDate && { endDate: window.endDate }),
        seen: new Set(),
      };
      groups.set(key, group);
    }
    group.rows.push(row);
    return row;
  });

  // A whole D series can exceed 60,000 slots only across more than 164 years.
  const requests = [...groups.values()].flatMap((group) => {
    if (group.frequency !== 'D') return group;
    const first = Math.min(...group.rows.map(({ first }) => Number(first.slice(0, 4)) || 1850));
    const last = Math.max(...group.rows.map(({ last }) => Number(last.slice(0, 4)) || 2050));
    if (last - first < 164) return group;
    const split = first + 100;
    return [
      {
        ...group,
        endDate: `${split - 1}12`,
        trimEnd: `${split - 1}-12-31`,
        seen: new Set<string>(),
      },
      { ...group, startDate: `${split}01`, trimStart: `${split}-01-01`, seen: new Set<string>() },
    ];
  });
  return { rows, requests };
}
