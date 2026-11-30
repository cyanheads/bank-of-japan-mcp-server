/**
 * @fileoverview Shared caller-facing catalog schemas, result rendering and database selectors.
 * @module mcp-server/tools/boj-schemas
 */
import { z } from '@cyanheads/mcp-ts-core';
import { validationError } from '@cyanheads/mcp-ts-core/errors';
import { catalogRowSchema } from '@/services/boj-catalog-model.js';
import { BOJ_DATABASES } from '@/services/boj-databases.js';
import { wireFrequency } from '@/services/boj-period.js';
export const seriesSchema = catalogRowSchema
  .extend({ publication: z.string().describe('Catalog publication timestamp from BOJ.') })
  .describe('Bilingual series metadata or layer header as published by BOJ.');
export const qualifiedCodeSchema = z
  .string()
  .describe("Database-scoped DB'CODE identifier accepted by boj_get_series_observations.");
export const qualifiedSeriesSchema = seriesSchema
  .extend({ qualified_code: qualifiedCodeSchema })
  .describe('Bilingual metadata and identifiers for one BOJ series.');
export const staleSchema = z
  .array(
    z
      .object({
        db: z.string().describe('Database code.'),
        refreshedAt: z.string().describe('Most recent successful refresh in UTC.'),
        ageMs: z.number().describe('Age of the catalog in milliseconds.'),
      })
      .describe('Older committed database used for this result.'),
  )
  .describe('Databases served from an older catalog generation.');
export const optionalText = (description: string) =>
  z
    .preprocess((v) => (typeof v === 'string' ? v.trim() || undefined : v), z.string().optional())
    .describe(description);
export const attributionSchema = z.string().describe('Bank of Japan source credit.');
export const loadingFields = {
  status: z
    .enum(['ready', 'catalog_loading', 'catalog_unavailable'])
    .describe('Whether the catalog selection is authoritative.'),
  ready: z
    .array(z.string().describe('Database code.'))
    .optional()
    .describe('Available catalog databases while loading.'),
  missing: z
    .array(z.string().describe('Database code.'))
    .optional()
    .describe('Catalog databases still needed for this request.'),
  failed: z
    .array(z.string().describe('Database code.'))
    .optional()
    .describe('Databases whose catalogs could not be loaded.'),
  hint: z.string().optional().describe('How to continue discovery or retry the request.'),
};
export function databaseCode(value: string | undefined) {
  const code = value?.trim().toUpperCase();
  if (!code) return;
  if (!BOJ_DATABASES.some((db) => db.code === code))
    throw validationError('Unknown BOJ database. Use boj_list_reference with topic databases.', {
      reason: 'invalid_database',
    });
  return code;
}
export const FREQUENCY_CODES = [
  'CY',
  'FY',
  'CH',
  'FH',
  'Q',
  'M',
  'W',
  'W0',
  'W1',
  'W2',
  'W3',
  'W4',
  'W5',
  'W6',
  'D',
] as const;
/** Map a BOJ wire label, such as MONTHLY or ANNUAL(MAR), to its native code and WEEKLY to W. */
export function frequencyAlias<T>(value: T) {
  if (typeof value !== 'string') return value;
  const label = value.trim().toUpperCase();
  return label === 'WEEKLY' ? 'W' : (wireFrequency(label) ?? label);
}
export function frequencyCode(value: string | undefined) {
  const code = frequencyAlias(value);
  if (!code) return;
  const selected = FREQUENCY_CODES.find((f) => f === code);
  if (!selected)
    throw validationError('Unknown BOJ frequency. Use boj_list_reference with topic frequencies.', {
      reason: 'invalid_frequency',
    });
  return selected;
}
export function catalogHint(status: 'catalog_loading' | 'catalog_unavailable') {
  return status === 'catalog_loading'
    ? 'The catalog is loading. Retry the same call after the named databases finish.'
    : 'Some database catalogs could not be loaded. Retry the call or choose a ready database.';
}
export const readAnnotations = {
  readOnlyHint: true,
  idempotentHint: true,

  openWorldHint: true,
};

export const pageNotice = {
  notice: z
    .string()
    .optional()
    .describe('Page-size adjustment when the requested limit exceeds the cap.'),
};
