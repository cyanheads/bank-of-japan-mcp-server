/**
 * @fileoverview Punctuation folding shared by catalog queries, indexes and Tankan selectors.
 * @module services/boj-catalog-search
 */
import { validationError } from '@cyanheads/mcp-ts-core/errors';
import type { CatalogRow } from './boj-catalog-model.js';
import { type NativeFrequency, periodDates, recordedPeriod } from './boj-period.js';

// Consume initials only at a word boundary. Retain the trailing dot as a separator.
const initials = /(?<![\p{L}\p{M}\p{N}])[a-z](?:\.[a-z])+(?![\p{L}\p{M}\p{N}])/gu;

/** Fold a single field. Keeping the field boundaries separate prevents cross-field phrases. */
export function foldSearch(value: string): string {
  return value
    .normalize('NFKC')
    .toLowerCase()
    .replace(initials, (word) => word.replaceAll('.', ''))
    .replaceAll('&', ' and ')
    .replace(/[\p{P}\s]+/gu, ' ')
    .trim();
}

const expansions = new Map([
  ['usd', 'US dollar'],
  ['eur', 'Euro'],
  ['jpy', 'Yen'],
  ['cgpi', 'Corporate Goods Price Index'],
  ['sppi', 'Services Producer Price Index'],
  ['reer', 'Real Effective Exchange Rate'],
  ['neer', 'Nominal Effective Exchange Rate'],
  ['bop', 'Balance of Payments'],
  ['iip', 'International Investment Position'],
  ['fdi', 'Direct Investment'],
]);
const pair = /(?<!\S)(usd|eur|jpy)\s*\/\s*(usd|eur|jpy)(?!\S)/gu;
const words = (text: string) => text.match(/[\p{L}\p{M}\p{N}]+/gu) ?? [];

function alternative(phrase: string) {
  return { phrase, words: words(phrase) };
}

/** A token can match the literal code fragment or any one contiguous metadata phrase. */
export interface SearchTerm {
  alternatives: ReturnType<typeof alternative>[];
  code: string;
}

/** Compile the query once, after recognizing identifiers and legacy continuations. */
export function searchTerms(query: string) {
  const tokens = query.normalize('NFKC').toLowerCase().replace(pair, '$1 $2').split(/\s+/u);
  const expanded: string[] = [];
  const terms: SearchTerm[] = [];
  for (const token of new Set(tokens)) {
    const folded = foldSearch(token);
    if (!folded && !/[%@_]/.test(token)) continue;
    const code = token.toUpperCase();
    const alternatives = [];
    if (folded) {
      // The padded field boundaries also match initials at the start and end of a field.
      const dotted = /^\p{P}*(?:[a-z]\.)+[a-z]\p{P}*$/u.test(token);
      alternatives.push(alternative(dotted ? ` ${folded} ` : folded));
    }
    const expansion = expansions.get(token);
    if (expansion) {
      expanded.push(`${code} → ${expansion}`);
      // Euro is a currency. Europe remains a literal "eur" match.
      alternatives.push(alternative(token === 'eur' ? ' euro ' : expansion.toLowerCase()));
    }
    terms.push({ code, alternatives });
  }
  if (!terms.length)
    throw validationError('The query has no searchable terms.', { reason: 'invalid_query' });
  return { terms, expanded };
}

/** Separate source fields with newlines so a contiguous phrase cannot span two labels. */
export function foldedText(row: CatalogRow): string {
  return ` ${[row.name, row.category, row.nameJa, row.categoryJa, row.notes, row.notesJa].map(foldSearch).join(' \n ')} `;
}

/** Search across both age groups globally, preserving source order inside each tier. */
export const rankOrder = [
  'whole',
  'prefix',
  'substring',
  'oldWhole',
  'oldPrefix',
  'oldSubstring',
] as const;
export type SearchRanks = Record<(typeof rankOrder)[number], number[]>;

/** Only ordinals are retained until all databases have contributed their ranks. */
export function emptyRanks(): SearchRanks {
  return { whole: [], prefix: [], substring: [], oldWhole: [], oldPrefix: [], oldSubstring: [] };
}

function older(row: Pick<CatalogRow, 'frequency' | 'end' | 'discontinued'>, publication: string) {
  if (row.discontinued) return true;
  const { frequency } = row;
  const { period } = recordedPeriod(row.end, frequency as NativeFrequency);
  if (!period) return false;
  const { period_end } = periodDates(frequency, period);
  const years =
    frequency === 'CH' || frequency === 'FH' || frequency === 'CY' || frequency === 'FY' ? 2 : 1;
  // The publication timestamp is always +09:00. Compare calendar days, not UTC instants.
  const year = Number(publication.slice(0, 4)) - years;
  const day = publication.slice(4, 10);
  return period_end < `${year}${day === '-02-29' ? '-02-28' : day}`;
}

/** Rank the words of a matched phrase, without granting name credit to a code-only token. */
export function searchRank(
  row: Pick<CatalogRow, 'frequency' | 'end' | 'discontinued'>,
  publication: string,
  folded: string,
  terms: readonly SearchTerm[],
): keyof SearchRanks {
  const [name = '', category = ''] = folded.split('\n', 2);
  const names = words(name);
  const categories = words(category);
  const old = older(row, publication);
  const everyTerm = (match: (token: string) => boolean) =>
    terms.every(({ alternatives }) =>
      alternatives.some(
        ({ phrase, words }) => words.length > 0 && folded.includes(phrase) && words.every(match),
      ),
    );
  if (everyTerm((token) => names.some((word) => word === token || word === `${token}s`)))
    return old ? 'oldWhole' : 'whole';
  if (
    everyTerm(
      (token) =>
        names.some((word) => word.startsWith(token)) ||
        categories.some((word) => word.startsWith(token)),
    )
  )
    return old ? 'oldPrefix' : 'prefix';
  return old ? 'oldSubstring' : 'substring';
}
