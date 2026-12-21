/**
 * @fileoverview Resolve Tankan survey dimensions and retrieve their native-frequency observations.
 * @module mcp-server/tools/definitions/boj-get-tankan
 */
import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode, validationError } from '@cyanheads/mcp-ts-core/errors';
import type { TankanUnavailable } from '@/services/boj-catalog.js';
import { qualifiedCode } from '@/services/boj-catalog-model.js';
import { runBojObservations } from '@/services/boj-observations.js';
import { observationCapacityRecovery } from '@/services/boj-observations-spool.js';
import { getCatalog } from '@/services/boj-runtime.js';
import {
  decodeTankan,
  TANKAN_REFERENCE,
  type TankanDimension,
} from '@/services/boj-tankan-codebook.js';
import {
  observationFields,
  observationOutput,
  observationSeries,
} from '../boj-observation-schemas.js';
import { optionalText } from '../boj-schemas.js';

const CANDIDATE_LIMIT = 5;
const aliases: Partial<Record<TankanDimension, Record<string, string>>> = {
  size: { large: '1', medium: '2', small: '3', all: '0' },
  series_type: {
    di: 'G',
    level: 'A',
    'yen level': 'A',
    'reporting companies': 'B',
    'year-on-year change': 'C',
    'revision rate': '2',
    'answer shares': 'F',
  },
  aggregation: { simple: 'F', 'simple aggregate': 'F', 'population estimate': 'G' },
  frequency: {
    q: 'CQ',
    quarterly: 'CQ',
    'fiscal half': 'FH',
    'fiscal year': 'FY',
    'semiannual(sep)': 'FH',
    'annual(mar)': 'FY',
  },
  horizon: { actual: '0', march: '5', june: '4', september: '3', december: '2' },
  industry: { manufacturers: '1000', nonmanufacturers: '2000', nonmanufacturing: '2000' },
};
function selector(dimension: TankanDimension, input: string) {
  const key = input.trim().toLowerCase();
  const shortcuts = aliases[dimension];
  const shortcut = shortcuts && Object.hasOwn(shortcuts, key) ? shortcuts[key] : undefined;
  if (shortcut !== undefined) return shortcut;
  const entries = TANKAN_REFERENCE.filter((entry) => entry.dimension === dimension);
  const exact = entries.filter(
    ({ code, label }) => code.toLowerCase() === key || label.toLowerCase() === key,
  );
  // The same label can denote one code across several groups, or distinct codes.
  const first = exact[0];
  if (first && exact.every((entry) => entry.code === first.code)) return first.code;
  const matches = key ? entries.filter(({ label }) => label.toLowerCase().includes(key)) : [];
  const candidates = matches.slice(0, CANDIDATE_LIMIT).map(({ code, label, group }) => ({
    code,
    label,
    ...(group && { group }),
  }));
  const suggestions = candidates.map(
    ({ code, label, group }) => `${code} ${label}${group ? ` (${group})` : ''}`,
  );
  const summary = candidates.length
    ? ` Matching labels (${candidates.length} of ${matches.length}): ${suggestions.join('; ')}.`
    : '';
  throw validationError(
    `Tankan ${dimension} ${JSON.stringify(input)} does not identify a single code.${summary}`,
    {
      reason: 'invalid_tankan_dimension',
      dimension,
      value: input,
      candidates,
      total_candidates: matches.length,
      recovery: {
        hint: `Use boj_list_reference with topic tankan_codes and dimension ${dimension} to find a published code.`,
      },
    },
  );
}
const component = z
  .object({
    code: z.string().describe('BOJ positional component.'),
    label: z.string().optional().describe('Published meaning when known.'),
  })
  .describe('Tankan dimension code and meaning.');
const decoded = z
  .object({
    aggregation: component,
    industry: component,
    item: component,
    series_type: component,
    frequency: component,
    horizon: component,
    size: component,
    detail_item: component,
  })
  .describe('Decoded BOJ Tankan series code.');

function tankanRecovery(
  unavailable: readonly TankanUnavailable[],
  selection: { aggregation: string; frequency: string; includeDiscontinued: boolean },
) {
  const discontinued =
    !selection.includeDiscontinued &&
    unavailable.some(({ discontinuedFrequencies }) => discontinuedFrequencies.length > 0);
  const aggregations = unavailable[0]?.availableAggregations.filter((aggregation) =>
    unavailable.every(({ availableAggregations }) => availableAggregations.includes(aggregation)),
  );
  if (aggregations?.length)
    return `Set aggregation to ${aggregations.join(' or ')} to use the requested frequency and series type.`;
  const needsTuple = unavailable.some(({ availableCombinations }) =>
    availableCombinations.some(
      ({ aggregation, frequency }) =>
        aggregation !== selection.aggregation || frequency !== selection.frequency,
    ),
  );
  if (needsTuple) {
    return discontinued
      ? 'Choose a tuple from availableCombinations for each unavailable combination, or use include_discontinued with a listed discontinued frequency.'
      : 'Choose an aggregation, frequency, and series_type tuple from availableCombinations for each unavailable combination.';
  }
  const alternatives = new Set(
    unavailable.flatMap(({ availableSeriesTypes }) => availableSeriesTypes),
  );
  if (discontinued && alternatives.size)
    return 'Check each unavailable combination for discontinuedFrequencies to use with include_discontinued: true or availableSeriesTypes to use as series_type.';
  if (discontinued)
    return 'Set include_discontinued to true and use a frequency listed in discontinuedFrequencies for the combination.';
  if (!alternatives.size) return;
  if (
    unavailable.every(
      ({ availableSeriesTypes }) => availableSeriesTypes.length === alternatives.size,
    )
  )
    return `Set series_type to one of the availableSeriesTypes: ${[...alternatives].join(', ')}.`;
  return `Choose a series_type from availableSeriesTypes for each unavailable combination: ${[...alternatives].join(', ')}.`;
}

export const bojGetTankan = tool('boj_get_tankan', {
  description:
    'Retrieve Tankan survey observations by item, industry, enterprise size and horizon. Defaults to four headline business conditions DIs for large manufacturers and nonmanufacturers. Browse published codes with boj_list_reference and topic tankan_codes.',
  annotations: { readOnlyHint: true, idempotentHint: false, openWorldHint: true },
  input: z.object({
    ...observationFields('boj_get_tankan'),
    item: optionalText(
      'Survey item code or published label. Defaults to business conditions (601).',
    ),
    industries: z
      .array(z.string().describe('Industry code or label.'))
      .min(1)
      .default(['1000', '2000'])
      .describe('Industries to include; defaults to manufacturing and nonmanufacturing.'),
    sizes: z
      .array(z.string().describe('Size code or label.'))
      .min(1)
      .default(['1'])
      .describe('Enterprise sizes: all, large, medium, small, or their BOJ codes.'),
    horizons: z
      .array(z.string().describe('Actual/forecast code or label.'))
      .min(1)
      .default(['0', '1'])
      .describe(
        'Actual or forecast variants. Defaults to actual (0) and forecast (1). Select a forecast month code for annual projections from boj_list_reference with topic tankan_codes.',
      ),
    series_type: optionalText(
      'Series type, e.g. DI, level, or a published code. Defaults to G (DI).',
    ),
    frequency: optionalText(
      'Quarterly (Q or CQ), fiscal half (FH or SEMIANNUAL(SEP)), or fiscal year (FY or ANNUAL(MAR)). Defaults to Q.',
    ),
    aggregation: optionalText('Simple aggregate (F, default) or population estimate (G).'),
    detail_item: optionalText('Three-digit detail item code, default 000.'),
    include_discontinued: z
      .boolean()
      .default(false)
      .describe('Include series marked discontinued.'),
  }),
  output: observationOutput.extend({
    unavailable: z
      .array(
        z
          .object({
            industry: z.string().describe('Requested industry code.'),
            size: z.string().describe('Requested size code.'),
            horizon: z.string().describe('Requested actual or forecast code.'),
            availableAggregations: z
              .array(z.string().describe('Aggregation code.'))
              .describe('Other aggregations at the requested frequency and type.'),
            availableCombinations: z
              .array(
                z
                  .object({
                    aggregation: z.string().describe('Aggregation code.'),
                    frequency: z.string().describe('Native frequency.'),
                    series_type: z.string().describe('Series type code.'),
                  })
                  .describe('Selectable combination.'),
              )
              .describe('Published combinations allowed by the discontinued policy.'),
            availableFrequencies: z
              .array(z.string().describe('Native frequency.'))
              .describe('Available frequencies with other dimensions fixed.'),
            discontinuedFrequencies: z
              .array(z.string().describe('Native frequency.'))
              .describe('Frequencies where the requested type exists only as discontinued.'),
            availableSeriesTypes: z
              .array(z.string().describe('Series type code.'))
              .describe(
                'Types at the requested aggregation and frequency allowed by the discontinued policy.',
              ),
          })
          .describe('Unavailable Tankan combination.'),
      )
      .optional()
      .describe('Requested Tankan combinations absent at the selected frequency.'),
    series: z
      .array(
        observationSeries
          .extend({ dimensions: decoded })
          .describe('One Tankan series with decoded survey dimensions and observations.'),
      )
      .optional()
      .describe('Selected survey series with dimension labels and their observations.'),
  }),
  errors: [
    {
      reason: 'cursor_expired',
      thrownBy: 'service',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The catalog revision changed or the observation window expired.',
      recovery: 'Repeat the original call without a cursor.',
    },
    {
      reason: 'cursor_mismatch',
      thrownBy: 'service',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The cursor is invalid for this traversal.',
      recovery: 'Repeat the original observation call without a cursor.',
    },
    {
      reason: 'invalid_period',
      thrownBy: 'service',
      code: JsonRpcErrorCode.ValidationError,
      when: 'A date bound is invalid or the window is reversed.',
      recovery: 'Use YYYY, YYYY-Hn, YYYY-Qn, YYYY-MM, or YYYY-MM-DD with start on or before end.',
    },
    {
      reason: 'observation_workspace_busy',
      thrownBy: 'service',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: 'The workspace is full or the window is being collected.',
      recovery: 'Retry the same request after active windows finish.',
    },
    {
      reason: 'observation_workspace_capacity',
      thrownBy: 'service',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: 'Collecting the observation window would exceed available temporary storage.',
      recovery: observationCapacityRecovery,
    },
    {
      reason: 'canvas_not_found',
      thrownBy: 'service',
      code: JsonRpcErrorCode.NotFound,
      when: 'The canvas has expired or does not exist.',
      recovery: 'Verify the canvas ID or repeat the original call to stage a fresh window.',
    },
    {
      reason: 'invalid_tankan_dimension',
      thrownBy: 'service',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The dimension value is unknown or names multiple codes.',
      recovery:
        'Use boj_list_reference with topic tankan_codes and the named dimension to find a code.',
    },
  ],
  async handler(input, ctx) {
    const dim = {
      item: selector('item', input.item ?? '601'),
      industries: [...new Set(input.industries.map((v) => selector('industry', v)))],
      sizes: [...new Set(input.sizes.map((v) => selector('size', v)))],
      horizons: [...new Set(input.horizons.map((v) => selector('horizon', v)))],
      seriesType: selector('series_type', input.series_type ?? 'G'),
      aggregation: selector('aggregation', input.aggregation ?? 'F'),
      frequency: selector('frequency', input.frequency ?? 'CQ'),
      detailItem: selector('detail_item', input.detail_item ?? '000'),
      includeDiscontinued: input.include_discontinued,
    };
    if (dim.frequency === 'CQ') dim.frequency = 'Q';
    const result = await runBojObservations(
      'boj_get_tankan',
      dim,
      input,
      async (offset, limit, signal) => {
        const roster = await getCatalog().selectTankan(dim, signal);
        if (roster.status !== 'ready') return roster;
        return {
          rows: roster.rows.slice(offset, offset + limit),
          total: roster.rows.length,
          generation: roster.generation,
          stale: roster.stale,
          unavailable: roster.unavailable,
          deferred_codes: roster.rows.slice(offset + limit).map((r) => qualifiedCode(r.db, r.code)),
        };
      },
      ctx,
    );
    if (!('series' in result)) return result;
    const hint =
      result.series_total === 0 && !result.hint && result.unavailable
        ? tankanRecovery(result.unavailable, dim)
        : undefined;
    return {
      ...result,
      ...(hint && { hint }),
      series: result.series.map((r) => ({ ...r, dimensions: decodeTankan(r.code) })),
    };
  },
  format: (result) => [{ type: 'text', text: JSON.stringify(result) }],
});
