/**
 * @fileoverview Daily Japanese government bond yields and complete windows for SQL.
 * @module mcp-server/tools/definitions/boj-get-jgb-yields
 */
import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { type BojCanvasRow, checkBojCanvas, stageBojWindow } from '@/services/boj-canvas.js';
import { MOF_ATTRIBUTION } from '@/services/boj-databases.js';
import {
  checkGeneration,
  fingerprint,
  nextPosition,
  readPosition,
} from '@/services/boj-pagination.js';
import { dateWindow } from '@/services/boj-period.js';
import { JGB_MATURITIES, JGB_SOURCES, jgbYields } from '@/services/jgb-yields.js';
import { omitEmptyList } from '../boj-empty-selection.js';
import {
  observationOutput,
  observationSeries,
  observationWindowFields,
} from '../boj-observation-schemas.js';
import { optionalText, pageNotice } from '../boj-schemas.js';

const maturity = z
  .preprocess((value) => {
    if (typeof value !== 'string') return value;
    const text = value.normalize('NFKC').trim();
    const match = /^(\d{1,2})(?:\s*(?:-\s*)?(?:y|yrs?|years?|年))?$/i.exec(text);
    return match ? `${Number(match[1])}Y` : text;
  }, z.enum(JGB_MATURITIES))
  .describe('Residual maturity, such as 2Y or 10Y.');
const seriesSchema = observationSeries
  .pick({ observations: true, window_count: true, null_count: true, returned_count: true })
  .extend({
    db: z.literal('MOF').describe('Ministry of Finance source.'),
    code: z.enum(JGB_MATURITIES).describe('Maturity code for the staged table.'),
    frequency: z.literal('D').describe('Published on trading days.'),
    name: z.string().describe('Yield series name.'),
    unit: z.literal('%').describe('Yield in percent.'),
  })
  .describe('One maturity with the requested slice and complete window counts.');

/** Return Ministry of Finance observations without looking up a BOJ catalog. */
export const bojGetJgbYields = tool('boj_get_jgb_yields', {
  description:
    'Get Japanese government bond yields from the Ministry of Finance. Select one or more maturities to compare daily rates or stage a yield curve alongside BOJ data. On overflow, use the staged table or follow next_cursor for earlier inline slices when staging is unavailable.',
  annotations: { readOnlyHint: true, idempotentHint: false, openWorldHint: true },
  input: z.object({
    maturities: z
      .preprocess(omitEmptyList, z.array(maturity).min(1).default(['10Y']))
      .describe(
        'Maturities in years, in output order. Defaults to 10Y. Repeated maturities appear once.',
      ),
    ...observationWindowFields,
    cursor: optionalText(
      'Earlier inline slice. Pass next_cursor with the same selection, dates, limit and staging options.',
    ),
  }),
  output: observationOutput
    .pick({ requested_limit: true, applied_limit: true, staged: true, canvas_hint: true })
    .extend({
      series: z
        .array(seriesSchema)
        .describe('Requested maturities in order, including empty windows.'),
      sources: z
        .array(z.string().describe('Official source CSV URL.'))
        .describe(
          'Historical and current files. Current quotes take precedence on overlapping dates.',
        ),
      attribution: z.string().describe('Ministry of Finance credit and processing notice.'),
      truncated: z
        .boolean()
        .describe('Earlier observations are available inline or in the staged table.'),
      next_cursor: z
        .string()
        .nullable()
        .describe('Earlier inline slice, or null when complete or staged.'),
    }),
  enrichment: pageNotice,
  errors: [
    {
      reason: 'invalid_period',
      thrownBy: 'service',
      code: JsonRpcErrorCode.ValidationError,
      when: 'A bound is invalid or reversed.',
      recovery: 'Use valid inclusive dates between 1850 and 2050, earliest first.',
    },
    {
      reason: 'invalid_cursor',
      thrownBy: 'service',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The cursor is invalid or the inputs changed.',
      recovery: 'Restart without a cursor and repeat the same inputs.',
    },
    {
      reason: 'cursor_expired',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The Ministry of Finance yields have changed.',
      recovery: 'Restart the yield selection without a cursor.',
    },
    {
      reason: 'jgb_unavailable',
      thrownBy: 'service',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: 'A yield file is unavailable or invalid.',
      recovery: 'Retry once both Ministry of Finance files are available.',
      retryable: true,
    },
    {
      reason: 'canvas_not_found',
      thrownBy: 'service',
      code: JsonRpcErrorCode.NotFound,
      when: 'The canvas expired or does not exist.',
      recovery: 'Check canvas_id or repeat without canvas_id and with stage: true.',
    },
  ],
  async handler(input, ctx) {
    const maturities = [...new Set(input.maturities)];
    const { startPeriod, endPeriod } = dateWindow('D', input.start_date, input.end_date);
    const requested = input.limit ?? 25;
    const applied = Math.min(1000, requested);
    if (applied < requested)
      ctx.enrich.notice(`Requested ${requested} observations per maturity. Applied ${applied}.`);
    const selection = fingerprint([
      'jgb',
      maturities,
      startPeriod,
      endPeriod,
      !!input.include_nulls,
      applied,
      !!input.stage,
      input.canvas_id,
      ctx.tenantId,
    ]);
    const { generation, offset } = readPosition(input.cursor, selection);
    if (input.canvas_id) await checkBojCanvas(input.canvas_id, ctx);
    const { days, revision } = await jgbYields(ctx);
    checkGeneration(generation, revision, () =>
      ctx.fail('cursor_expired', 'The Ministry of Finance yield curve has changed.'),
    );
    const window = days.filter(
      ({ date }) => (!startPeriod || date >= startPeriod) && (!endPeriod || date <= endPeriod),
    );
    const selected = maturities.map(
      (code) =>
        ({
          db: 'MOF',
          code,
          name: `${code.slice(0, -1)}-year JGB yield`,
          frequency: 'D',
          unit: '%',
        }) as const,
    );
    // Count from the newest visible quote, keeping the original window in staging order.
    const newestFirst = window.toReversed();
    let longest = 0;
    const series = selected.map((identity) => {
      const observations = [];
      let nulls = 0;
      let visible = 0;
      for (const { date, rates } of newestFirst) {
        const value = rates[identity.code];
        if (value === null) {
          nulls++;
          if (!input.include_nulls) continue;
        }
        if (visible >= offset && visible < offset + applied) observations.push({ date, value });
        visible++;
      }
      longest = Math.max(longest, visible);
      return {
        ...identity,
        window_count: window.length,
        null_count: nulls,
        returned_count: observations.length,
        observations: observations.reverse(),
      };
    });
    if (input.cursor && (offset === 0 || offset >= longest || offset % applied !== 0))
      throw ctx.fail('invalid_cursor', 'The cursor is outside this yield window.');
    const truncated = longest > offset + applied;
    const explicit = input.stage || input.canvas_id !== undefined;
    function* rows(): Generator<BojCanvasRow> {
      for (const identity of selected)
        for (const { date, rates } of window) {
          ctx.signal.throwIfAborted();
          yield { ...identity, period: date, value: rates[identity.code] };
        }
    }
    const staging =
      offset === 0 && (explicit || truncated)
        ? await stageBojWindow(
            {
              ...(input.canvas_id && { canvasId: input.canvas_id }),
              rows: rows(),
              series: series.map(
                ({ db, code, name, frequency, unit, window_count, null_count }) => ({
                  db,
                  code,
                  name,
                  frequency,
                  unit,
                  row_count: window_count,
                  null_count,
                  recorded_start: days[0]?.date ?? null,
                  recorded_end: days.at(-1)?.date ?? null,
                  staged_start: window[0]?.date ?? null,
                  staged_end: window.at(-1)?.date ?? null,
                  last_update: null,
                }),
              ),
            },
            ctx,
          )
        : undefined;
    return {
      series,
      sources: [...JGB_SOURCES],
      attribution: MOF_ATTRIBUTION,
      requested_limit: requested,
      applied_limit: applied,
      truncated,
      next_cursor:
        staging?.status === 'staged'
          ? null
          : nextPosition(selection, revision, offset + applied, longest),
      ...(staging?.status === 'staged' && { staged: staging.handle }),
      ...(staging?.status === 'unavailable' && explicit && { canvas_hint: staging.hint }),
    };
  },
  format: (result) => [{ type: 'text', text: JSON.stringify(result) }],
});
