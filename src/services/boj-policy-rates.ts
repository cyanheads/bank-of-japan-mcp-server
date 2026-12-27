/**
 * @fileoverview Realized overnight rate summaries and effective changes to the basic discount and loan rate.
 * @module services/boj-policy-rates
 */

import { serializationError, serviceUnavailable } from '@cyanheads/mcp-ts-core/errors';
import { qualifiedCode } from './boj-catalog-model.js';
import { dataCodePage } from './boj-client.js';
import { currentPolicy } from './boj-current-policy.js';
import { checkGeneration, fingerprint, nextPosition, readPosition } from './boj-pagination.js';
import type { NativeFrequency } from './boj-period.js';

export const POLICY_SERIES = [
  {
    db: 'FM01',
    code: 'STRDCLUCON',
    frequency: 'D',
    name: 'Uncollateralized overnight call rate, daily average',
  },
  {
    db: 'FM01',
    code: 'STRDCLUCONH',
    frequency: 'D',
    name: 'Uncollateralized overnight call rate, daily high',
  },
  {
    db: 'FM01',
    code: 'STRDCLUCONL',
    frequency: 'D',
    name: 'Uncollateralized overnight call rate, daily low',
  },
  {
    db: 'FM02',
    code: 'STRACLUCON',
    frequency: 'M',
    name: 'Uncollateralized overnight call rate, monthly average',
  },
  { db: 'IR01', code: 'MADR1Z@D', frequency: 'D', name: 'Basic discount rate and basic loan rate' },
] as const;

async function loadRates(
  db: string,
  codes: string[],
  frequency: NativeFrequency,
  signal: AbortSignal,
  startDate?: string,
  endDate?: string,
) {
  let position: number | null = 1;
  const series: Awaited<ReturnType<typeof dataCodePage>>['series'][number][] = [];
  do {
    const page = await dataCodePage(
      { db, codes, frequency, startDate, endDate, startPosition: position },
      signal,
    );
    const nextIndex = series.length + page.series.length;
    if (
      page.series.some((row, index) => row.code !== codes[series.length + index]) ||
      (page.nextPosition === null
        ? nextIndex !== codes.length
        : page.nextPosition !== nextIndex + 1 || page.nextPosition <= position)
    ) {
      throw serializationError(
        'BOJ returned inconsistent policy rate identities or pagination. Retry the request.',
        { reason: 'invalid_upstream_response' },
      );
    }
    series.push(...page.series);
    position = page.nextPosition;
  } while (position !== null);
  return series;
}

async function latestRates(
  db: string,
  frequency: NativeFrequency,
  signal: AbortSignal,
  startDate: string,
) {
  const codes = POLICY_SERIES.filter((row) => row.db === db).map((row) => row.code);
  const recent = await loadRates(db, codes, frequency, signal, startDate);
  if (recent.every((s) => s.observations.some((p) => p.value !== null))) return recent;
  return loadRates(db, codes, frequency, signal);
}

/** The first recorded rate establishes a baseline; each subsequent change is dated from its first differing observation. */
async function rateHistory(limit: number, cursor: string | undefined, signal: AbortSignal) {
  const selection = fingerprint(['policy_rates', limit]);
  const position = readPosition(cursor, selection);
  const now = new Date();
  const recent = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 3, 1))
    .toISOString()
    .slice(0, 7)
    .replace('-', '');
  const daily = await latestRates('FM01', 'D', signal, recent);
  const monthly = await latestRates('FM02', 'M', signal, recent);
  // Even a fully calendar-filled 160-year window fits the 60,000-point BOJ response limit.
  const [early] = await loadRates('IR01', ['MADR1Z@D'], 'D', signal, '185001', '200912');
  const [late] = await loadRates('IR01', ['MADR1Z@D'], 'D', signal, '201001', '205012');
  if (!early || !late)
    throw serviceUnavailable('BOJ omitted the basic discount and loan rate. Retry the request.');
  const lastEarly = early.observations.at(-1),
    firstLate = late.observations[0];
  if (
    (early.lastUpdate && late.lastUpdate && early.lastUpdate !== late.lastUpdate) ||
    (lastEarly && firstLate && lastEarly.period >= firstLate.period)
  ) {
    throw serializationError(
      'The basic rate changed between history windows or the dates overlap. Retry the request.',
      { reason: 'invalid_upstream_response' },
    );
  }
  const basic = {
    ...late,
    lastUpdate: late.lastUpdate || early.lastUpdate,
    observations: [...early.observations, ...late.observations],
  };
  const rates = [...daily, ...monthly, basic].map((s) => {
    const point = s.observations.findLast((p) => p.value !== null);
    const db = POLICY_SERIES.find((id) => id.code === s.code)?.db;
    if (!db)
      throw serviceUnavailable('BOJ returned an unexpected policy rate series. Retry the request.');
    return {
      db,
      code: s.code,
      qualified_code: qualifiedCode(db, s.code),
      name: s.name,
      frequency: s.frequency,
      unit: s.unit,
      date: point?.period ?? null,
      value: point?.value ?? null,
      last_update: s.lastUpdate,
    };
  });
  const generation = fingerprint(rates.map((r) => [r.code, r.last_update, r.date, r.value]));
  checkGeneration(position.generation, generation);
  let baseline: { date: string; value: number } | null = null;
  let previous: number | null = null;
  const changes: { date: string; value: number }[] = [];
  for (const p of basic.observations) {
    if (p.value === null) continue;
    if (baseline === null) baseline = { date: p.period, value: p.value };
    else if (p.value !== previous) changes.push({ date: p.period, value: p.value });
    previous = p.value;
  }
  changes.reverse();
  const events = changes.slice(position.offset, position.offset + limit);
  const next = nextPosition(selection, generation, position.offset + events.length, changes.length);
  return {
    rates,
    baseline,
    changes: events,
    total: changes.length,
    has_more: next !== null,
    next_cursor: next,
  };
}

/** Leave two seconds of a minute for delivery without cutting short the rate exports. */
export async function getPolicyRates(
  limit: number,
  cursor: string | undefined,
  caller: AbortSignal,
) {
  const deadlineMs = performance.now() + 58_000;
  const rates = await rateHistory(limit, cursor, caller);
  return { ...rates, ...(await currentPolicy(caller, deadlineMs - performance.now())) };
}
