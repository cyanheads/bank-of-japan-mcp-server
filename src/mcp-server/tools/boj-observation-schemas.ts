/** Shared observation request and result schemas for series retrieval and Tankan. */
import { z } from '@cyanheads/mcp-ts-core';
import { CanvasIdSchema } from '@cyanheads/mcp-ts-core/canvas';
import { SERIES_LIMITS } from '@/services/boj-observations.js';
import {
  attributionSchema,
  optionalText,
  qualifiedSeriesSchema,
  staleSchema,
} from './boj-schemas.js';

/** Common date, count, continuation and staging options, stating the tool's own series_limit. */
export function observationFields(toolName: keyof typeof SERIES_LIMITS) {
  const series = SERIES_LIMITS[toolName];
  return {
    start_date: optionalText(
      'Inclusive start in YYYY-MM-DD, YYYY-MM, YYYY-Qn, YYYY-Hn, or YYYY format. Defaults to the first published period.',
    ),
    end_date: optionalText(
      'Inclusive end in YYYY-MM-DD, YYYY-MM, YYYY-Qn, YYYY-Hn, or YYYY format. Defaults to the latest published period.',
    ),
    include_nulls: z
      .boolean()
      .optional()
      .describe(
        'Include dated null values in the inline results. Defaults to false. Counts and staged windows retain dated nulls.',
      ),
    series_limit: z
      .number()
      .int()
      .positive()
      .optional()
      .describe(
        `Series per roster page. Defaults to ${series.default} with a cap of ${series.cap}.`,
      ),
    limit: z
      .number()
      .int()
      .positive()
      .optional()
      .describe(
        'Observations per series per inline slice, newest slice first. Defaults to 25 with a cap of 1,000.',
      ),
    cursor: optionalText(
      'Collection, inline, or roster cursor from this tool. Keep the same selection, dates, null policy, applied limits, and stage setting.',
    ),
    stage: z
      .boolean()
      .optional()
      .describe(
        'Stage the complete roster page on a SQL canvas even when it fits inline. Defaults to false. The inline preview still follows limit and include_nulls.',
      ),
    canvas_id: z
      .preprocess(
        (value) => (typeof value === 'string' ? value.trim() || undefined : value),
        CanvasIdSchema.optional(),
      )
      .describe(
        'Canvas ID from a prior call. Stages this roster page as a new table on that canvas, even when it fits inline.',
      ),
  };
}

const count = (description: string) => z.number().int().nonnegative().describe(description);
const strings = (description: string) =>
  z.array(z.string().describe('Source identifier or value.')).optional().describe(description);

/** A native-series slice with its original catalog metadata and exact window counts. */
export const observationSeries = qualifiedSeriesSchema
  .extend({
    observations: z
      .array(
        z
          .object({
            date: z
              .string()
              .describe('Observation period in the published frequency and calendar convention.'),
            value: z.number().nullable().describe('Reported numeric value or dated null.'),
          })
          .describe('Dated observation.'),
      )
      .describe('Chronological observations in this slice.'),
    window_count: count('Observations in the full series window, including dated nulls.'),
    null_count: count('Dated null observations in the full series window.'),
    returned_count: count('Observations in this slice.'),
  })
  .describe('One resolved BOJ series with catalog metadata and observations.');

/** Identical structured and text payloads use this result schema. */
export const observationOutput = z.object({
  status: z
    .enum(['ready', 'collecting', 'catalog_loading', 'catalog_unavailable'])
    .describe('Whether the complete window, partial progress, or catalog status is available.'),
  truncated: z
    .boolean()
    .optional()
    .describe(
      'Whether limits leave earlier observations, additional roster pages, or unprocessed codes. Absent until collection completes.',
    ),
  attribution: attributionSchema,
  requested_series_limit: count('Requested series per roster page, including the default.'),
  applied_series_limit: count('Applied series per roster page after the cap.'),
  requested_limit: count('Requested observations per series per slice, including the default.'),
  applied_limit: count('Applied observations per series per slice after the cap.'),
  stale: staleSchema.optional().describe('Older committed catalog databases used for this result.'),
  ready: strings('Catalog databases ready for this selection.'),
  missing: strings('Catalog databases required but still missing for this selection.'),
  failed: strings('Catalog databases whose load failed.'),
  hint: z.string().optional().describe('How to discover series or resume.'),
  pages_collected: count('Validated upstream pages committed so far.')
    .optional()
    .describe('Upstream pages committed during partial collection.'),
  series_collected: count('Series whose selected windows are complete.')
    .optional()
    .describe('Series completed during partial collection.'),
  cursor: z
    .string()
    .optional()
    .describe(
      'Collection cursor. Resend the same original filters to finish loading this roster page.',
    ),
  series: z
    .array(observationSeries)
    .optional()
    .describe('Resolved series in roster order and their observations.'),
  series_total: count('Resolved series across the selection.')
    .optional()
    .describe('Number of resolved series across the selection.'),
  window_count: count('Observations across the full roster-page window, including dated nulls.')
    .optional()
    .describe('Full roster-page window count.'),
  null_count: count('Dated null observations in the full roster-page window.')
    .optional()
    .describe('Full roster-page null count.'),
  returned_count: count('Sum of observations in the emitted slices.')
    .optional()
    .describe('Number of observations returned in this result.'),
  export_dates: strings('Timestamps of the BOJ observation exports used in the window.'),
  not_found: strings('Requested codes confirmed absent from the catalog.'),
  deferred_codes: strings('Qualified codes selected for later roster pages.'),
  unprocessed_codes: strings(
    'Codes beyond the first 250 unique identifiers. These were not looked up.',
  ),
  unprocessed_hint: z.string().optional().describe('How to request the unprocessed codes.'),
  deferred_count: count('Number of series that follow this roster page.')
    .optional()
    .describe('Number of deferred series.'),
  available_frequencies: strings('Native frequencies under the selected branch.'),
  next_source_position: count('Metadata ordinal of the next matching branch series.')
    .optional()
    .describe('Next matching branch series position in source order.'),
  next_selection_cursor: z
    .string()
    .nullable()
    .optional()
    .describe('Cursor for the next roster page. A staged canvas ID may be carried forward.'),
  next_cursor: z
    .string()
    .nullable()
    .optional()
    .describe('Cursor for the next, earlier inline slice of this roster page.'),
  staged: z
    .object({
      canvas_id: z.string().describe('Canvas ID for the staged window.'),
      table_name: z.string().describe('SQL table containing the roster-page window.'),
      row_count: count('Number of dated rows in the staged table.'),
      series_count: count('Number of series in the staged manifest, including empty windows.'),
      expires_at: z.string().describe('Canvas expiration timestamp.'),
      hint: z.string().describe('How to inspect and query the table.'),
    })
    .optional()
    .describe('SQL table and manifest for the complete roster-page window when staged.'),
  canvas_hint: z
    .string()
    .optional()
    .describe('How to enable native canvas when an explicit canvas request cannot be staged.'),
  unavailable: z
    .array(
      z
        .object({
          industry: z.string().describe('Requested industry code.'),
          size: z.string().describe('Requested size code.'),
          horizon: z.string().describe('Requested actual or forecast code.'),
          availableFrequencies: z
            .array(z.string().describe('Native frequency.'))
            .describe('Frequencies available with the other dimensions held fixed.'),
          discontinuedFrequencies: z
            .array(z.string().describe('Native frequency.'))
            .describe('Frequencies where the requested series type exists only as discontinued.'),
          availableSeriesTypes: z
            .array(z.string().describe('Tankan series type code.'))
            .describe(
              'Alternative types at the requested frequency under the discontinued policy.',
            ),
        })
        .describe('Unavailable Tankan combination at the requested frequency.'),
    )
    .optional()
    .describe('Requested Tankan combinations absent at the selected frequency.'),
});
