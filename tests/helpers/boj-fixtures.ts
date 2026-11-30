/** Wire fixtures for BOJ responses and assertions for both MCP result surfaces. */
import { z } from '@cyanheads/mcp-ts-core';
import type { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { expect } from 'vitest';

const envelope = {
  STATUS: 200,
  MESSAGEID: 'M181000I',
  MESSAGE: '',
  DATE: '2026-11-30T9:00:00+09:00',
};

export function metadataRow(code: string, fields: Record<string, string | number> = {}) {
  return {
    SERIES_CODE: code,
    NAME_OF_TIME_SERIES: 'Exchange rate',
    NAME_OF_TIME_SERIES_J: '為替レート',
    UNIT: 'Yen',
    UNIT_J: '',
    CATEGORY: 'Foreign exchange',
    CATEGORY_J: '',
    FREQUENCY: code ? 'MONTHLY' : '',
    LAST_UPDATE: code ? 20261130 : '',
    LAYER1: 1,
    LAYER2: 2,
    LAYER3: 0,
    LAYER4: 0,
    LAYER5: 0,
    START_OF_THE_TIME_SERIES: code ? 202601 : '',
    END_OF_THE_TIME_SERIES: code ? 202610 : '',
    NOTES: '',
    NOTES_J: '',
    ...fields,
  };
}

export function metadataResponse(db: string, rows: ReturnType<typeof metadataRow>[]) {
  return Response.json({ ...envelope, DB: db, RESULTSET: rows });
}

export function dataRow(
  code: string,
  frequency: string,
  dates: (string | number | null)[],
  values: (number | null)[],
) {
  return {
    SERIES_CODE: code,
    NAME_OF_TIME_SERIES: code,
    UNIT: 'Percent per annum',
    FREQUENCY: frequency,
    LAST_UPDATE: 20261130,
    VALUES: { SURVEY_DATES: dates, VALUES: values },
  };
}

export function dataResponse(url: URL, rows: ReturnType<typeof dataRow>[], fields = {}) {
  const parameters = Object.fromEntries(
    [...url.searchParams].map(([name, value]) => [name.toUpperCase(), value]),
  );
  for (const [index, value] of (url.searchParams.get('layer') ?? '').split(',').entries()) {
    parameters[`LAYER${index + 1}`] = value;
  }
  return Response.json({
    ...envelope,
    PARAMETER: parameters,
    RESULTSET: rows,
    NEXTPOSITION: null,
    ...fields,
  });
}

type Result = Awaited<ReturnType<typeof runToolContract>>;

export function resultPayload<T extends object>(result: Result, parse: (input: unknown) => T) {
  expect(result.isError).not.toBe(true);
  const fields = z.record(z.string(), z.unknown()).parse(result.structuredContent);
  const { notice, ...payload } = fields;
  const [block, ...trailer] = result.content;
  if (block?.type !== 'text') throw new Error('Expected a JSON text result');
  expect(JSON.parse(block.text)).toEqual(payload);
  const output = parse(payload);
  if (typeof notice === 'string') {
    expect(trailer).toEqual([{ type: 'text', text: expect.stringContaining(`> ${notice}`) }]);
    return { ...output, notice };
  }
  expect(trailer).toEqual([]);
  return output;
}

export function expectToolError(result: Result, reason: string, hint?: string) {
  expect(result.isError).toBe(true);
  expect(result.structuredContent).toMatchObject({
    error: { data: { reason, ...(hint && { recovery: { hint: expect.stringContaining(hint) } }) } },
  });
  expect(result.content).toEqual(
    expect.arrayContaining([{ type: 'text', text: expect.stringContaining(reason) }]),
  );
  if (hint) {
    expect(result.content).toEqual(
      expect.arrayContaining([{ type: 'text', text: expect.stringContaining(hint) }]),
    );
  }
}
