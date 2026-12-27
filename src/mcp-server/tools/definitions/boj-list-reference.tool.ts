/**
 * @fileoverview Browse BOJ databases, layer paths, frequencies, Tankan selectors and source references.
 * @module mcp-server/tools/definitions/boj-list-reference
 */
import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { generationChanged, qualifiedCode } from '@/services/boj-catalog-model.js';
import { BOJ_ATTRIBUTION, MOF_ATTRIBUTION } from '@/services/boj-databases.js';
import { policyMeetings } from '@/services/boj-meetings.js';
import {
  checkGeneration,
  fingerprint,
  nextPosition,
  readPosition,
} from '@/services/boj-pagination.js';
import { POLICY_CREDIT, POLICY_PAGES } from '@/services/boj-policy-pages.js';
import { POLICY_SERIES } from '@/services/boj-policy-rates.js';
import { getCatalog } from '@/services/boj-runtime.js';
import { TANKAN_REFERENCE } from '@/services/boj-tankan-codebook.js';
import { omitEmptyList } from '../boj-empty-selection.js';
import {
  attributionSchema,
  catalogHint,
  databaseCode,
  FREQUENCY_CODES,
  loadingFields,
  optionalText,
  pageNotice,
  qualifiedCodeSchema,
  readAnnotations,
  seriesSchema,
  staleSchema,
} from '../boj-schemas.js';

const topics = [
  'databases',
  'layers',
  'frequencies',
  'tankan_codes',
  'policy_rates',
  'policy_meetings',
  'coverage_gaps',
  'attribution',
] as const;
const dimensions = [
  'aggregation',
  'industry',
  'item',
  'series_type',
  'frequency',
  'horizon',
  'size',
  'detail_item',
] as const;
const names: Record<string, string> = {
  CY: 'Calendar year',
  FY: 'Fiscal year starting in April',
  CH: 'Calendar half-year',
  FH: 'Fiscal half-year starting in April or October',
  Q: 'Calendar quarter',
  M: 'Calendar month',
  W: 'All weekly frequencies',
  D: 'Calendar day',
};
const weekdays = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const frequencies = FREQUENCY_CODES.map((code) => ({
  code,
  name: names[code] ?? `Weekly (${weekdays[Number(code.slice(1))]})`,
  format:
    code === 'CY' || code === 'FY'
      ? 'YYYY'
      : code === 'CH' || code === 'FH'
        ? 'YYYY-Hn'
        : code === 'Q'
          ? 'YYYY-Qn'
          : code === 'M'
            ? 'YYYY-MM'
            : 'YYYY-MM-DD',
}));
const coverage = [
  {
    name: 'Japanese Government Bond yields',
    url: 'https://www.mof.go.jp/english/policy/jgbs/reference/interest_rate/index.htm',
    description:
      'Use boj_get_jgb_yields for daily Japanese government bond yields from the Ministry of Finance.',
  },
  {
    name: 'Monetary Policy Meetings',
    url: POLICY_PAGES.schedule,
    description:
      'Use policy_meetings for scheduled and past meetings, statements and document releases. Use boj_get_policy_rates for the current BOJ guideline.',
  },
  {
    name: 'Consumer Price Index',
    url: 'https://www.stat.go.jp/english/data/cpi/index.html',
    description:
      'The Statistics Bureau of Japan publishes the CPI. BOJ’s Corporate Goods Price Index measures prices of goods traded between businesses.',
  },
  {
    name: 'GDP and national accounts',
    url: 'https://www.esri.cao.go.jp/en/sna/menu.html',
    description:
      'The Cabinet Office’s Economic and Social Research Institute publishes Japan’s gross domestic product (GDP) and national accounts.',
  },
];
const links = z
  .array(
    z
      .object({
        format: z.enum(['PDF', 'HTML']).describe('Published document format.'),
        url: z.string().describe('Official BOJ document URL.'),
      })
      .describe('Link as published in the meeting table.'),
  )
  .describe('All published versions. Empty until a link is available.');
const item = z
  .object({
    code: z.string().optional().describe('Database, series, frequency or dimension code.'),
    qualified_code: qualifiedCodeSchema
      .optional()
      .describe("Policy-rate DB'CODE accepted by boj_get_series_observations."),
    name: z.string().describe('Published label or reference title.'),
    db: z.string().optional().describe('Database containing a series.'),
    frequency: z.string().optional().describe('Native observation frequency.'),
    dimension: z.string().optional().describe('Tankan dimension.'),
    group: z.string().optional().describe('Item group that defines a dimension value.'),
    format: z.string().optional().describe('Native period format.'),
    description: z.string().optional().describe('Coverage or source details.'),
    url: z.string().optional().describe('Official source URL.'),
    start_date: z.string().optional().describe('First meeting date in Japan, YYYY-MM-DD.'),
    end_date: z.string().optional().describe('Final meeting date in Japan, YYYY-MM-DD.'),
    statement_links: links
      .optional()
      .describe('Statement links published on the meeting date cell. Empty when unlinked.'),
    documents: z
      .array(
        z
          .object({
            kind: z
              .enum(['outlook_report', 'summary_of_opinions', 'minutes', 'monthly_report'])
              .describe('Release column in this year’s table.'),
            status: z
              .enum(['published', 'scheduled', 'to_be_announced', 'interim_assessment', 'dash'])
              .describe(
                'Linked release, date without links, pending announcement, interim assessment or a printed dash.',
              ),
            release_date: z
              .string()
              .nullable()
              .describe('Published or scheduled date, YYYY-MM-DD. Null where no date is given.'),
            links,
          })
          .describe('Meeting document or release notice.'),
      )
      .optional()
      .describe('One entry per release column in the source table.'),
    category: z.string().optional().describe('BOJ statistical category.'),
    count: z.number().nullable().optional().describe('Series in a catalog, or null until loaded.'),
    frequencies: z
      .array(z.string().describe('Native frequency.'))
      .optional()
      .describe('Frequencies present in this catalog.'),
    publication: z.string().nullable().optional().describe('BOJ catalog publication timestamp.'),
    refreshedAt: z.string().nullable().optional().describe('Last successful local refresh.'),
    status: z.string().optional().describe('Availability of database-level counts.'),
    stale: staleSchema.element.nullable().optional().describe('Staleness of the database summary.'),
  })
  .describe('Reference entry for the selected topic.');

export const bojListReference = tool('boj_list_reference', {
  description:
    'Browse BOJ databases and layer paths, Tankan dimension codes, period formats, policy-rate identifiers, meetings and document releases, coverage gaps or source attribution.',
  annotations: readAnnotations,
  input: z.object({
    topic: z
      .enum(topics)
      .describe(
        'Choose databases for database codes, layers for branch paths, frequencies for native period formats, tankan_codes for survey dimensions, policy_rates for rate series, policy_meetings for meetings and releases newest first, coverage_gaps for related sources, or attribution for source credits.',
      ),
    db: optionalText('Database code, required for layers.'),
    layer: z
      .preprocess(
        omitEmptyList,
        z
          .union([
            z
              .array(z.number().int().positive().describe('One-based position.'))
              .min(1)
              .max(5)
              .describe('Parent positions in order from the root.'),
            z
              .string()
              .trim()
              .regex(/^[1-9]\d*(?:\s*,\s*[1-9]\d*){0,4}$/)
              .refine((value) =>
                value.split(',').every((part) => Number.isSafeInteger(Number(part))),
              )
              .describe('Comma-separated parent path, such as 1,2.'),
          ])
          .optional(),
      )
      .describe('Parent path for layers. Return only its immediate child headers.'),
    dimension: z
      .enum(dimensions)
      .optional()
      .describe('Choose one dimension when browsing tankan_codes.'),
    limit: z
      .number()
      .int()
      .positive()
      .default(25)
      .describe('Reference entries per page, capped at 100.'),
    cursor: optionalText('Next cursor for the same topic and filters.'),
  }),
  output: z.object({
    ...loadingFields,
    topic: z.enum(topics).describe('Selected reference topic.'),
    entries: z.array(item).describe('Entries in this reference directory.'),
    layers: z
      .array(
        seriesSchema
          .extend({
            path: z
              .array(z.number().int().positive().describe('One-based position.'))
              .describe('Pass to layer or branch.layer in this database.'),
          })
          .describe('BOJ layer header with its published coordinates and selector path.'),
      )
      .optional()
      .describe('Bilingual layer headers with the five BOJ positions.'),
    total: z.number().nullable().describe('Entry count before pagination, or null while loading.'),
    has_more: z.boolean().describe('Another reference page exists.'),
    next_cursor: z.string().nullable().describe('Resume with the same filters.'),
    stale: staleSchema.optional(),
    truncated: z
      .boolean()
      .optional()
      .describe(
        'Whether more entries follow this page. Absent while the catalog is loading or unavailable.',
      ),
    attribution: attributionSchema,
  }),
  enrichment: pageNotice,
  errors: [
    {
      reason: 'policy_meetings_unavailable',
      thrownBy: 'service',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: 'The Bank of Japan meeting schedule or archive could not be read.',
      recovery: 'Retry when both the BOJ meeting schedule and archive are available.',
      retryable: true,
    },
    {
      reason: 'invalid_database',
      thrownBy: 'service',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The database code is unknown.',
      recovery: 'Choose a code from boj_list_reference with topic databases.',
    },
    {
      reason: 'invalid_cursor',
      thrownBy: 'service',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The cursor is malformed or belongs to different reference inputs.',
      recovery: 'Restart without the cursor and use the new continuation with the same inputs.',
    },
    {
      reason: 'cursor_expired',
      thrownBy: 'service',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The catalog or meeting calendar changed since the previous reference page.',
      recovery: 'Repeat the original call without a cursor.',
    },
    {
      reason: 'database_required',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The layers topic has no database filter.',
      recovery: 'Choose a db code from topic databases and retry layers.',
    },
    {
      reason: 'unknown_branch',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The supplied parent is absent from the database hierarchy.',
      recovery: 'Omit layer to browse the database and choose a returned path.',
    },
    {
      reason: 'invalid_reference_filter',
      code: JsonRpcErrorCode.ValidationError,
      when: 'A filter does not apply to the chosen topic.',
      recovery: 'Use db and layer only with layers and dimension only with tankan_codes.',
    },
  ],
  async handler(input, ctx) {
    const db = databaseCode(input.db),
      limit = Math.min(input.limit, 100);
    if (input.topic === 'layers' && !db)
      throw ctx.fail('database_required', 'Supply db for the layers topic.');
    if (
      ((db || input.layer !== undefined) && input.topic !== 'layers') ||
      (input.dimension && input.topic !== 'tankan_codes')
    )
      throw ctx.fail('invalid_reference_filter', 'The filter does not apply to this topic.');
    const parent =
      typeof input.layer === 'string' ? input.layer.split(',').map(Number) : input.layer;
    const key = fingerprint([
      'reference',
      input.topic,
      db,
      input.dimension,
      limit,
      ...(parent ? [parent] : []),
    ]);
    const pos = readPosition(input.cursor, key);
    const base = {
      topic: input.topic,
      attribution: BOJ_ATTRIBUTION,
    };
    if (input.limit > limit)
      ctx.enrich.notice(`Requested ${input.limit} entries; applied ${limit}.`);
    if (input.topic === 'layers' && db) {
      const result = await getCatalog().layers(
        db,
        { limit, offset: pos.offset },
        ctx.signal,
        parent,
      );
      if (result.status !== 'ready')
        return {
          ...base,
          ...result,
          entries: [],
          total: null,
          has_more: false,
          next_cursor: null,
          hint: catalogHint(result.status),
        };
      checkGeneration(pos.generation, result.generation, generationChanged);
      if (result.parentMissing)
        throw ctx.fail('unknown_branch', 'Unknown BOJ parent layer.', { db, layer: parent });
      const next = nextPosition(
        key,
        result.generation,
        pos.offset + result.rows.length,
        result.total,
      );
      return {
        ...base,
        status: result.status,
        entries: [],
        layers: result.rows.map((row) => ({
          ...row,
          path: row.layer.slice(0, row.layer.findLastIndex((position) => position !== 0) + 1),
        })),
        ...(parent &&
          result.total === 0 && {
            hint: 'This layer has no child headers. Pass its path as branch.layer to boj_get_series_observations with this database and a frequency.',
          }),
        total: result.total,
        has_more: next !== null,
        truncated: next !== null,
        next_cursor: next,
        stale: result.stale,
      };
    }
    let entries: z.infer<typeof item>[],
      generation = 'reference-v1';
    switch (input.topic) {
      case 'databases': {
        entries = await getCatalog().databases(ctx.signal);
        generation = fingerprint(
          entries.map((e) => [e.code, e.publication, e.refreshedAt, e.count]),
        );
        break;
      }
      case 'frequencies':
        entries = frequencies;
        break;
      case 'tankan_codes':
        entries = TANKAN_REFERENCE.filter(
          (e) => !input.dimension || e.dimension === input.dimension,
        ).map(({ label, ...e }) => ({ ...e, name: label }));
        break;
      case 'policy_rates':
        entries = POLICY_SERIES.map((e) => ({
          ...e,
          qualified_code: qualifiedCode(e.db, e.code),
          description:
            'Use boj_get_policy_rates for realized rates, basic-rate changes and the current BOJ guideline. See policy_meetings for statements and releases.',
          url: POLICY_PAGES.home,
        }));
        break;
      case 'policy_meetings':
        entries = await policyMeetings(ctx.signal);
        generation = fingerprint(entries);
        base.attribution = `${BOJ_ATTRIBUTION} ${POLICY_CREDIT}`;
        break;
      case 'coverage_gaps':
        entries = coverage;
        break;
      case 'attribution':
        entries = [
          {
            name: 'Bank of Japan Time-Series Data Search',
            description: BOJ_ATTRIBUTION,
            url: 'https://www.stat-search.boj.or.jp/info/api_notice_en.pdf',
          },
          {
            name: 'Bank of Japan monetary policy pages',
            description: `${POLICY_CREDIT} See ${POLICY_PAGES.home} for the guideline, next meeting and deposit facility, ${POLICY_PAGES.schedule} for the schedule and ${POLICY_PAGES.archive} for past meetings.`,
            url: 'https://www.boj.or.jp/en/copyright.htm',
          },
          {
            name: 'Ministry of Finance, Japan, JGB yields',
            description: MOF_ATTRIBUTION,
            url: 'https://www.mof.go.jp/english/notice.htm',
          },
        ];
        break;
      default:
        throw ctx.fail('database_required', 'Supply db for the layers topic.');
    }
    checkGeneration(
      pos.generation,
      generation,
      input.topic === 'policy_meetings'
        ? () =>
            ctx.fail(
              'cursor_expired',
              'The meeting calendar changed. Repeat the original call without a cursor.',
            )
        : generationChanged,
    );
    const rows = entries.slice(pos.offset, pos.offset + limit),
      next = nextPosition(key, generation, pos.offset + rows.length, entries.length);
    return {
      ...base,
      status: 'ready' as const,
      entries: rows,
      total: entries.length,
      has_more: next !== null,
      truncated: next !== null,
      next_cursor: next,
    };
  },
  format: (result) => [{ type: 'text', text: JSON.stringify(result) }],
});
