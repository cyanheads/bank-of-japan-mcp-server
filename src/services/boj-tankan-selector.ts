/**
 * @fileoverview Resolve a Tankan code or label, preserving ambiguous published candidates.
 * @module services/boj-tankan-selector
 */
import { validationError } from '@cyanheads/mcp-ts-core/errors';
import { foldSearch } from './boj-catalog-search.js';
import { TANKAN_REFERENCE, type TankanDimension } from './boj-tankan-codebook.js';

const CANDIDATE_LIMIT = 5;
const aliases: Partial<Record<TankanDimension, Record<string, string>>> = {
  size: { large: '1', medium: '2', small: '3', all: '0' },
  series_type: {
    di: 'G',
    level: 'A',
    'yen level': 'A',
    'reporting companies': 'B',
    'year-on-year change': 'C',
    'revision rate': '2',
    'answer shares': 'F',
  },
  aggregation: { simple: 'F', 'simple aggregate': 'F', 'population estimate': 'G' },
  frequency: {
    q: 'CQ',
    quarterly: 'CQ',
    'fiscal half': 'FH',
    'fiscal year': 'FY',
    'semiannual(sep)': 'FH',
    'annual(mar)': 'FY',
  },
  horizon: { actual: '0', march: '5', june: '4', september: '3', december: '2' },
  industry: { manufacturers: '1000', nonmanufacturers: '2000', nonmanufacturing: '2000' },
};

/** Require one unambiguous code across all matching groups. */
export function selector(dimension: TankanDimension, input: string): string {
  const key = foldSearch(input);
  const literal = input.normalize('NFKC').trim().toLowerCase();
  const shortcut = Object.entries(aliases[dimension] ?? {}).find(
    ([label]) => foldSearch(label) === key,
  )?.[1];
  if (shortcut !== undefined) return shortcut;
  const entries = TANKAN_REFERENCE.filter((entry) => entry.dimension === dimension);
  const exact = entries.filter(
    ({ code, label }) => code.toLowerCase() === literal || (key && foldSearch(label) === key),
  );
  // The same label can denote one code across several groups, or distinct codes.
  const first = exact[0];
  if (first && exact.every((entry) => entry.code === first.code)) return first.code;
  const matches = key ? entries.filter(({ label }) => foldSearch(label).includes(key)) : [];
  const candidates = matches.slice(0, CANDIDATE_LIMIT).map(({ code, label, group }) => ({
    code,
    label,
    ...(group && { group }),
  }));
  const suggestions = candidates.map(
    ({ code, label, group }) => `${code} ${label}${group ? ` (${group})` : ''}`,
  );
  const summary = candidates.length
    ? ` Matching labels (${candidates.length} of ${matches.length}): ${suggestions.join('; ')}.`
    : '';
  throw validationError(
    `Tankan ${dimension} ${JSON.stringify(input)} does not identify a single code.${summary}`,
    {
      reason: 'invalid_tankan_dimension',
      dimension,
      value: input,
      candidates,
      total_candidates: matches.length,
      recovery: {
        hint: `Use boj_list_reference with topic tankan_codes and dimension ${dimension} to find a published code.`,
      },
    },
  );
}
