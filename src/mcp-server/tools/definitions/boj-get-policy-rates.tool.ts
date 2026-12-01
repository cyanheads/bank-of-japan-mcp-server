/**
 * @fileoverview Retrieve policy-related rates and page effective basic-rate changes.
 * @module mcp-server/tools/definitions/boj-get-policy-rates
 */
import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { BOJ_ATTRIBUTION } from '@/services/boj-databases.js';
import { getPolicyRates } from '@/services/boj-policy-rates.js';
import { optionalText, pageNotice, qualifiedCodeSchema, readAnnotations } from '../boj-schemas.js';

const event = z
  .object({
    date: z.string().describe('Effective calendar date.'),
    value: z.number().describe('Basic rate in percent per annum.'),
  })
  .describe('Dated basic discount and loan rate.');
export const bojGetPolicyRates = tool('boj_get_policy_rates', {
  description:
    'Get realized overnight call rates, the latest basic discount and loan rate, and a newest-first history of basic-rate changes.',
  annotations: readAnnotations,
  input: z.object({
    limit: z
      .number()
      .int()
      .positive()
      .default(25)
      .describe('Change events per page, capped at 100.'),
    cursor: optionalText('Next cursor from a prior page with the same limit.'),
  }),
  output: z.object({
    rates: z
      .array(
        z
          .object({
            db: z.string().describe('BOJ database.'),
            code: z.string().describe('Series code.'),
            qualified_code: qualifiedCodeSchema,
            name: z.string().describe('BOJ series name.'),
            frequency: z.string().describe('Native frequency.'),
            unit: z.string().describe('Unit of the rate.'),
            date: z.string().nullable().describe('Latest non-null period.'),
            value: z.number().nullable().describe('Latest non-null rate.'),
            last_update: z.string().describe('Source revision date.'),
          })
          .describe('Latest published policy-related rate.'),
      )
      .describe('Daily and monthly rates at their individual latest dates.'),
    baseline: event.nullable().describe('First observed basic rate before the listed changes.'),
    changes: z.array(event).describe('Basic-rate changes, most recent first.'),
    total: z.number().describe('Total changes excluding the baseline.'),
    has_more: z.boolean().describe('More changes follow.'),
    next_cursor: z.string().nullable().describe('Resume with the same limit.'),
    guideline: z
      .string()
      .describe('Relationship between realized rates and the monetary policy guideline.'),
    truncated: z.boolean().describe('Whether more change events follow this page.'),
    attribution: z.string().describe('Bank of Japan source credit.'),
  }),
  enrichment: pageNotice,
  errors: [
    {
      reason: 'invalid_cursor',
      thrownBy: 'service',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The cursor differs from this request or source revision.',
      recovery: 'Restart without the cursor and use the new continuation with the same inputs.',
    },
    {
      reason: 'upstream_unavailable',
      thrownBy: 'service',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: 'BOJ could not return the policy rate export.',
      recovery: 'Retry after the BOJ export becomes available.',
    },
  ],
  async handler({ limit, cursor }, ctx) {
    const result = await getPolicyRates(Math.min(limit, 100), cursor, ctx.signal);
    if (limit > 100) ctx.enrich.notice(`Requested ${limit} changes; showing up to 100 per page.`);
    return {
      ...result,
      truncated: result.has_more,
      attribution: BOJ_ATTRIBUTION,
    };
  },
  format: (result) => [{ type: 'text', text: JSON.stringify(result) }],
});
