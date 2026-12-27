/** Retrieve published BOJ observation windows by code or by catalog branch. */
import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode, validationError } from '@cyanheads/mcp-ts-core/errors';
import { normalizeQualifiedCode } from '@/services/boj-catalog.js';
import { generationChanged, type SeriesMetadata } from '@/services/boj-catalog-model.js';
import { BOJ_DATABASES } from '@/services/boj-databases.js';
import { runBojObservations, SERIES_LIMITS } from '@/services/boj-observations.js';
import { observationCapacityRecovery } from '@/services/boj-observations-spool.js';
import { getCatalog } from '@/services/boj-runtime.js';
import { omitEmptyList } from '../boj-empty-selection.js';
import { observationFields, seriesObservationOutput } from '../boj-observation-schemas.js';
import { FREQUENCY_CODES, frequencyAlias } from '../boj-schemas.js';

const codesSchema = z
  .array(z.string().trim().min(1).describe("Bare series code or qualified DB'CODE identifier."))
  .min(1);
const pathPosition = z
  .union([z.number().int().positive().describe('One-based layer position.'), z.literal('*')])
  .describe('Positive layer number or wildcard.');
const layerSchema = z
  .union([
    z.array(pathPosition).min(1).max(5).describe('Layer positions in order from the root.'),
    z
      .string()
      .trim()
      .regex(/^[1-9]\d*(?:\s*,\s*(?:[1-9]\d*|\*)){0,4}$/)
      .describe('Comma-separated layer positions, such as 1,2,*.'),
  ])
  .describe(
    'One to five layer positions as an array or comma-separated path. Start with a positive number. Omit trailing positions to include descendants.',
  );
const branchSchema = z.strictObject({
  db: z
    .preprocess(
      (value) => (typeof value === 'string' ? value.trim().toUpperCase() : value),
      z.enum(BOJ_DATABASES.map(({ code }) => code)),
    )
    .describe('Database code from boj_list_reference.'),
  layer: layerSchema,
  frequency: z
    .preprocess(frequencyAlias, z.enum(FREQUENCY_CODES))
    .describe(
      'Native frequency code or BOJ label such as MONTHLY. W or WEEKLY selects every weekly variant.',
    ),
});

function omitBlankBranch(value: unknown) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
  const blank = Object.entries(value).every(
    ([key, field]) =>
      Object.hasOwn(branchSchema.shape, key) &&
      (typeof field === 'string' ? !field.trim() : omitEmptyList(field) === undefined),
  );
  return blank ? undefined : value;
}

function sharedLayer(rows: SeriesMetadata[]) {
  const prefix: number[] = [];
  for (const [index, position] of (rows[0]?.layer ?? []).entries()) {
    if (!position || rows.some((row) => row.layer[index] !== position)) break;
    prefix.push(position);
  }
  return prefix;
}

export const bojGetSeriesObservations = tool('boj_get_series_observations', {
  description:
    'Retrieve published BOJ observations by series codes or database branch. Returns the latest observations in each requested window, with cursors for more results. May create or reuse a canvas table with the complete window for SQL.',
  annotations: { readOnlyHint: true, idempotentHint: false, openWorldHint: true },
  input: z
    .strictObject({
      codes: z
        .preprocess(omitEmptyList, codesSchema.optional())
        .describe(
          "Supply exactly one of codes or branch. Pass qualified_code values from boj_search_series in retrieval order. DB'CODE uses its named database. Bare Tankan codes use CO and other bare codes require all 49 non-CO catalogs. Resolve the first 250 distinct normalized identifiers and return the rest in unprocessed_codes. Set series_limit for roster page size.",
        ),
      branch: z
        .preprocess(omitBlankBranch, branchSchema.optional())
        .describe(
          'Supply exactly one of branch or codes. Use boj_list_reference with topic layers for the chosen db, pass a returned path as layer and choose a frequency from topic frequencies.',
        ),
      ...observationFields('boj_get_series_observations'),
    })
    .refine(
      ({ branch, codes }) => Boolean(branch) !== Boolean(codes),
      'Supply exactly one of codes or branch.',
    ),
  output: seriesObservationOutput,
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
      recovery:
        'Check canvas_id or repeat the original call without canvas_id and with stage: true.',
    },
    {
      reason: 'invalid_code',
      thrownBy: 'service',
      code: JsonRpcErrorCode.ValidationError,
      when: 'A series identifier has invalid syntax.',
      recovery: "Supply each bare code or qualified DB'CODE identifier as a separate array entry.",
    },
    {
      reason: 'invalid_layer',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The branch starts with a wildcard or contains an unsafe integer.',
      recovery:
        'Start with a positive integer and use positive safe integers or wildcards after it.',
    },
    {
      reason: 'invalid_database',
      thrownBy: 'service',
      code: JsonRpcErrorCode.ValidationError,
      when: "A qualified DB'CODE identifier names an unknown database.",
      recovery: 'Choose a code from boj_list_reference with topic databases.',
    },
    {
      reason: 'ambiguous_code',
      code: JsonRpcErrorCode.ValidationError,
      when: 'A bare code identifies multiple series.',
      recovery: 'Replace each ambiguous bare code with a qualified identifier from the candidates.',
    },
    {
      reason: 'unknown_branch',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The requested BOJ layer path does not exist.',
      recovery: 'Use boj_list_reference with topic layers and this database to find a valid path.',
    },
  ],
  handler(input, ctx) {
    const { codes, branch } = input;
    if (codes) {
      const normalized = [
        ...new Set(codes.map((code) => normalizeQualifiedCode(code) ?? code.trim().toUpperCase())),
      ];
      return runBojObservations(
        'boj_get_series_observations',
        { codes: normalized },
        {
          ...input,
          series_limit:
            input.series_limit ??
            Math.min(normalized.length, SERIES_LIMITS.boj_get_series_observations.codeDefaultCap),
        },
        async (offset, limit, signal) => {
          const result = await getCatalog().resolveCodes(normalized.slice(0, 250), signal);
          if (result.status !== 'ready') return result;
          if (result.ambiguous.length) {
            const candidates = result.ambiguous
              .map(({ code, choices }) => `${code} (${choices.join(', ')})`)
              .join('; ');
            throw ctx.fail(
              'ambiguous_code',
              `Multiple BOJ series share a requested bare code. Qualified candidates: ${candidates}`,
              { ambiguous: result.ambiguous },
            );
          }
          return {
            generation: result.generation,
            stale: result.stale,
            total: result.rows.length,
            rows: result.rows.slice(offset, offset + limit),
            not_found: result.missing,
            unprocessed_codes: normalized.slice(250),
            deferred_codes: result.rows
              .slice(offset + limit)
              .map(({ db, code }) => `${db}'${code}`),
          };
        },
        ctx,
      );
    }
    if (!branch) throw validationError('Supply exactly one of codes or branch.');
    const { db, frequency } = branch;
    const layer =
      typeof branch.layer === 'string'
        ? branch.layer
            .split(',')
            .map((segment) => (segment.trim() === '*' ? ('*' as const) : Number(segment)))
        : branch.layer;
    if (
      layer[0] === '*' ||
      layer.some((position) => typeof position === 'number' && !Number.isSafeInteger(position))
    )
      throw ctx.fail(
        'invalid_layer',
        'Start the layer path with a positive integer. Other positions accept positive integers or wildcards.',
      );
    const selector = { db, layer, frequency };
    return runBojObservations(
      'boj_get_series_observations',
      { branch: selector },
      input,
      async (offset, limit, signal) => {
        const result = await getCatalog().matchBranch(selector, signal, {
          offset,
          limit: limit + 1,
        });
        if (result.status !== 'ready') return result;
        if (!result.exists)
          throw ctx.fail('unknown_branch', 'Unknown BOJ layer path.', { db, layer });
        const rows = result.rows.slice(0, limit);
        let layerRequest =
          offset === 0 &&
          result.selectedTotal <= limit &&
          result.total <= 1250 &&
          !result.hasRepeatedSeries &&
          !/^W[0-6]$/.test(frequency)
            ? { layer, frequency }
            : undefined;
        if (!layerRequest && rows.length > 1 && !/^W[0-6]$/.test(frequency)) {
          const prefix = sharedLayer(rows);
          if (prefix.length && prefix.join(',') !== layer.join(',')) {
            const candidate = await getCatalog().matchBranch(
              { db, layer: prefix, frequency },
              signal,
              { offset: 0, limit },
            );
            if (candidate.status !== 'ready') return candidate;
            if (candidate.generation !== result.generation) throw generationChanged();
            if (
              candidate.total <= 1250 &&
              !candidate.hasRepeatedSeries &&
              candidate.selectedTotal === rows.length &&
              candidate.rows.every((row, index) => row.ordinal === rows[index]?.ordinal)
            ) {
              layerRequest = { layer: prefix, frequency };
            }
          }
        }
        return {
          generation: result.generation,
          stale: result.stale,
          total: result.selectedTotal,
          rows,
          available_frequencies: result.availableFrequencies,
          next_source_position: result.rows[limit]?.ordinal,
          ...(layerRequest && { layerRequest }),
        };
      },
      ctx,
    );
  },
  format: (result) => [{ type: 'text', text: JSON.stringify(result) }],
});
