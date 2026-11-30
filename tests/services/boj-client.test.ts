/** Exercise the BOJ wire client at its HTTP and timing boundaries. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { dataCodePage, dataLayerPage, metadataRows } from '@/services/boj-client.js';
import { dataResponse, dataRow, metadataResponse, metadataRow } from '../helpers/boj-fixtures.js';

// Route the promise timer through Vitest's virtual clock while preserving cancellation.
vi.mock('node:timers/promises', () => ({
  setTimeout(ms: number, _value: undefined, { signal }: { signal: AbortSignal }) {
    signal.throwIfAborted();
    return new Promise<void>((resolve, reject) => {
      const abort = () => {
        clearTimeout(timer);
        reject(signal.reason);
      };
      const timer = setTimeout(() => {
        signal.removeEventListener('abort', abort);
        resolve();
      }, ms);
      signal.addEventListener('abort', abort, { once: true });
    });
  },
}));

const signal = () => new AbortController().signal;
const request = { db: 'ir01', codes: ['madR1z@d', 'SECOND'], frequency: 'D' } as const;

describe('BOJ transport', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance', 'Date'] });
    vi.setSystemTime(new Date('2026-11-30T00:00:00Z'));
    // Monotonic process time continues between isolated requests and tests.
    vi.advanceTimersByTime(120_000 * ++testClock);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });
  let testClock = 0;

  it('normalizes timestamps and codes, preserves dated nulls, and caches identical pages', async () => {
    const fetchMock = vi.fn((url: URL, _options: RequestInit) =>
      dataResponse(url, [dataRow('MADR1Z@D', 'DAILY', [20260101, '20260102'], [3, null])], {
        NEXTPOSITION: '2',
      }),
    );
    vi.stubGlobal('fetch', fetchMock);
    const page = await dataCodePage(request, signal());
    expect(page).toMatchObject({
      date: '2026-11-30T09:00:00+09:00',
      nextPosition: 2,
      series: [
        {
          code: 'MADR1Z@D',
          frequency: 'D',
          lastUpdate: '20261130',
          observations: [
            { period: '2026-01-01', value: 3 },
            { period: '2026-01-02', value: null },
          ],
        },
      ],
    });
    const [url, options] = fetchMock.mock.calls[0] ?? [];
    expect(String(url)).toBe(
      'https://www.stat-search.boj.or.jp/api/v1/getDataCode?code=MADR1Z%40D%2CSECOND&db=IR01&format=json&lang=en',
    );
    expect(options).toMatchObject({ redirect: 'error' });
    await expect(dataCodePage(request, signal())).resolves.toEqual(page);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(60_001);
    await dataCodePage(request, signal());
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('paces simultaneous metadata, observations and retry starts and honors Retry-After', async () => {
    const start = performance.now();
    const started: [string, number][] = [];
    let count = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn((url: URL) => {
        started.push([url.pathname.split('/').at(-1) ?? '', performance.now() - start]);
        if (url.pathname.endsWith('getMetadata'))
          return metadataResponse('IR01', [metadataRow('BASIC')]);
        if (count++ === 0)
          return new Response('', { status: 429, headers: { 'retry-after': '5' } });
        return dataResponse(url, [dataRow('SECOND', 'DAILY', [20261130], [1])]);
      }),
    );
    const first = dataCodePage({ ...request, fresh: true }, signal());
    const rows = metadataRows('IR01', signal());
    const metadata = rows.next();
    await vi.advanceTimersByTimeAsync(5_000);
    await expect(first).resolves.toMatchObject({ series: [{ code: 'SECOND' }] });
    await expect(metadata).resolves.toMatchObject({ value: { ordinal: 1, SERIES_CODE: 'BASIC' } });
    await expect(rows.next()).resolves.toEqual({ done: true, value: '2026-11-30T09:00:00+09:00' });
    expect(started).toEqual([
      ['getDataCode', 0],
      ['getMetadata', 2_000],
      ['getDataCode', 5_000],
    ]);
  });

  it('honors cancellation while waiting for a shared dispatch slot', async () => {
    const fetchMock = vi.fn((url: URL) =>
      dataResponse(url, [dataRow('SECOND', 'DAILY', [20261130], [1])]),
    );
    vi.stubGlobal('fetch', fetchMock);
    await dataCodePage({ ...request, fresh: true }, signal());
    const caller = new AbortController();
    const waiting = dataCodePage({ ...request, fresh: true }, caller.signal);
    const aborted = expect(waiting).rejects.toBeInstanceOf(DOMException);
    caller.abort();
    await aborted;
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('caps Retry-After and preserves the BOJ failure identity after three attempts', async () => {
    const start = performance.now();
    const started: number[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(() => {
        started.push(performance.now() - start);
        return Response.json(
          { STATUS: 503, MESSAGEID: 'M181091S', MESSAGE: 'Unavailable', DATE: '' },
          {
            status: 503,
            headers: { 'retry-after': '120' },
          },
        );
      }),
    );
    const failed = expect(
      dataCodePage({ ...request, fresh: true }, signal()),
    ).rejects.toMatchObject({ data: { reason: 'upstream_unavailable', messageId: 'M181091S' } });
    await vi.advanceTimersByTimeAsync(20_000);
    await failed;
    expect(started).toEqual([0, 10_000, 20_000]);
  });

  it.each([
    ['M181013E', 'upstream_unknown_code'],
    ['M181014E', 'upstream_frequency_mismatch'],
  ])(
    'maps BOJ status %s to the specific one-based series identity without retry',
    async (id, reason) => {
      const fetchMock = vi.fn(() =>
        Response.json(
          {
            STATUS: 400,
            MESSAGEID: id,
            MESSAGE: 'Invalid value：2',
            DATE: '',
          },
          { status: 400 },
        ),
      );
      vi.stubGlobal('fetch', fetchMock);
      await expect(dataCodePage({ ...request, fresh: true }, signal())).rejects.toMatchObject({
        data: { reason, position: 2, code: 'SECOND', retryable: false },
      });
      expect(fetchMock).toHaveBeenCalledTimes(1);
    },
  );

  it.each([
    ['unrecognized series', {}, [dataRow('OTHER', 'DAILY', [20261130], [1])]],
    ['unrecognized frequency', {}, [dataRow('SECOND', 'MONTHLY', [202611], [1])]],
    ['repeated continuation', { NEXTPOSITION: 1 }, [dataRow('SECOND', 'DAILY', [20261130], [1])]],
    ['mismatched arrays', {}, [dataRow('SECOND', 'DAILY', [20261130], [])]],
    ['nonascending dates', {}, [dataRow('SECOND', 'DAILY', [20261130, 20261129], [1, 2])]],
    [
      'mismatched parameters',
      { PARAMETER: { DB: 'FM01' } },
      [dataRow('SECOND', 'DAILY', [20261130], [1])],
    ],
  ] as const)('rejects %s as invalid source data', async (_case, fields, rows) => {
    const fetchMock = vi.fn((url: URL) => dataResponse(url, [...rows], fields));
    vi.stubGlobal('fetch', fetchMock);
    await expect(dataCodePage({ ...request, fresh: true }, signal())).rejects.toMatchObject({
      data: { reason: 'invalid_upstream_response', retryable: false },
    });
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it('sends the native weekly code via W and distinguishes the explicit empty sentinel', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn((url: URL) => {
        expect(url.searchParams.get('frequency')).toBe('W');
        expect(url.searchParams.get('layer')).toBe('1,*,4,5,6');
        return dataResponse(url, [dataRow('WEEK', 'WEEKLY(FRIDAY)', [null], [null])], {
          MESSAGEID: 'M181030I',
        });
      }),
    );
    await expect(
      dataLayerPage(
        {
          db: 'FM08',
          layer: [1, '*', 4, 5, 6],
          frequency: 'W5',
          expected: new Map([['WEEK', 'W5']]),
        },
        signal(),
      ),
    ).resolves.toMatchObject({
      noData: true,
      series: [{ code: 'WEEK', frequency: 'W5', observations: [] }],
    });
  });

  it.each([false, true])(
    'verifies the prefix after an interrupted metadata stream (changed=%s)',
    async (changed) => {
      const response = metadataResponse('IR01', [metadataRow('FIRST'), metadataRow('SECOND')]);
      const body = await response.text();
      const delimiter = body.indexOf('},{"SERIES_CODE"') + 2;
      const prefixRead = Promise.withResolvers<void>();
      const broken = new Response(
        new ReadableStream({
          start(stream) {
            stream.enqueue(new TextEncoder().encode(body.slice(0, delimiter)));
            return;
          },
          async pull(stream) {
            await prefixRead.promise;
            stream.error(new TypeError('connection closed'));
          },
        }),
      );
      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce(broken)
        .mockResolvedValueOnce(
          metadataResponse('IR01', [metadataRow(changed ? 'NEW' : 'FIRST'), metadataRow('SECOND')]),
        );
      vi.stubGlobal('fetch', fetchMock);
      const rows = metadataRows('IR01', signal());
      await expect(rows.next()).resolves.toMatchObject({
        value: { ordinal: 1, SERIES_CODE: 'FIRST' },
      });
      prefixRead.resolve();
      const next = rows.next();
      const check = changed
        ? expect(next).rejects.toMatchObject({ data: { reason: 'invalid_upstream_response' } })
        : expect(next).resolves.toMatchObject({ value: { ordinal: 2, SERIES_CODE: 'SECOND' } });
      await vi.advanceTimersByTimeAsync(2_000);
      await check;
      if (!changed) await expect(rows.next()).resolves.toMatchObject({ done: true });
      expect(fetchMock).toHaveBeenCalledTimes(2);
    },
  );
});
