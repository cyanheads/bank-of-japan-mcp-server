/**
 * @fileoverview Tankan discovery through published labels, shorthand and ambiguous selections.
 * @module tests/integration/boj-discovery-tankan
 */
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { expect, it } from 'vitest';
import { bojGetTankan } from '@/mcp-server/tools/definitions/boj-get-tankan.tool.js';
import { selector } from '@/services/boj-tankan-selector.js';
import { expectToolError } from '../helpers/boj-fixtures.js';

it.each([
  ['Iron & Steel', 'Real estate,Goods rental & Leasing'],
  ['iron and steel', 'Real estate, Goods rental & Leasing'],
])('resolves %s and %s before reporting an ambiguous size', async (first, second) => {
  const result = await runToolContract(bojGetTankan, {
    industries: [first, second],
    sizes: ['enterprises'],
  });
  expectToolError(result, 'invalid_tankan_dimension', 'dimension size');
  expect(result.structuredContent).toMatchObject({
    error: { data: { value: 'enterprises', total_candidates: 4 } },
  });
});

it('normalizes published Tankan labels and shortcuts alike', () => {
  expect(selector('industry', 'iron and steel')).toBe('1110');
  expect(selector('industry', 'Real estate, Goods rental & Leasing')).toBe('2019');
  expect(selector('industry', '１１１０')).toBe('1110');
  expect(selector('series_type', 'D.I.')).toBe('G');
  expect(selector('series_type', 'year-on-year change')).toBe('C');
  expect(selector('series_type', 'year–on–year change')).toBe('C');
  expect(selector('frequency', 'semiannual(sep)')).toBe('FH');
  expect(selector('frequency', 'annual(mar)')).toBe('FY');
  expect(selector('frequency', 'Annual （MAR）')).toBe('FY');
  expect(() => selector('size', '...')).toThrow('does not identify a single code');
});
