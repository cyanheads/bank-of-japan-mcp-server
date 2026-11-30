/** Catalog row shape, persisted generation metadata, and shared lookup predicates. */
import { z } from '@cyanheads/mcp-ts-core';
import { validationError } from '@cyanheads/mcp-ts-core/errors';
import type { MetadataRow } from './boj-client.js';
import { parseFrequency } from './boj-period.js';

export const catalogRowSchema = z.object({
  db: z.string().describe('BOJ database code'),
  code: z.string().describe('Bare BOJ series code, blank on a hierarchy header'),
  name: z.string().describe('Published English series or hierarchy name'),
  nameJa: z.string().describe('Published Japanese series or hierarchy name'),
  unit: z.string().describe('Published English unit'),
  unitJa: z.string().describe('Published Japanese unit'),
  category: z.string().describe('Published English category'),
  categoryJa: z.string().describe('Published Japanese category'),
  notes: z.string().describe('Published English notes or note references'),
  notesJa: z.string().describe('Published Japanese notes or note references'),
  frequency: z.string().describe('Published native frequency code, blank on a hierarchy header'),
  layer: z
    .array(z.number().int().nonnegative().describe('BOJ hierarchy position, zero when absent'))
    .length(5)
    .describe('Five ordered BOJ hierarchy positions'),
  start: z.string().describe('First recorded period in the native BOJ format'),
  end: z.string().describe('Last recorded period in the native BOJ format'),
  lastUpdate: z.string().describe('Published series revision date'),
  ordinal: z
    .number()
    .int()
    .positive()
    .describe('One-based position in the BOJ metadata export, including headers'),
  discontinued: z
    .boolean()
    .describe('Whether the English series name carries the discontinued prefix'),
});

export type CatalogRow = z.infer<typeof catalogRowSchema>;
export type SeriesMetadata = CatalogRow & { publication: string };

/** The database-scoped spelling accepted by BOJ data requests. */
export function qualifiedCode(db: string, code: string): string {
  return `${db}'${code}`;
}

export const generationSchema = z.object({
  db: z.string(),
  id: z.string().uuid(),
  publication: z.string(),
  refreshedAt: z.string().datetime(),
  count: z.number().int().nonnegative(),
  frequencies: z.array(z.string()),
});

export type CatalogGeneration = z.infer<typeof generationSchema>;
export type LayerPosition = number | '*';

export interface CatalogFilter {
  activeOnly?: boolean;
  codes?: readonly string[];
  exact?: string | undefined;
  exactMode?: 'only' | 'exclude';
  frequency?: string | undefined;
  headers?: boolean;
  layer?: readonly LayerPosition[];
  tokens?: readonly string[];
  uniqueCodes?: boolean;
}

export interface BranchRows {
  availableFrequencies: string[];
  exists: boolean;
  hasRepeatedSeries: boolean;
  rows: SeriesMetadata[];
  selectedTotal: number;
  total: number;
}

export interface CatalogStorage {
  branch(
    generation: CatalogGeneration,
    layer: readonly LayerPosition[],
    frequency: string,
    limit: number,
    offset: number,
    signal: AbortSignal,
  ): Promise<BranchRows> | BranchRows;
  close(): Promise<void>;
  generation(db: string): CatalogGeneration | undefined | Promise<CatalogGeneration | undefined>;
  replace(db: string, signal: AbortSignal, force: boolean, checkpoint?: string): Promise<void>;
  select(
    generation: CatalogGeneration,
    filter: CatalogFilter,
    limit: number,
    offset: number,
    signal: AbortSignal,
  ): { rows: SeriesMetadata[]; total: number } | Promise<{ rows: SeriesMetadata[]; total: number }>;
  verify(): Promise<void>;
}

export function generationChanged() {
  return validationError(
    'The catalog generation changed during the request. Repeat the original call without a cursor.',
    { reason: 'cursor_expired', recovery: { hint: 'Repeat the original call without a cursor.' } },
  );
}

export function refreshDay(at = Date.now()): string {
  // 09:00 JST coincides with 00:00 UTC year-round.
  return new Date(at).toISOString().slice(0, 10);
}

/** NFKC folds full-width forms while literal matching preserves punctuation. */
export function normalizeSearch(value: string): string {
  return value.normalize('NFKC').toLowerCase();
}

export function searchText(row: CatalogRow): string {
  return [row.name, row.nameJa, row.category, row.categoryJa, row.notes, row.notesJa]
    .map(normalizeSearch)
    .join('\n');
}

export function toCatalogRow(db: string, row: MetadataRow): CatalogRow {
  const code = row.SERIES_CODE.toUpperCase();
  return {
    db,
    code,
    name: row.NAME_OF_TIME_SERIES,
    nameJa: row.NAME_OF_TIME_SERIES_J,
    unit: row.UNIT,
    unitJa: row.UNIT_J,
    category: row.CATEGORY,
    categoryJa: row.CATEGORY_J,
    notes: row.NOTES,
    notesJa: row.NOTES_J,
    frequency: code ? parseFrequency(row.FREQUENCY) : '',
    layer: [row.LAYER1, row.LAYER2, row.LAYER3, row.LAYER4, row.LAYER5],
    start: row.START_OF_THE_TIME_SERIES,
    end: row.END_OF_THE_TIME_SERIES,
    lastUpdate: row.LAST_UPDATE,
    ordinal: row.ordinal,
    discontinued: /^\(discontinued\)/i.test(row.NAME_OF_TIME_SERIES.trimStart()),
  };
}

export function matchesFrequency(native: string, requested: string): boolean {
  return native === requested || (requested === 'W' && /^W[0-6]$/.test(native));
}

export function matchesLayer(row: CatalogRow, layer: readonly LayerPosition[]): boolean {
  return layer.every((position, index) =>
    position === '*' ? (row.layer[index] ?? 0) > 0 : row.layer[index] === position,
  );
}

export function matchesCatalogRow(row: CatalogRow, filter: Omit<CatalogFilter, 'codes'>): boolean {
  if (Boolean(filter.headers) !== (row.code === '')) return false;
  if (filter.activeOnly && row.discontinued) return false;
  if (filter.frequency && !matchesFrequency(row.frequency, filter.frequency)) return false;
  if (filter.layer && !matchesLayer(row, filter.layer)) return false;
  if (filter.exactMode === 'only') return row.code === filter.exact;
  if (filter.exactMode === 'exclude' && row.code === filter.exact) return false;
  if (!filter.tokens?.length) return true;
  const haystack = searchText(row);
  return filter.tokens.every((token) => haystack.includes(token));
}
