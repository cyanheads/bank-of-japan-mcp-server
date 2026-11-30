/**
 * @fileoverview Opt-in deletion of staged BOJ tables.
 * @module mcp-server/tools/definitions/boj-dataframe-drop
 */

import { disabledTool, tool, z } from '@cyanheads/mcp-ts-core';
import { CanvasIdSchema } from '@cyanheads/mcp-ts-core/canvas';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { dropBojCanvasTable } from '@/services/boj-canvas.js';
import { BOJ_ATTRIBUTION } from '@/services/boj-databases.js';

/** Destructive definition, advertised only when the deployment opts in. */
export const bojDataframeDrop = tool('boj_dataframe_drop', {
  description: 'Remove a staged table and its series manifest from an existing BOJ canvas.',
  annotations: {
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: true,
    openWorldHint: false,
  },
  input: z.object({
    canvas_id: CanvasIdSchema,
    table_name: z.string().min(1).describe('Name of the staged table to remove.'),
  }),
  output: z.object({
    canvas_id: CanvasIdSchema,
    table_name: z.string().describe('Name of the requested table.'),
    removed: z.boolean().describe('Whether the table existed and was removed.'),
    attribution: z.string().describe('Bank of Japan source credit.'),
  }),
  errors: [
    {
      reason: 'canvas_unavailable',
      thrownBy: 'service',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: 'The deployment has no usable DuckDB canvas.',
      recovery: 'Use a supported npm or HTTP deployment with DuckDB and canvas enabled.',
    },
  ],
  async handler(input, ctx) {
    return {
      canvas_id: input.canvas_id,
      table_name: input.table_name,
      removed: await dropBojCanvasTable(input.canvas_id, input.table_name, ctx),
      attribution: BOJ_ATTRIBUTION,
    };
  },
  format: (result) => [{ type: 'text', text: JSON.stringify(result) }],
});

/** Include the destructive tool in discovery only when the deployment opts in. */
export function createBojDataframeDropTool(enabled: boolean) {
  return enabled
    ? bojDataframeDrop
    : disabledTool(bojDataframeDrop, {
        reason: 'Removing staged tables is disabled on this deployment.',
        hint: 'BOJ_DATAFRAME_DROP_ENABLED=true',
      });
}
