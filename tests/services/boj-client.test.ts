/** Exercise the BOJ wire client at its HTTP and timing boundaries. */
import { mkdtemp, readdir, rmdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { dataCodePage, dataLayerPage, metadataRows } from '@/services/boj-client.js';
import { dataResponse, dataRow, metadataResponse, metadataRow } from '../helpers/boj-fixtures.js';

// Route the promise timer through Vitest's virtual clock while preserving cancellation.
const onPause = vi.hoisted(() => vi.fn<(ms: number) => void>());
vi.mock('node:timers/promises', () => ({
  setTimeout(ms: number, _value: undefined, { signal }: { signal: AbortSignal }) {
    signal.throwIfAborted();
    onPause(ms);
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
  let directory: string;
  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'boj-client-'));
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance', 'Date'] });
    vi.setSystemTime(new Date('2026-11-30T00:00:00Z'));
    // Monotonic process time continues between isolated requests and tests.
    vi.advanceTimersByTime(120_000 * ++testClock);
  });
  afterEach(async () => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    onPause.mockReset();
    await rmdir(directory);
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

  it('refreshes a cached URL when the catalog frequency changes or fresh is requested', async () => {
    const daily = { ...request, codes: ['SECOND'] };
    const fetchMock = vi.fn((url: URL) =>
      dataResponse(url, [dataRow('SECOND', 'MONTHLY', [202611], [2])]),
    );
    fetchMock.mockImplementationOnce((url) =>
      dataResponse(url, [dataRow('SECOND', 'DAILY', [20261130], [1])]),
    );
    vi.stubGlobal('fetch', fetchMock);
    await dataCodePage(daily, signal());
    const monthly = { ...daily, frequency: 'M' } as const;
    for (const fresh of [false, true]) {
      await vi.advanceTimersByTimeAsync(2_000);
      await expect(dataCodePage({ ...monthly, fresh }, signal())).resolves.toMatchObject({
        series: [{ frequency: 'M', observations: [{ period: '2026-11', value: 2 }] }],
      });
    }
    expect(fetchMock).toHaveBeenCalledTimes(3);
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
    const rows = metadataRows('IR01', signal(), directory);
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

  it('retries an interrupted transfer before yielding rows from the replacement export', async () => {
    const response = metadataResponse('IR01', [metadataRow('FIRST'), metadataRow('REMOVED')]);
    const body = await response.text();
    const delimiter = body.indexOf('},{"SERIES_CODE"') + 2;
    const pulled = Promise.withResolvers<void>();
    const interrupt = Promise.withResolvers<void>();
    const broken = new Response(
      new ReadableStream(
        {
          start(stream) {
            stream.enqueue(new TextEncoder().encode(body.slice(0, delimiter)));
          },
          async pull(stream) {
            pulled.resolve();
            await interrupt.promise;
            stream.error(new TypeError('connection closed'));
          },
        },
        { highWaterMark: 0 },
      ),
    );
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(broken)
      .mockResolvedValueOnce(metadataResponse('IR01', [metadataRow('NEW'), metadataRow('SECOND')]));
    vi.stubGlobal('fetch', fetchMock);
    const rows = metadataRows('IR01', signal(), directory);
    const first = rows.next();
    await pulled.promise;
    expect(await readdir(directory)).toEqual([]);
    const retry = Promise.withResolvers<void>();
    onPause.mockImplementationOnce(() => retry.resolve());
    interrupt.resolve();
    await retry.promise;
    await vi.advanceTimersByTimeAsync(2_000);
    await expect(first).resolves.toMatchObject({ value: { ordinal: 1, SERIES_CODE: 'NEW' } });
    await expect(rows.next()).resolves.toMatchObject({
      value: { ordinal: 2, SERIES_CODE: 'SECOND' },
    });
    await expect(rows.next()).resolves.toEqual({ done: true, value: '2026-11-30T09:00:00+09:00' });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(await readdir(directory)).toEqual([]);
  });

  it('yields metadata in source order and returns its publication date', async () => {
    vi.stubGlobal('fetch', () =>
      metadataResponse('IR01', [metadataRow('FIRST'), metadataRow('SECOND')]),
    );
    const rows = metadataRows('IR01', signal(), directory);
    await expect(rows.next()).resolves.toMatchObject({
      value: { ordinal: 1, SERIES_CODE: 'FIRST' },
    });
    await expect(rows.next()).resolves.toMatchObject({
      value: { ordinal: 2, SERIES_CODE: 'SECOND' },
    });
    await expect(rows.next()).resolves.toEqual({ done: true, value: '2026-11-30T09:00:00+09:00' });
  });

  it('finishes ingest after the completed transfer deadline expires', async () => {
    const deadline = new AbortController();
    vi.spyOn(AbortSignal, 'timeout').mockReturnValue(deadline.signal);
    vi.stubGlobal('fetch', () =>
      metadataResponse('IR01', [metadataRow('FIRST'), metadataRow('SECOND')]),
    );
    const rows = metadataRows('IR01', signal(), directory);
    await expect(rows.next()).resolves.toMatchObject({
      value: { ordinal: 1, SERIES_CODE: 'FIRST' },
    });
    deadline.abort(new DOMException('Transfer deadline elapsed', 'TimeoutError'));
    await expect(rows.next()).resolves.toMatchObject({
      value: { ordinal: 2, SERIES_CODE: 'SECOND' },
    });
    await expect(rows.next()).resolves.toEqual({ done: true, value: '2026-11-30T09:00:00+09:00' });
  });

  it.each(['deadline', 'caller'] as const)(
    'cancels a stalled transfer on %s abort',
    async (source) => {
      const deadline = new AbortController();
      const caller = new AbortController();
      const pulled = Promise.withResolvers<void>();
      const cancel = vi.fn();
      const fetchMock = vi.fn(
        () =>
          new Response(
            new ReadableStream({
              pull() {
                pulled.resolve();
              },
              cancel,
            }),
          ),
      );
      vi.spyOn(AbortSignal, 'timeout').mockReturnValue(deadline.signal);
      vi.stubGlobal('fetch', fetchMock);
      const rows = metadataRows('IR01', caller.signal, directory);
      const pending = rows.next();
      const aborted = new DOMException('Transfer stopped', 'AbortError');
      const failed =
        source === 'deadline'
          ? expect(pending).rejects.toMatchObject({ data: { reason: 'upstream_timeout' } })
          : expect(pending).rejects.toBe(aborted);
      await pulled.promise;
      if (source === 'deadline') deadline.abort();
      else caller.abort(aborted);
      await failed;
      expect(cancel).toHaveBeenCalledOnce();
      expect(fetchMock).toHaveBeenCalledOnce();
      expect(await readdir(directory)).toEqual([]);
    },
  );

  it('checks caller cancellation before yielding a buffered metadata row', async () => {
    const caller = new AbortController();
    const aborted = new DOMException('Ingest stopped', 'AbortError');
    vi.stubGlobal('fetch', () =>
      metadataResponse('IR01', [metadataRow('FIRST'), metadataRow('SECOND')]),
    );
    const rows = metadataRows('IR01', caller.signal, directory);
    await expect(rows.next()).resolves.toMatchObject({
      value: { ordinal: 1, SERIES_CODE: 'FIRST' },
    });
    caller.abort(aborted);
    await expect(rows.next()).rejects.toBe(aborted);
    expect(await readdir(directory)).toEqual([]);
  });

  it('closes an early return from a multi-chunk metadata export', async () => {
    const large = { ...metadataRow('FIRST'), NOTES: 'あ'.repeat(65_536) };
    vi.stubGlobal('fetch', () => metadataResponse('IR01', [large, metadataRow('SECOND')]));
    const rows = metadataRows('IR01', signal(), directory);
    const first = await rows.next();
    expect(first).toMatchObject({ done: false, value: { ordinal: 1, SERIES_CODE: 'FIRST' } });
    if (!first.done) expect(first.value.NOTES === large.NOTES).toBe(true);
    await expect(rows.return('')).resolves.toEqual({ done: true, value: '' });
    expect(await readdir(directory)).toEqual([]);
  });

  it('returns the publication date for a valid empty result set', async () => {
    vi.stubGlobal('fetch', () => metadataResponse('IR01', []));
    const rows = metadataRows('IR01', signal(), directory);
    await expect(rows.next()).resolves.toEqual({ done: true, value: '2026-11-30T09:00:00+09:00' });
  });

  it('does not retry a malformed completed metadata export', async () => {
    const fetchMock = vi.fn(() => new Response('{"RESULTSET":'));
    vi.stubGlobal('fetch', fetchMock);
    const rows = metadataRows('IR01', signal(), directory);
    await expect(rows.next()).rejects.toMatchObject({
      data: { reason: 'invalid_upstream_response', retryable: false },
    });
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(await readdir(directory)).toEqual([]);
  });

  it('does not retry when the selected directory cannot hold a spool', async () => {
    const cancel = vi.fn();
    const fetchMock = vi.fn(() => new Response(new ReadableStream({ cancel })));
    vi.stubGlobal('fetch', fetchMock);
    const rows = metadataRows('IR01', signal(), join(directory, 'absent'));
    await expect(rows.next()).rejects.toMatchObject({ code: 'ENOENT' });
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(cancel).toHaveBeenCalledOnce();
  });
});
