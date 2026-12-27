/** Catalog row shape, persisted generation metadata, and shared lookup predicates. */
import { z } from '@cyanheads/mcp-ts-core';
import { validationError } from '@cyanheads/mcp-ts-core/errors';
import { foldedText, type SearchRanks, type SearchTerm } from './boj-catalog-search.js';
import type { MetadataRow } from './boj-client.js';
import { parseFrequency } from './boj-period.js';

export const catalogRowSchema = z.object({
  db: z.string().describe('BOJ database code'),
  code: z.string().describe('Bare BOJ series code, blank on headers'),
  name: z.string().describe('Published English series or header name'),
  nameJa: z.string().describe('Published Japanese series or header name'),
  unit: z.string().describe('Published English unit'),
  unitJa: z.string().describe('Published Japanese unit'),
  category: z.string().describe('Published English category'),
  categoryJa: z.string().describe('Published Japanese category'),
  notes: z.string().describe('Published English notes or references'),
  notesJa: z.string().describe('Published Japanese notes or references'),
  frequency: z.string().describe('Native BOJ frequency code, blank on headers'),
  layer: z
    .array(z.number().int().nonnegative().describe('Hierarchy position, zero if absent'))
    .length(5)
    .describe('Five ordered BOJ hierarchy positions'),
  start: z
    .string()
    .describe(
      'Compact BOJ start. Annual YYYY, half-year YYYYHH, quarter YYYYQQ, month YYYYMM, week/day YYYYMMDD.',
    ),
  end: z
    .string()
    .describe(
      'Compact BOJ end. Annual YYYY, half-year YYYYHH, quarter YYYYQQ, month YYYYMM, week/day YYYYMMDD.',
    ),
  lastUpdate: z.string().describe('Published series revision date'),
  ordinal: z.number().int().positive().describe('One-based BOJ metadata row, including headers'),
  discontinued: z.boolean().describe('English name has the discontinued prefix'),
});

export type CatalogRow = z.infer<typeof catalogRowSchema>;
export type SeriesMetadata = CatalogRow & { publication: string };
export type SearchSeries = SeriesMetadata & { other_layers?: number[][] };

/** Collect each additional hierarchy path once in source order for this database's page. */
export function pageLayers(rows: readonly SearchSeries[]) {
  const entries = new Map(
    rows.map((row) => [row.code, { row, seen: new Set([row.layer.join('.')]) }]),
  );
  return (code: string, layer: number[]) => {
    const entry = entries.get(code);
    if (!entry) return;
    const path = layer.join('.');
    if (entry.seen.has(path)) return;
    entry.seen.add(path);
    entry.row.other_layers ??= [];
    entry.row.other_layers.push(layer);
  };
}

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
  metadataOnly?: boolean;
  ordinals?: readonly number[];
  terms?: readonly SearchTerm[];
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
  addLayers(
    snapshot: CatalogGeneration,
    rows: readonly SearchSeries[],
    signal: AbortSignal,
  ): void | Promise<void>;
  branch(
    generation: CatalogGeneration,
    layer: readonly LayerPosition[],
    frequency: string,
    limit: number,
    offset: number,
    signal: AbortSignal,
  ): Promise<BranchRows> | BranchRows;
  close(): Promise<void>;
  exists(
    snapshot: CatalogGeneration,
    layer: readonly number[],
    signal: AbortSignal,
  ): boolean | Promise<boolean>;
  generation(db: string): CatalogGeneration | undefined | Promise<CatalogGeneration | undefined>;
  rank(
    snapshot: CatalogGeneration,
    filter: CatalogFilter & { terms: readonly SearchTerm[] },
    signal: AbortSignal,
  ): SearchRanks | Promise<SearchRanks>;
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
    'The catalog generation changed. Repeat the original call without a cursor.',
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

export function matchesCatalogRow(
  row: CatalogRow,
  filter: Omit<CatalogFilter, 'codes'>,
  folded?: string,
): boolean {
  if (Boolean(filter.headers) !== (row.code === '')) return false;
  if (filter.activeOnly && row.discontinued) return false;
  if (filter.frequency && !matchesFrequency(row.frequency, filter.frequency)) return false;
  if (filter.layer && !matchesLayer(row, filter.layer)) return false;
  if (filter.exactMode === 'only') return row.code === filter.exact;
  if (filter.exactMode === 'exclude' && row.code === filter.exact) return false;
  if (filter.terms?.length) {
    const text = folded ?? foldedText(row);
    return filter.terms.every(
      ({ code, alternatives }) =>
        row.code.includes(code) || alternatives.some(({ phrase }) => text.includes(phrase)),
    );
  }
  if (!filter.tokens?.length) return true;
  const haystack = searchText(row);
  return filter.tokens.every(
    (token) =>
      haystack.includes(token) || (!filter.metadataOnly && row.code.includes(token.toUpperCase())),
  );
}
