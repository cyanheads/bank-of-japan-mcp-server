/**
 * @fileoverview Find BOJ series by code, bilingual metadata and database filters.
 * @module mcp-server/tools/definitions/boj-search-series
 */
import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { normalizeQualifiedCode } from '@/services/boj-catalog.js';
import { generationChanged, qualifiedCode } from '@/services/boj-catalog-model.js';
import { BOJ_ATTRIBUTION } from '@/services/boj-databases.js';
import {
  checkGeneration,
  fingerprint,
  nextPosition,
  readPosition,
} from '@/services/boj-pagination.js';
import { type NativeFrequency, recordedPeriod } from '@/services/boj-period.js';
import { getCatalog } from '@/services/boj-runtime.js';
import {
  attributionSchema,
  catalogHint,
  databaseCode,
  frequencyCode,
  loadingFields,
  optionalText,
  pageNotice,
  qualifiedSeriesSchema,
  readAnnotations,
  staleSchema,
} from '../boj-schemas.js';

// A continuation must use both the match set and the order that produced its offset.
function searchOrder(generation: string | undefined, text: boolean) {
  if (generation === undefined || generation.startsWith('series:')) return 'ranked';
  if (!text || generation.startsWith('ranked:')) throw generationChanged();
  return generation.startsWith('code-fragments:') ? 'code-fragments' : 'metadata';
}

export const bojSearchSeries = tool('boj_search_series', {
  description:
    'Find BOJ series by code or English and Japanese keywords. Select database CO to search Tankan. Pass qualified_code to boj_get_series_observations.',
  annotations: readAnnotations,
  input: z.object({
    query: optionalText(
      "Bare code, qualified DB'CODE or bilingual keywords. Each token matches a code fragment or metadata phrase. Common abbreviations and currency pairs such as USD/JPY also match their published wording. Exact codes rank first. Within recent then older results, whole English name words precede word starts and substrings.",
    ),
    db: optionalText('BOJ database code, such as FM08 for foreign exchange.'),
    frequency: optionalText(
      'Native frequency code such as M, Q or D, or a BOJ label such as MONTHLY. W or WEEKLY includes all weekly series.',
    ),
    active_only: z.boolean().default(true).describe('Exclude series marked discontinued.'),
    limit: z.number().int().positive().default(25).describe('Series per page, capped at 100.'),
    cursor: optionalText('Next cursor from the same search.'),
  }),
  output: z.object({
    ...loadingFields,
    series: z.array(qualifiedSeriesSchema).describe('Matching catalog series for this page.'),
    total: z.number().nullable().describe('Matching results before paging, or null while loading.'),
    has_more: z.boolean().describe('Another catalog page exists.'),
    next_cursor: z.string().nullable().describe('Cursor for the next page.'),
    excluded_co_matches: z
      .number()
      .nullable()
      .describe('Matching Tankan series omitted from this search, when known.'),
    excluded_co_status: z
      .enum(['complete', 'pending', 'unavailable', 'not_applicable'])
      .describe('Availability of the excluded Tankan count.'),
    stale: staleSchema,
    truncated: z
      .boolean()
      .optional()
      .describe(
        'Whether more series follow this page. Absent while the catalog is loading or unavailable.',
      ),
    attribution: attributionSchema,
  }),
  enrichment: pageNotice,
  errors: [
    {
      reason: 'invalid_query',
      thrownBy: 'service',
      code: JsonRpcErrorCode.ValidationError,
      when: 'Every query token reduces to ignored punctuation.',
      recovery: 'Enter a series code or searchable words, or omit query to browse.',
    },
    {
      reason: 'invalid_database',
      thrownBy: 'service',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The database code is unknown.',
      recovery: 'Choose a code from boj_list_reference with topic databases.',
    },
    {
      reason: 'database_mismatch',
      thrownBy: 'service',
      code: JsonRpcErrorCode.ValidationError,
      when: "A qualified DB'CODE query names a different database than db.",
      recovery: 'Omit db or set it to the database named before the apostrophe.',
    },
    {
      reason: 'invalid_cursor',
      thrownBy: 'service',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The cursor is malformed or belongs to different search inputs.',
      recovery: 'Restart without the cursor and use the new continuation with the same inputs.',
    },
    {
      reason: 'cursor_expired',
      thrownBy: 'service',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The catalog revision or search order changed since the previous page.',
      recovery: 'Repeat the original call without a cursor.',
    },
    {
      reason: 'invalid_frequency',
      thrownBy: 'service',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The frequency code is unknown.',
      recovery: 'Choose a code from boj_list_reference with topic frequencies.',
    },
  ],
  async handler(input, ctx) {
    const db = databaseCode(input.db),
      frequency = frequencyCode(input.frequency);
    const qualified = input.query && normalizeQualifiedCode(input.query);
    const query = qualified || input.query;
    const limit = Math.min(100, input.limit);
    const selectionKey = (term: string | undefined) =>
      fingerprint(['search', term ?? '', db, frequency, input.active_only, limit]);
    const selection = selectionKey(query);
    // Older cursors hashed the original spelling of ASCII qualified identifiers.
    const legacy =
      input.cursor && input.query !== query && input.query?.includes("'")
        ? selectionKey(input.query)
        : undefined;
    const position = readPosition(input.cursor, selection, legacy);
    const order = searchOrder(position.generation, Boolean(query && !qualified));
    const { expanded, ...result } = await getCatalog().search(
      {
        ...(query && { query }),
        ...(db && { db }),
        ...(frequency && { frequency }),
        activeOnly: input.active_only,
        order,
        limit,
        offset: position.offset,
      },
      ctx.signal,
    );
    const base = { attribution: BOJ_ATTRIBUTION };
    const notices = [];
    if (input.limit > limit) notices.push(`Requested ${input.limit} series; applied ${limit}.`);
    if (expanded.length) notices.push(`Expanded ${expanded.join(', ')}.`);
    if (notices.length) ctx.enrich.notice(notices.join(' '));
    if (result.status !== 'ready')
      return {
        ...base,
        ...result,
        series: [],
        total: null,
        has_more: false,
        next_cursor: null,
        excluded_co_matches: null,
        excluded_co_status: 'pending' as const,
        stale: [],
        hint: catalogHint(result.status),
      };
    const prefix = order === 'ranked' ? 'series:' : order === 'metadata' ? '' : 'code-fragments:';
    const generation = `${prefix}${result.generation}`;
    checkGeneration(position.generation, generation, generationChanged);
    const cursor = nextPosition(
      selection,
      generation,
      position.offset + result.rows.length,
      result.total,
    );
    const hints: string[] = [];
    if (!result.total) {
      hints.push(
        'Try fewer search words, omit the frequency or browse boj_list_reference with topic layers.',
      );
      if (input.active_only) hints.push('Set active_only: false to include discontinued series.');
      if (!db && !qualified)
        hints.push('For sources outside BOJ, see boj_list_reference with topic coverage_gaps.');
    }
    if (!db && (result.excludedCoMatches || result.excludedCoStatus === 'pending'))
      hints.push('Use db CO to include Tankan series or use boj_get_tankan.');
    return {
      ...base,
      status: result.status,
      series: result.rows.map((row) => {
        // Series frequencies are validated when the catalog publishes the generation.
        const frequency = row.frequency as NativeFrequency;
        return {
          ...row,
          qualified_code: qualifiedCode(row.db, row.code),
          recorded_start: recordedPeriod(row.start, frequency).period,
          recorded_end: recordedPeriod(row.end, frequency).period,
        };
      }),
      total: result.total,
      has_more: cursor !== null,
      truncated: cursor !== null,
      next_cursor: cursor,
      excluded_co_matches: result.excludedCoMatches,
      excluded_co_status: result.excludedCoStatus,
      stale: result.stale,
      ...(hints.length && { hint: hints.join(' ') }),
    };
  },
  format: (result) => [{ type: 'text', text: JSON.stringify(result) }],
});
