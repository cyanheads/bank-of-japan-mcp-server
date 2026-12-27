/**
 * @fileoverview Retrieve policy-related rates and page effective basic-rate changes.
 * @module mcp-server/tools/definitions/boj-get-policy-rates
 */
import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { BOJ_ATTRIBUTION } from '@/services/boj-databases.js';
import { POLICY_CREDIT } from '@/services/boj-policy-pages.js';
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
    'Get the published BOJ guideline, next meeting, deposit facility rate, realized overnight call rates, and basic discount and loan rate with changes newest first. See boj_list_reference topic policy_meetings for statements and release dates.',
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
      .describe('BOJ guideline quoted from the home page or an explicit availability notice.'),
    next_meeting: z
      .object({
        start_date: z.string().describe('First meeting date in Japan, YYYY-MM-DD.'),
        end_date: z.string().describe('Final meeting date in Japan, YYYY-MM-DD.'),
      })
      .nullable()
      .describe('Next Monetary Policy Meeting, or null if unavailable.'),
    deposit_facility_rate: z
      .object({
        value: z.number().describe('Interest rate applied to the Complementary Deposit Facility.'),
        unit: z.literal('percent').describe('Rate unit.'),
        effective_date: z.string().describe('Effective date, YYYY-MM-DD.'),
      })
      .nullable()
      .describe('Current deposit facility rate and effective date, or null if unavailable.'),
    policy_source: z
      .string()
      .describe('Official source URL for the guideline, deposit facility and next meeting.'),
    policy_unavailable: z
      .array(
        z
          .enum(['guideline', 'next_meeting', 'deposit_facility_rate'])
          .describe('Unavailable field.'),
      )
      .describe('Fields that could not be read from the BOJ home page.'),
    truncated: z.boolean().describe('Whether more change events follow this page.'),
    attribution: z.string().describe('Bank of Japan source credit.'),
  }),
  enrichment: pageNotice,
  errors: [
    {
      reason: 'upstream_timeout',
      thrownBy: 'service',
      code: JsonRpcErrorCode.Timeout,
      when: 'BOJ rate exports exceeded the request deadline.',
      recovery: 'Retry the same request after BOJ exports respond.',
      retryable: true,
    },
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
      attribution: `${BOJ_ATTRIBUTION} ${POLICY_CREDIT}`,
    };
  },
  format: (result) => [{ type: 'text', text: JSON.stringify(result) }],
});
