/** src/services/boj-client.ts — paced BOJ requests and validation of upstream pages. */
import { randomUUID } from 'node:crypto';
import { addAbortListener } from 'node:events';
import { type FileHandle, open, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { z } from '@cyanheads/mcp-ts-core';
import {
  McpError,
  rateLimited,
  serializationError,
  serviceUnavailable,
  timeout,
  validationError,
} from '@cyanheads/mcp-ts-core/errors';
import { BoundedCache } from '@cyanheads/mcp-ts-core/utils';
import { JSONParser, TokenType } from '@streamparser/json';
import {
  type BranchFrequency,
  type NativeFrequency,
  parseFrequency,
  parsePeriod,
} from './boj-period.js';

const base = 'https://www.stat-search.boj.or.jp/api/v1/';
const startIntervalMs = 2_000;
const pageDeadlineMs = 25_000;
const metadataDeadlineMs = 180_000;
const pageCache = new BoundedCache<DataPage>({
  name: 'boj-observation-pages',
  ttlMs: 60_000,
  now: () => performance.now(),
  maxEntries: 16,
  // Allow roughly 8 MiB per full 60,000-point page, including series metadata.
  maxBytes: 128 * 1024 * 1024,
});
let nextStart = 0;

type Endpoint = 'getMetadata' | 'getDataCode' | 'getDataLayer';

const stringOrInteger = z.union([z.string(), z.number().int().transform(String)]);
const revision = stringOrInteger.refine((value) => value === '' || /^\d{8}$/.test(value));
const envelopeSchema = z.object({
  STATUS: z.number().int(),
  MESSAGEID: z.string(),
  MESSAGE: z.string(),
  DATE: z.string(),
});
const seriesWireSchema = z.object({
  SERIES_CODE: z.string(),
  NAME_OF_TIME_SERIES: z.string(),
  UNIT: z.string(),
  FREQUENCY: z.string(),
  LAST_UPDATE: revision,
});
const metadataRowSchema = seriesWireSchema.extend({
  NAME_OF_TIME_SERIES_J: z.string(),
  UNIT_J: z.string(),
  CATEGORY_J: z.string(),
  CATEGORY: z.string(),
  LAYER1: z.number().int().nonnegative(),
  LAYER2: z.number().int().nonnegative(),
  LAYER3: z.number().int().nonnegative(),
  LAYER4: z.number().int().nonnegative(),
  LAYER5: z.number().int().nonnegative(),
  START_OF_THE_TIME_SERIES: stringOrInteger,
  END_OF_THE_TIME_SERIES: stringOrInteger,
  NOTES_J: z.string(),
  NOTES: z.string(),
});
const dataSchema = z.object({
  PARAMETER: z.record(z.string(), z.union([stringOrInteger, z.null()])),
  NEXTPOSITION: z
    .union([
      z.number().int().positive(),
      z
        .string()
        .regex(/^[1-9]\d*$/)
        .transform(Number)
        .pipe(z.number().int().positive()),
    ])
    .nullable(),
  RESULTSET: z
    .array(
      seriesWireSchema.extend({
        VALUES: z.object({
          SURVEY_DATES: z.array(stringOrInteger.nullable()),
          VALUES: z.array(z.number().nullable()),
        }),
      }),
    )
    .max(250),
});

export type MetadataRow = z.infer<typeof metadataRowSchema> & { ordinal: number };
export type DataSeries = {
  code: string;
  name: string;
  unit: string;
  frequency: NativeFrequency;
  lastUpdate: string;
  observations: { period: string; value: number | null }[];
};
export type DataPage = {
  date: string;
  nextPosition: number | null;
  series: DataSeries[];
  noData: boolean;
};

type CommonRequest = {
  db: string;
  startDate?: string | undefined;
  endDate?: string | undefined;
  startPosition?: number | undefined;
  fresh?: boolean | undefined;
};
type CodeRequest = CommonRequest & { codes: readonly string[]; frequency: NativeFrequency };
type LayerRequest = CommonRequest & {
  layer: readonly (number | '*')[];
  frequency: BranchFrequency;
  expected: ReadonlyMap<string, NativeFrequency>;
};

function upstreamShape(cause?: unknown) {
  return serializationError(
    'The Bank of Japan returned an invalid or inconsistent export.',
    { reason: 'invalid_upstream_response', retryable: false },
    { cause },
  );
}

function decode<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success) throw upstreamShape(result.error);
  return result.data;
}

function publicationDate(raw: string): string {
  const normalized = raw.replace(/T(\d):/, 'T0$1:');
  if (
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?\+09:00$/.test(normalized) ||
    !Number.isFinite(Date.parse(normalized))
  ) {
    throw upstreamShape();
  }
  return normalized;
}

function checkResult(value: unknown, httpStatus: number, codes?: readonly string[]) {
  const { STATUS, MESSAGEID, MESSAGE, DATE } = decode(envelopeSchema, value);
  if (httpStatus !== STATUS) throw upstreamShape();
  if (STATUS === 200 && (MESSAGEID === 'M181000I' || MESSAGEID === 'M181030I')) {
    return { date: publicationDate(DATE), noData: MESSAGEID === 'M181030I' };
  }
  if (STATUS === 400 && /^M1810(?:0[1-9]|1\d|20)E$/.test(MESSAGEID)) {
    if (MESSAGEID === 'M181013E' || MESSAGEID === 'M181014E') {
      const position = Number(/[:：]\s*(\d+)\s*$/.exec(MESSAGE)?.[1]);
      const code = codes?.[position - 1];
      if (!code) throw upstreamShape();
      throw validationError('The Bank of Japan rejected a series in the observation request.', {
        reason: MESSAGEID === 'M181013E' ? 'upstream_unknown_code' : 'upstream_frequency_mismatch',
        messageId: MESSAGEID,
        position,
        code,
        retryable: false,
      });
    }
    throw validationError('The Bank of Japan rejected the export parameters.', {
      reason: 'upstream_invalid_parameters',
      messageId: MESSAGEID,
      retryable: false,
    });
  }
  if (
    (STATUS === 500 && MESSAGEID === 'M181090S') ||
    (STATUS === 503 && MESSAGEID === 'M181091S')
  ) {
    throw serviceUnavailable('The Bank of Japan could not produce the export.', {
      reason: 'upstream_unavailable',
      messageId: MESSAGEID,
    });
  }
  throw upstreamShape();
}

class TransientFailure extends Error {
  readonly retryAfterMs: number;

  constructor(cause: unknown, retryAfterMs = 0) {
    super('Transient BOJ export failure', { cause });
    this.retryAfterMs = retryAfterMs;
  }
}

async function pause(ms: number, signal: AbortSignal): Promise<void> {
  if (ms === 0) return;
  try {
    await delay(ms, undefined, { signal });
  } catch (error) {
    signal.throwIfAborted();
    throw error;
  }
}

/** Share the BOJ start interval across statistical exports and official policy pages. */
export async function waitForBoj(signal: AbortSignal): Promise<void> {
  for (;;) {
    signal.throwIfAborted();
    const now = performance.now();
    if (now >= nextStart) {
      nextStart = now + startIntervalMs;
      break;
    }
    await pause(nextStart - now, signal);
  }
}

async function startRequest(url: URL, signal: AbortSignal): Promise<Response> {
  await waitForBoj(signal);
  let response: Response;
  try {
    response = await fetch(url, {
      signal,
      redirect: 'error',
      headers: { accept: 'application/json' },
    });
  } catch (error) {
    signal.throwIfAborted();
    if (!(error instanceof TypeError)) throw error;
    throw new TransientFailure(
      serviceUnavailable(
        'The Bank of Japan export could not be reached.',
        { reason: 'upstream_unavailable' },
        { cause: error },
      ),
    );
  }
  return response;
}

async function readJson(response: Response, signal: AbortSignal): Promise<unknown> {
  try {
    return await response.json();
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof TypeError) {
      throw new TransientFailure(
        serviceUnavailable(
          'The Bank of Japan export was interrupted.',
          { reason: 'upstream_unavailable' },
          { cause: error },
        ),
      );
    }
    throw upstreamShape(error);
  }
}

/** Respect BOJ Retry-After headers in seconds or HTTP-date form, bounded by the request budget. */
export function bojRetryAfterMs(response: Response): number {
  const header = response.headers.get('retry-after');
  if (header === null) return 0;
  const wait = /^\d+$/.test(header) ? Number(header) * 1_000 : Date.parse(header) - Date.now();
  return Number.isNaN(wait) ? 0 : Math.min(Math.max(wait, 0), 10_000);
}

async function checkHttp(
  response: Response,
  signal: AbortSignal,
  codes?: readonly string[],
): Promise<void> {
  if (response.status === 200) return;
  const { status } = response;
  if (status === 408 || status === 429 || status >= 500) {
    const wait = bojRetryAfterMs(response);
    let cause =
      status === 429
        ? rateLimited('The Bank of Japan is throttling exports.', {
            reason: 'upstream_rate_limited',
          })
        : status === 408
          ? timeout('The Bank of Japan export timed out.', { reason: 'upstream_timeout' })
          : serviceUnavailable('The Bank of Japan export is temporarily unavailable.', {
              reason: 'upstream_unavailable',
            });
    try {
      const body = await readJson(response, signal);
      checkResult(body, status, codes);
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof McpError && (status === 500 || status === 503)) {
        if (error.data?.messageId === 'M181090S' || error.data?.messageId === 'M181091S')
          cause = error;
      }
    }
    throw new TransientFailure(cause, wait);
  }
  checkResult(await readJson(response, signal), status, codes);
  throw upstreamShape();
}

function makeUrl(endpoint: Endpoint, db: string, options: URLSearchParams): URL {
  const url = new URL(endpoint, base);
  url.search = options.toString();
  url.searchParams.set('db', db.toUpperCase());
  url.searchParams.set('format', 'json');
  url.searchParams.set('lang', endpoint === 'getMetadata' ? 'jp' : 'en');
  return url;
}

async function recover(
  error: unknown,
  attempt: number,
  caller: AbortSignal,
  signal: AbortSignal,
): Promise<void> {
  caller.throwIfAborted();
  if (signal.aborted)
    throw timeout('The Bank of Japan export exceeded its request deadline.', {
      reason: 'upstream_timeout',
    });
  if (!(error instanceof TransientFailure)) throw error;
  if (attempt === 3) throw error.cause;
  try {
    await pause(Math.max(error.retryAfterMs, 1_000 * attempt), signal);
  } catch (cause) {
    caller.throwIfAborted();
    if (!signal.aborted) throw cause;
    throw timeout('The Bank of Japan export exceeded its request deadline.', {
      reason: 'upstream_timeout',
    });
  }
}

function writeJson(parser: JSONParser, chunk?: Uint8Array): void {
  try {
    if (chunk) parser.write(chunk);
    else if (!parser.isEnded) parser.end();
  } catch (error) {
    if (error instanceof McpError) throw error;
    throw upstreamShape(error);
  }
}

async function spoolMetadata(
  body: ReadableStream<Uint8Array>,
  file: FileHandle,
  signal: AbortSignal,
): Promise<void> {
  const reader = body.getReader();
  const cancel = () => reader.cancel().catch(() => {});
  using _listener = addAbortListener(signal, cancel);
  let ended = false;
  let position = 0;
  try {
    for (;;) {
      signal.throwIfAborted();
      const chunk = await reader.read().catch((error: unknown) => {
        signal.throwIfAborted();
        throw new TransientFailure(
          serviceUnavailable(
            'The Bank of Japan metadata download was interrupted.',
            { reason: 'upstream_unavailable' },
            { cause: error },
          ),
        );
      });
      signal.throwIfAborted();
      if (chunk.done) {
        ended = true;
        return;
      }
      let offset = 0;
      while (offset < chunk.value.byteLength) {
        const { bytesWritten } = await file.write(
          chunk.value,
          offset,
          chunk.value.byteLength - offset,
          position,
        );
        if (bytesWritten === 0) throw new Error('The BOJ metadata spool write made no progress.');
        offset += bytesWritten;
        position += bytesWritten;
        signal.throwIfAborted();
      }
    }
  } finally {
    if (!ended) await cancel();
    reader.releaseLock();
  }
}

async function downloadMetadata(
  url: URL,
  caller: AbortSignal,
  directory: string,
): Promise<FileHandle> {
  const signal = AbortSignal.any([caller, AbortSignal.timeout(metadataDeadlineMs)]);
  for (let attempt = 1; ; attempt++) {
    try {
      const response = await startRequest(url, signal);
      await checkHttp(response, signal);
      if (!response.body) throw upstreamShape();
      const body = response.body;
      const path = join(directory, `.boj-metadata-${randomUUID()}.tmp`);
      try {
        const file = await open(path, 'wx+', 0o600);
        let linked = true;
        try {
          // No process can reopen the spool, and the OS reclaims it when the descriptor closes.
          await unlink(path);
          linked = false;
          await spoolMetadata(body, file, signal);
          return file;
        } catch (error) {
          await file.close();
          if (linked) await unlink(path);
          throw error;
        }
      } catch (error) {
        await body.cancel().catch(() => {});
        throw error;
      }
    } catch (error) {
      await recover(error, attempt, caller, signal);
    }
  }
}

async function* parseMetadata(
  file: FileHandle,
  db: string,
  signal: AbortSignal,
): AsyncGenerator<MetadataRow, string> {
  const fields = Object.create(null) as Record<string, unknown>;
  const parser = new JSONParser({
    paths: ['$.STATUS', '$.MESSAGEID', '$.MESSAGE', '$.DATE', '$.DB', '$.RESULTSET.*'],
    keepStack: false,
  });
  let depth = 0;
  let previousToken: TokenType | undefined;
  let readingResultset = false;
  let hasResultset = false;
  // Selecting RESULTSET itself would retain every child for the parser's final array callback.
  parser.onToken = ({ token, value }) => {
    if (depth === 0 && previousToken === undefined && token !== TokenType.LEFT_BRACE)
      throw upstreamShape();
    if (depth === 1) {
      if (readingResultset && previousToken === TokenType.COLON) {
        if (token !== TokenType.LEFT_BRACKET || hasResultset) throw upstreamShape();
        hasResultset = true;
        readingResultset = false;
      }
      if (
        token === TokenType.STRING &&
        (previousToken === TokenType.LEFT_BRACE || previousToken === TokenType.COMMA)
      ) {
        readingResultset = value === 'RESULTSET';
      }
    }
    if (token === TokenType.LEFT_BRACE || token === TokenType.LEFT_BRACKET) depth++;
    if (token === TokenType.RIGHT_BRACE || token === TokenType.RIGHT_BRACKET) depth--;
    previousToken = token;
  };
  let ordinal = 0;
  let pending: MetadataRow[] = [];
  parser.onValue = ({ key, parent, stack, value }) => {
    if (stack.length === 2 && Array.isArray(parent) && typeof key === 'number') {
      pending.push({ ...decode(metadataRowSchema, value), ordinal: ++ordinal });
    } else if (stack.length === 1 && typeof key === 'string') {
      if (Object.hasOwn(fields, key)) throw upstreamShape();
      fields[key] = value;
    }
  };
  const buffer = Buffer.allocUnsafe(64 * 1024);
  let position = 0;
  for (;;) {
    signal.throwIfAborted();
    const { bytesRead } = await file.read(buffer, 0, buffer.length, position);
    signal.throwIfAborted();
    if (bytesRead === 0) break;
    position += bytesRead;
    writeJson(parser, buffer.subarray(0, bytesRead));
    for (const row of pending) {
      signal.throwIfAborted();
      yield row;
    }
    pending = [];
  }
  writeJson(parser);
  const { date, noData } = checkResult(fields, 200);
  if (!hasResultset || typeof fields.DB !== 'string' || fields.DB.toUpperCase() !== db || noData)
    throw upstreamShape();
  return date;
}

/** Stream metadata into a private generation. Publish only on successful completion, which returns the publication DATE. */
export async function* metadataRows(
  db: string,
  caller: AbortSignal,
  directory: string,
): AsyncGenerator<MetadataRow, string> {
  const url = makeUrl('getMetadata', db, new URLSearchParams());
  await using file = await downloadMetadata(url, caller, directory);
  return yield* parseMetadata(file, db.toUpperCase(), caller);
}

function observationOptions(request: CommonRequest): URLSearchParams {
  const result = new URLSearchParams();
  if (request.startDate !== undefined) result.set('startDate', request.startDate);
  if (request.endDate !== undefined) result.set('endDate', request.endDate);
  if (request.startPosition !== undefined)
    result.set('startPosition', String(request.startPosition));
  return result;
}

function validateEcho(parameters: Record<string, string | null>, url: URL): void {
  const sent = url.searchParams;
  const read = (key: string) => parameters[key]?.trim().toUpperCase() ?? '';
  for (const key of ['format', 'lang', 'db', 'startDate', 'endDate']) {
    if (read(key.toUpperCase()) !== (sent.get(key)?.toUpperCase() ?? '')) throw upstreamShape();
  }
  if ((read('STARTPOSITION') || '1') !== (sent.get('startPosition') ?? '1')) throw upstreamShape();
  const layer = sent.get('layer')?.split(',');
  if (layer) {
    if (read('FREQUENCY') !== sent.get('frequency')) throw upstreamShape();
    for (let index = 0; index < 5; index++) {
      const actual = read(`LAYER${index + 1}`);
      if ((actual === '0' ? '' : actual) !== (layer[index] ?? '')) throw upstreamShape();
    }
  }
}

function decodePage(
  body: unknown,
  status: number,
  url: URL,
  expected: ReadonlyMap<string, NativeFrequency>,
  codes?: readonly string[],
): DataPage {
  const { date, noData } = checkResult(body, status, codes);
  const { PARAMETER, NEXTPOSITION, RESULTSET } = decode(dataSchema, body);
  const startPosition = Number(url.searchParams.get('startPosition') ?? '1');
  validateEcho(PARAMETER, url);
  if (
    NEXTPOSITION !== null &&
    (NEXTPOSITION <= startPosition || (codes && NEXTPOSITION > codes.length))
  )
    throw upstreamShape();
  if (!noData && RESULTSET.length === 0) throw upstreamShape();
  const seen = new Set<string>();
  let slots = 0;
  const series = RESULTSET.map((row): DataSeries => {
    const code = row.SERIES_CODE.toUpperCase();
    const native = expected.get(code);
    if (!native || seen.has(code)) throw upstreamShape();
    seen.add(code);
    const { SURVEY_DATES, VALUES } = row.VALUES;
    const observations: DataSeries['observations'] = [];
    slots += SURVEY_DATES.length;
    if (SURVEY_DATES.length !== VALUES.length || slots > 60_000) throw upstreamShape();
    try {
      if (parseFrequency(row.FREQUENCY) !== native) throw upstreamShape();
      let previous = '';
      for (const [index, day] of SURVEY_DATES.entries()) {
        const value = VALUES[index];
        if (day === null && SURVEY_DATES.length === 1 && value === null) break;
        if (day === null || value === undefined || (noData && value !== null))
          throw upstreamShape();
        const period = parsePeriod(day, native);
        if (period <= previous) throw upstreamShape();
        observations.push({ period, value });
        previous = period;
      }
    } catch (error) {
      if (error instanceof RangeError) throw upstreamShape(error);
      throw error;
    }
    return {
      code,
      name: row.NAME_OF_TIME_SERIES,
      unit: row.UNIT,
      frequency: native,
      lastUpdate: row.LAST_UPDATE,
      observations,
    };
  });
  return { date, noData, nextPosition: NEXTPOSITION, series };
}

async function dataPage(
  url: URL,
  expected: ReadonlyMap<string, NativeFrequency>,
  caller: AbortSignal,
  fresh: boolean | undefined,
  codes?: readonly string[],
): Promise<DataPage> {
  caller.throwIfAborted();
  const cacheKey = url.toString();
  // Catalog revisions can change the expected roster for the same URL. Only share validated pages.
  const cached = fresh ? undefined : pageCache.get(cacheKey);
  if (cached?.series.every(({ code, frequency }) => expected.get(code) === frequency))
    return cached;
  const signal = AbortSignal.any([caller, AbortSignal.timeout(pageDeadlineMs)]);
  for (let attempt = 1; ; attempt++) {
    try {
      const response = await startRequest(url, signal);
      await checkHttp(response, signal, codes);
      const body = await readJson(response, signal);
      const page = decodePage(body, response.status, url, expected, codes);
      signal.throwIfAborted();
      pageCache.set(cacheKey, page);
      return page;
    } catch (error) {
      await recover(error, attempt, caller, signal);
    }
  }
}

/** Fetch and validate one code-list page. The caller reconciles omissions after collecting all pages. */
export function dataCodePage(request: CodeRequest, signal: AbortSignal): Promise<DataPage> {
  const codes = request.codes.map((code) => code.toUpperCase());
  const options = observationOptions(request);
  options.set('code', codes.join(','));
  return dataPage(
    makeUrl('getDataCode', request.db, options),
    new Map(codes.map((code) => [code, request.frequency])),
    signal,
    request.fresh,
    codes,
  );
}

/** Fetch and validate one layer page against the full catalog roster selected for it. */
export function dataLayerPage(request: LayerRequest, signal: AbortSignal): Promise<DataPage> {
  const options = observationOptions(request);
  options.set('layer', request.layer.join(','));
  options.set('frequency', request.frequency.startsWith('W') ? 'W' : request.frequency);
  return dataPage(
    makeUrl('getDataLayer', request.db, options),
    request.expected,
    signal,
    request.fresh,
  );
}
