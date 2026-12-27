/**
 * @fileoverview Runs a read-only SELECT against an existing BOJ DataCanvas.
 * @module mcp-server/tools/definitions/boj-dataframe-query
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { CanvasIdSchema } from '@cyanheads/mcp-ts-core/canvas';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { canvasAttribution, withBojCanvas } from '@/services/boj-canvas.js';
import { decodeBojCanvasCursor, encodeBojCanvasCursor } from '@/services/boj-canvas-cursor.js';
import { analyzeBojCanvasSql } from '@/services/boj-canvas-sql.js';
import { optionalText } from '../boj-schemas.js';

const maxSqlLength = 65_536;
const queryTimeoutMs = 30_000;

/** Query a staged BOJ observation window or join windows on the same canvas. */
export const bojDataframeQuery = tool('boj_dataframe_query', {
  description:
    'Run one read-only SELECT, optionally with CTEs, over staged BOJ and JGB tables. Use boj_dataframe_describe to discover table and column names. Give result columns distinct names and add a top-level ORDER BY with deterministic tie-breakers to page results.',
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
  input: z.object({
    canvas_id: CanvasIdSchema,
    sql: z
      .string()
      .min(1)
      .describe('Read-only DuckDB SELECT or WITH ... SELECT, up to 65,536 UTF-16 code units.'),
    limit: z
      .number()
      .int()
      .positive()
      .default(25)
      .describe('Result rows per page, capped at 1,000.'),
    cursor: optionalText('Continuation from the same canvas, SQL, and limit.'),
  }),
  output: z.object({
    columns: z
      .array(z.string().describe('Result column name.'))
      .describe('Result column names in SELECT order.'),
    rows: z
      .array(z.record(z.string(), z.unknown()).describe('One result row keyed by column name.'))
      .describe('Result rows for this page.'),
    requested_limit: z
      .number()
      .int()
      .positive()
      .describe('Requested result rows per page, including the default.'),
    applied_limit: z.number().int().positive().describe('Applied rows per page after the cap.'),
    returned_count: z.number().int().describe('Exact number of rows returned on this page.'),
    has_more: z.boolean().describe('Whether more rows matched after this page.'),
    truncated: z
      .boolean()
      .describe('Whether unordered matches were omitted without a continuation.'),
    next_cursor: z
      .string()
      .optional()
      .describe('Continuation for an ordered query with more rows.'),
    hint: z
      .string()
      .optional()
      .describe('How to retrieve the remaining rows of an unordered query.'),
    attribution: z.string().describe('Source credits for all tables on the canvas.'),
  }),
  errors: [
    {
      reason: 'invalid_cursor',
      thrownBy: 'service',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The cursor differs from this request or source revision.',
      recovery: 'Restart without the cursor and use the new continuation with the same inputs.',
    },
    {
      reason: 'canvas_unavailable',
      thrownBy: 'service',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: 'The deployment has no usable DuckDB canvas.',
      recovery: 'Use a supported npm or HTTP deployment with DuckDB and canvas enabled.',
    },
    {
      reason: 'canvas_not_found',
      thrownBy: 'service',
      code: JsonRpcErrorCode.NotFound,
      when: 'The canvas has expired or does not exist.',
      recovery: 'Verify the canvas ID or repeat the original observation call to stage the window.',
    },
    {
      reason: 'missing_table',
      thrownBy: 'service',
      code: JsonRpcErrorCode.NotFound,
      when: 'A named staged table does not exist.',
      recovery: 'Use boj_dataframe_describe with canvas_id to list staged tables.',
    },
    {
      reason: 'invalid_sql',
      thrownBy: 'service',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The input does not parse as one SELECT or WITH ... SELECT.',
      recovery: 'Use boj_dataframe_describe to find staged tables and write a single SELECT.',
    },
    {
      reason: 'duplicate_column_alias',
      code: JsonRpcErrorCode.ValidationError,
      when: 'Two projected columns have the same name.',
      recovery: 'Assign distinct aliases with AS in the SELECT list.',
    },
    {
      reason: 'sql_too_long',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The SQL exceeds 65,536 UTF-16 code units.',
      recovery: 'Shorten the SQL to at most 65,536 UTF-16 code units.',
    },
    {
      reason: 'query_timeout',
      code: JsonRpcErrorCode.Timeout,
      when: 'The canvas operation reaches the 30-second SQL deadline.',
      recovery: 'Narrow the query or retry once the canvas is available.',
    },
  ],
  async handler(input, ctx) {
    if (input.sql.length > maxSqlLength) {
      throw ctx.fail('sql_too_long', 'SQL exceeds 65,536 UTF-16 code units.');
    }
    const { statement, ordered } = analyzeBojCanvasSql(input.sql);
    const limit = Math.min(input.limit, 1000);
    const deadline = AbortSignal.timeout(queryTimeoutMs);
    const signal = AbortSignal.any([ctx.signal, deadline]);
    try {
      return await withBojCanvas(
        input.canvas_id,
        ctx,
        async (instance, manifests, generation) => {
          const request = [
            'sql',
            instance.tenantId,
            instance.canvasId,
            input.sql,
            limit,
            generation,
          ];
          const offset = decodeBojCanvasCursor(request, input.cursor);
          const page = await instance.query(
            offset === 0
              ? statement
              : `SELECT * FROM (\n${statement}\n) AS boj_result LIMIT ${limit + 1} OFFSET ${offset}`,
            { denySystemCatalogs: true, signal, rowLimit: limit },
          );
          if (offset === 0) {
            /**
             * The driver labels a second x as x:1, but a derived table uses x_1.
             * Check only suspect projections against the continuation shape. A caller
             * can also explicitly choose "x:1", in which case both shapes agree.
             */
            const names = new Set(page.columns.map((name) => name.toLowerCase()));
            const suspect = page.columns.some(
              (name) => name.endsWith(':1') && names.has(name.slice(0, -2).toLowerCase()),
            );
            const wrapped = suspect
              ? await instance.query(`SELECT * FROM (\n${statement}\n) AS boj_result LIMIT 0`, {
                  denySystemCatalogs: true,
                  signal,
                })
              : undefined;
            if (
              names.size !== page.columns.length ||
              wrapped?.columns.some((name, i) => name !== page.columns[i])
            ) {
              throw ctx.fail('duplicate_column_alias', 'SQL result column names must be unique.');
            }
          }
          const hasMore = page.truncated === true;
          return {
            columns: page.columns,
            rows: page.rows,
            returned_count: page.rowCount,
            requested_limit: input.limit,
            applied_limit: limit,
            has_more: hasMore,
            truncated: hasMore && !ordered,
            ...(hasMore &&
              (ordered
                ? { next_cursor: encodeBojCanvasCursor(request, offset + page.rowCount) }
                : {
                    hint: 'Add a top-level ORDER BY with unique tie-breakers or narrow the query, then run it again.',
                  })),
            attribution: canvasAttribution(manifests),
          };
        },
        signal,
      );
    } catch (error) {
      if (!ctx.signal.aborted && deadline.aborted) {
        throw ctx.fail('query_timeout', 'SQL query exceeded the 30-second deadline.');
      }
      throw error;
    }
  },
  format: (result) => [{ type: 'text', text: JSON.stringify(result) }],
});
