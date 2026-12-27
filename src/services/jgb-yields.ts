/**
 * @fileoverview Ministry of Finance daily yield curves, merged across the monthly rollover.
 * @module services/jgb-yields
 */
import type { Context } from '@cyanheads/mcp-ts-core';
import { McpError, serviceUnavailable } from '@cyanheads/mcp-ts-core/errors';
import { BoundedCache, fetchWithTimeout, withRetry } from '@cyanheads/mcp-ts-core/utils';
import { fingerprint } from './boj-pagination.js';
import { parsePeriod } from './boj-period.js';

/** Published residual maturities in years. The order of the feeds' columns is checked on every load. */
export const JGB_MATURITIES = [
  '1Y',
  '2Y',
  '3Y',
  '4Y',
  '5Y',
  '6Y',
  '7Y',
  '8Y',
  '9Y',
  '10Y',
  '15Y',
  '20Y',
  '25Y',
  '30Y',
  '40Y',
] as const;
/** Historical and current Ministry of Finance files, in precedence order. */
export const JGB_SOURCES = [
  'https://www.mof.go.jp/english/policy/jgbs/reference/interest_rate/historical/jgbcme_all.csv',
  'https://www.mof.go.jp/english/policy/jgbs/reference/interest_rate/jgbcme.csv',
] as const;

type Quote = { date: string; rates: Record<(typeof JGB_MATURITIES)[number], number | null> };
type Snapshot = { days: Quote[]; revision: string };

const curves = new BoundedCache<Snapshot>({
  name: 'mof-jgb-yields',
  maxBytes: 16 * 1024 * 1024,
  ttlMs: 15 * 60_000,
});

function unavailable(cause?: unknown) {
  return serviceUnavailable(
    'Could not read a complete daily yield curve from the Ministry of Finance. Retry the request.',
    { reason: 'jgb_unavailable', retryable: true },
    { cause },
  );
}

/** Only the numeric data block is ASCII. The current file ends in a blank row and a CP932 note. */
function readCurves(text: string) {
  const [title, header, ...lines] = text.split(/\r?\n/);
  if (
    !title?.startsWith('Interest Rate') ||
    !title.includes('(Unit : %)') ||
    header !== `Date,${JGB_MATURITIES.join(',')}`
  )
    throw unavailable();
  const rows: Quote[] = [];
  let footer = false;
  for (const line of lines) {
    if (/^,*$/.test(line)) {
      footer = true;
      continue;
    }
    if (footer && /^"\s*[^\d]/.test(line)) continue;
    const [raw, ...fields] = line.split(',');
    const date = raw?.match(/^(\d{4})\/(\d{1,2})\/(\d{1,2})$/);
    if (footer || !date || fields.length !== JGB_MATURITIES.length) throw unavailable();
    let day: string;
    try {
      day = parsePeriod(`${date[1]}${date[2]?.padStart(2, '0')}${date[3]?.padStart(2, '0')}`, 'D');
    } catch (error) {
      if (error instanceof RangeError) throw unavailable(error);
      throw error;
    }
    const prior = rows.at(-1);
    if (prior && day <= prior.date) throw unavailable();
    const rates: Quote['rates'] = Object.create(null);
    for (const [index, maturity] of JGB_MATURITIES.entries()) {
      const field = fields[index];
      if (field === '-') {
        rates[maturity] = null;
        continue;
      }
      if (!field || !/^-?\d+(?:\.\d+)?$/.test(field)) throw unavailable();
      const rate = Number(field);
      if (!Number.isFinite(rate)) throw unavailable();
      rates[maturity] = rate;
    }
    rows.push({ date: day, rates });
  }
  const first = rows[0],
    last = rows.at(-1);
  if (!first || !last) throw unavailable();
  return { rows, first: first.date, last: last.date };
}

/** A shared load publishes the files together so cached months cannot get out of step. */
export function jgbYields(ctx: Context) {
  return curves.getOrLoad(
    'daily',
    async (signal) => {
      const deadline = AbortSignal.any([signal, AbortSignal.timeout(25_000)]);
      async function read(url: string) {
        let text: string;
        try {
          text = await withRetry(
            async ({ signal, remainingMs }) => {
              const response = await fetchWithTimeout(url, Math.min(10_000, remainingMs), ctx, {
                signal,
              });
              return response.text();
            },
            {
              operation: 'MOF daily yields',
              signal: deadline,
              maxRetries: 1,
              maxDelayMs: 3000,
            },
          );
        } catch (error) {
          signal.throwIfAborted();
          if (error instanceof McpError || deadline.aborted) throw unavailable(error);
          throw error;
        }
        return readCurves(text);
      }
      // Read the rolling file first so a rollover during the second fetch can only create overlap.
      const current = await read(JGB_SOURCES[1]);
      const historical = await read(JGB_SOURCES[0]);
      // MOF can publish the next monthly file before appending the previous month to history.
      const nextMonth = new Date(`${historical.last.slice(0, 7)}-01T00:00Z`);
      nextMonth.setUTCMonth(nextMonth.getUTCMonth() + 1);
      if (current.first.slice(0, 7) > nextMonth.toISOString().slice(0, 7)) throw unavailable();
      const byDate = new Map(historical.rows.map((row) => [row.date, row]));
      for (const row of current.rows) byDate.set(row.date, row);
      const days = [...byDate.values()].sort((a, b) => a.date.localeCompare(b.date));
      return { days, revision: fingerprint(days) };
    },
    { signal: ctx.signal },
  );
}
