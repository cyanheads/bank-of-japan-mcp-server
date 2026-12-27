/** Shared observation request and result schemas for series retrieval and Tankan. */
import { z } from '@cyanheads/mcp-ts-core';
import { CanvasIdSchema } from '@cyanheads/mcp-ts-core/canvas';
import { SERIES_LIMITS } from '@/services/boj-observations.js';
import { dateBoundPattern } from '@/services/boj-period.js';
import {
  attributionSchema,
  optionalText,
  qualifiedCodeSchema,
  qualifiedSeriesSchema,
  staleSchema,
} from './boj-schemas.js';

/** Shared by BOJ roster pages and Ministry of Finance maturity windows. */
export const observationWindowFields = {
  start_date: optionalText(
    'Inclusive start in YYYY-MM-DD, YYYY-MM, YYYY-Qn, YYYY-Hn, or YYYY format. Q and H are case-insensitive. Blank or omitted starts at the first published period.',
  ).meta({ pattern: dateBoundPattern }),
  end_date: optionalText(
    'Inclusive end in YYYY-MM-DD, YYYY-MM, YYYY-Qn, YYYY-Hn, or YYYY format. Q and H are case-insensitive. Blank or omitted ends at the latest published period.',
  ).meta({ pattern: dateBoundPattern }),
  include_nulls: z
    .boolean()
    .optional()
    .describe(
      'Include dated null values in the inline results. Defaults to false. Counts and staged windows retain dated nulls.',
    ),
  limit: z
    .number()
    .int()
    .positive()
    .optional()
    .describe(
      'Observations per series per inline slice, newest slice first. Defaults to 25 with a cap of 1,000.',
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

/** Add roster paging and continuation options for the selected BOJ tool. */
export function observationFields(toolName: keyof typeof SERIES_LIMITS) {
  const series = SERIES_LIMITS[toolName];
  const { start_date, end_date, include_nulls, limit, stage, canvas_id } = observationWindowFields;
  return {
    start_date,
    end_date,
    include_nulls,
    series_limit: z
      .number()
      .int()
      .positive()
      .optional()
      .describe(
        'codeDefaultCap' in series
          ? `Series per roster page, capped at ${series.cap}. Defaults to ${series.default} for a branch or the number of distinct normalized codes up to ${series.codeDefaultCap}.`
          : `Series per roster page. Defaults to ${series.default} with a cap of ${series.cap}.`,
      ),
    limit,
    cursor: optionalText(
      'Collection, inline, or roster cursor from this tool. Keep the same selection, dates, null policy, applied limits, and stage setting.',
    ),
    stage,
    canvas_id,
  };
}

const count = (description: string) => z.number().int().nonnegative().describe(description);
const strings = (description: string) =>
  z.array(z.string().describe('Source identifier or value.')).optional().describe(description);

/** A native-series slice with its original catalog metadata and exact window counts. */
export const observationSeries = qualifiedSeriesSchema
  .omit({
    publication: true,
    notes: true,
    notesJa: true,
    start: true,
    end: true,
    other_layers: true,
  })
  .extend({
    observations: z
      .array(
        z
          .object({
            date: z.string().describe('Period in the native frequency and calendar.'),
            value: z.number().nullable().describe('Reported numeric value or dated null.'),
          })
          .describe('Dated observation.'),
      )
      .describe('Chronological observations in this slice.'),
    window_count: count('Observations in the full series window, including dated nulls.'),
    null_count: count('Dated null observations in the full series window.'),
    returned_count: count('Observations in this slice.'),
  })
  .describe('Series metadata and observations.');

/** Result fields common to series and Tankan observations. */
export const observationOutput = z.object({
  status: z
    .enum(['ready', 'collecting', 'catalog_loading', 'catalog_unavailable'])
    .describe('Window, collection, or catalog status.'),
  truncated: z
    .boolean()
    .optional()
    .describe(
      'Earlier slices, more roster pages, or unprocessed codes remain. Absent until ready.',
    ),
  attribution: attributionSchema,
  requested_series_limit: count('Series requested per roster page, with default.'),
  applied_series_limit: count('Series per roster page after the cap.'),
  requested_limit: count('Observations requested per series slice, with default.'),
  applied_limit: count('Observations per series slice after the cap.'),
  stale: staleSchema.optional(),
  ready: strings('Ready catalog databases.'),
  missing: strings('Required catalog databases still missing.'),
  failed: strings('Databases whose catalog load failed.'),
  hint: z.string().optional().describe('How to discover series or resume.'),
  pages_collected: count('Validated upstream pages committed during collection.').optional(),
  series_collected: count('Series completed during collection.').optional(),
  cursor: z
    .string()
    .optional()
    .describe('Collection cursor. Reuse the original inputs to finish this roster page.'),
  series: z
    .array(observationSeries)
    .optional()
    .describe('Series in roster order with observations.'),
  series_total: count('Resolved series across the selection.').optional(),
  databases: z
    .array(
      qualifiedSeriesSchema
        .pick({ db: true, publication: true })
        .describe('Catalog publication for one database.'),
    )
    .optional()
    .describe('Databases represented in this ready slice, in first appearance order.'),
  notes: z
    .array(
      qualifiedSeriesSchema
        .pick({ notes: true, notesJa: true })
        .extend({
          codes: z
            .array(qualifiedCodeSchema)
            .describe('Qualified codes sharing these notes in response order.'),
        })
        .describe('An exact bilingual pair of catalog notes.'),
    )
    .optional()
    .describe('Nonempty source notes for this ready slice.'),
  forecast_note: z
    .string()
    .optional()
    .describe('How to compare quarterly Tankan forecasts in this slice with actuals.'),
  window_count: count('Full roster-page observation count, including dated nulls.').optional(),
  null_count: count('Dated nulls in the full roster-page window.').optional(),
  returned_count: count('Observation count across the returned slices.').optional(),
  export_dates: strings('BOJ observation export timestamps.'),
  not_found: strings('Codes confirmed absent from the catalog.'),
  deferred_codes: strings('Qualified codes selected for later roster pages.'),
  deferred_count: count('Series remaining after this roster page.').optional(),
  next_selection_cursor: z
    .string()
    .nullable()
    .optional()
    .describe('Next roster-page cursor. May carry a staged canvas ID.'),
  next_cursor: z
    .string()
    .nullable()
    .optional()
    .describe('Cursor for the earlier inline slice of this roster page.'),
  staged: z
    .object({
      canvas_id: z.string().describe('Staged window canvas ID.'),
      table_name: z.string().describe('Roster-page SQL table.'),
      row_count: count('Dated rows in the table.'),
      series_count: count('Series in the manifest, including empty windows.'),
      expires_at: z.string().describe('Canvas expiration timestamp.'),
      hint: z.string().describe('How to inspect and query the table.'),
    })
    .optional()
    .describe('Staged SQL table and manifest for the full roster-page window.'),
  canvas_hint: z
    .string()
    .optional()
    .describe('How to enable native canvas when requested staging is unavailable.'),
});

/** Series-only fields report code limits and branch navigation. */
export const seriesObservationOutput = observationOutput.extend({
  unprocessed_codes: strings(
    'Codes beyond the first 250 unique identifiers. These were not looked up.',
  ),
  unprocessed_hint: z.string().optional().describe('How to request the remaining codes.'),
  available_frequencies: strings('Native frequencies under the selected branch.'),
  next_source_position: count('Metadata ordinal of the next matching branch series.').optional(),
});
