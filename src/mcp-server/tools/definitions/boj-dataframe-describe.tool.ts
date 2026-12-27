/**
 * @fileoverview Describes staged BOJ tables, their columns and their series manifests.
 * @module mcp-server/tools/definitions/boj-dataframe-describe
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { CanvasIdSchema } from '@cyanheads/mcp-ts-core/canvas';
import { internalError, JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { canvasAttribution, missingBojCanvasTable, withBojCanvas } from '@/services/boj-canvas.js';
import { decodeBojCanvasCursor, encodeBojCanvasCursor } from '@/services/boj-canvas-cursor.js';
import { qualifiedCode } from '@/services/boj-catalog-model.js';
import { optionalText } from '../boj-schemas.js';

const seriesSchema = z
  .object({
    db: z.string().describe('BOJ database identifier or MOF for bond yields.'),
    code: z.string().describe('BOJ series code or maturity for boj_get_jgb_yields.'),
    qualified_code: z
      .string()
      .describe(
        "DB'CODE identifier. For MOF, pass only code in maturities to boj_get_jgb_yields. For BOJ, pass qualified_code to boj_get_series_observations.",
      ),
    name: z.string().describe('Series name.'),
    unit: z.string().describe('Published measurement unit.'),
    frequency: z.string().describe('Native observation frequency.'),
    recorded_start: z.string().nullable().describe('First period covered by the source.'),
    recorded_end: z.string().nullable().describe('Last period covered by the source.'),
    staged_start: z.string().nullable().describe('First period in the staged window.'),
    staged_end: z.string().nullable().describe('Last period in the staged window.'),
    last_update: z.string().nullable().describe('Source revision reported for this series.'),
    row_count: z.number().int().describe('Number of staged rows for this series.'),
    null_count: z.number().int().describe('Number of staged rows with a dated null value.'),
  })
  .describe('One staged series and its source coverage.');

/** Discover queryable BOJ tables and the coverage of their staged series. */
export const bojDataframeDescribe = tool('boj_dataframe_describe', {
  description:
    'Describe tables and columns on an existing BOJ canvas, including row counts, expiry, and each series’ recorded and staged ranges. Pass a table_name with its next_cursor to see more series for that table.',
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
  input: z.object({
    canvas_id: CanvasIdSchema,
    table_name: optionalText('Name of one staged table. Omit to list all tables.'),
    limit: z
      .number()
      .int()
      .positive()
      .default(25)
      .describe('Manifest entries per table, capped at 100.'),
    cursor: optionalText('Continuation for the named table and the same limit.'),
  }),
  output: z.object({
    canvas_id: CanvasIdSchema,
    expires_at: z.string().describe('Canvas expiry in ISO 8601 format.'),
    totalCount: z.number().int().describe('Total series entries across the selected tables.'),
    requested_limit: z
      .number()
      .int()
      .positive()
      .describe('Requested manifest entries per table, including the default.'),
    applied_limit: z.number().int().positive().describe('Applied entries per table after the cap.'),
    tables: z
      .array(
        z
          .object({
            table_name: z.string().describe('Name of the staged table.'),
            columns: z
              .array(
                z
                  .object({
                    name: z.string().describe('Column name.'),
                    type: z.string().describe('DuckDB column type.'),
                    nullable: z.boolean().optional().describe('Whether the column accepts nulls.'),
                  })
                  .describe('Schema for a staged column.'),
              )
              .describe('Columns in declaration order.'),
            row_count: z
              .number()
              .int()
              .describe('Exact count of staged rows, including dated nulls.'),
            series_count: z
              .number()
              .int()
              .describe('Exact count of series, including empty windows.'),
            series: z.array(seriesSchema).describe('Page of the table’s series manifest.'),
            next_cursor: z
              .string()
              .optional()
              .describe('Continuation for the named table and the same limit.'),
          })
          .describe('Staged table and one page of its series manifest.'),
      )
      .describe('Staged table metadata and series manifests.'),
    attribution: z.string().describe('Source credits for all tables on the canvas.'),
  }),
  errors: [
    {
      reason: 'invalid_cursor',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The manifest cursor is missing its table name or differs from the current request.',
      recovery: 'Pass the table_name that returned the cursor, or start again without the cursor.',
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
  ],
  handler(input, ctx) {
    if (input.cursor !== undefined && input.table_name === undefined) {
      throw ctx.fail('invalid_cursor', 'A series manifest cursor requires its table_name.');
    }
    const limit = Math.min(input.limit, 100);
    return withBojCanvas(input.canvas_id, ctx, async (instance, manifests) => {
      const metadata = await instance.describe({
        ...(input.table_name !== undefined && { tableName: input.table_name }),
        signal: ctx.signal,
      });
      if (input.table_name !== undefined && metadata.length === 0) throw missingBojCanvasTable();
      const tables = metadata.map((table) => {
        const manifest = manifests.get(table.name);
        if (!manifest) throw internalError('Missing BOJ series manifest for staged table.');
        const request = ['manifest', instance.tenantId, instance.canvasId, table.name, limit];
        const offset = decodeBojCanvasCursor(request, input.cursor);
        const series = manifest.slice(offset, offset + limit).map((entry) => ({
          ...entry,
          qualified_code: qualifiedCode(entry.db, entry.code),
        }));
        const next = offset + series.length;
        return {
          table_name: table.name,
          columns: table.columns.map((column) => ({
            name: column.name,
            type: column.engineType ?? column.type,
            ...(column.nullable !== undefined && { nullable: column.nullable }),
          })),
          row_count: table.rowCount,
          series_count: manifest.length,
          series,
          ...(next < manifest.length && { next_cursor: encodeBojCanvasCursor(request, next) }),
        };
      });
      return {
        canvas_id: instance.canvasId,
        expires_at: instance.expiresAt,
        totalCount: tables.reduce((total, table) => total + table.series_count, 0),
        requested_limit: input.limit,
        applied_limit: limit,
        tables,
        attribution: canvasAttribution(manifests),
      };
    });
  },
  format: (result) => [{ type: 'text', text: JSON.stringify(result) }],
});
