/** tests/tools/boj-policy-meetings.tool.test.ts — complete meeting calendars at the tool boundary. */
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { bojListReference } from '@/mcp-server/tools/definitions/boj-list-reference.tool.js';
import { policyMeetings } from '@/services/boj-meetings.js';
import { expectToolError, resultPayload } from '../helpers/boj-fixtures.js';

const schedule = 'https://www.boj.or.jp/en/mopo/mpmsche_minu/index.htm';
const archive = 'https://www.boj.or.jp/en/mopo/mpmsche_minu/past.htm';
const current = `<table><caption>Table : 2027</caption>
<thead><tr><th rowspan="2">Date of MPM</th><th colspan="3">Release Schedule</th></tr>
<tr><th>Outlook Report<br>(The Bank's View)</th><th>Summary of Opinions</th><th>MPM Minutes</th></tr></thead>
<tbody><tr><td>Apr. 30 (Fri.), May 1 (Sat.)</td><td>May 1 (Sat.)</td><td>May 12 (Wed.)</td><td>June 16 (Wed.)</td></tr>
<tr><td>Dec. 16 (Thurs.), 17 (Fri.)</td><td>-</td><td>Dec. 27 (Mon.)</td><td>To be announced</td></tr></tbody></table>`;
const old = `<table><caption>Table : 2010</caption>
<thead><tr><th>Date of MPM</th><th>Publication of<br>MPM Minutes</th><th>Publication of<br>Outlook Report</th><th>(Reference)<br>Publication of<br>Monthly Report</th></tr></thead>
<tbody><tr> </tr>
<tr><td><a href="/statement.pdf">Jan. 26 (Tues.) [PDF 10KB]</a> | <a href="statement.htm">HTML</a></td>
<td><a href="/minutes.pdf">Feb. 23 (Tues.) [PDF 4KB]</a> | <a href="/minutes.htm">HTML</a></td>
<td>Interim assessment</td><td><a href="/monthly.pdf">Jan. 27 (Wed.)</a></td></tr></tbody></table>`;
const transition = `<table><caption>Table : 2015</caption>
<thead><tr><th>Date of MPM</th><th>MPM Minutes</th><th>Outlook Report</th><th>Monthly Report</th><th>Publication of<br>Summary of<br>Opinions</th></tr></thead>
<tbody><tr><td>Dec. 17 (Thurs.), 18 (Fri.)</td><td><a href="/g151218.pdf">Feb. 3 (Wed.)</a></td><td>-</td><td>Dec. 21 (Mon.)</td><td><a href="/opi151218.pdf">Jan. 8 (Fri.)</a></td></tr></tbody></table>`;
let scheduleBody: string;
let archiveBody: string;
let monotonic = 0;
const requests: string[] = [];

beforeEach(() => {
  monotonic += 301_000;
  requests.length = 0;
  scheduleBody = current;
  archiveBody = old + transition;
  vi.spyOn(performance, 'now').mockImplementation(() => monotonic);
  vi.stubGlobal(
    'fetch',
    vi.fn((url: URL, init: RequestInit) => {
      expect(init).toMatchObject({
        redirect: 'error',
        headers: { accept: 'text/html' },
        signal: expect.any(AbortSignal),
      });
      monotonic += 2_000;
      requests.push(url.href);
      if (url.href === schedule) return new Response(scheduleBody);
      if (url.href === archive) return new Response(archiveBody);
      throw new Error('Unexpected request');
    }),
  );
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const call = (cursor?: string, limit = 1) =>
  runToolContract(bojListReference, { topic: 'policy_meetings', cursor, limit });
const read = async (cursor?: string, limit = 1) =>
  resultPayload(await call(cursor, limit), bojListReference.output.parse);
it('pages both complete tables newest first and distinguishes dates without links from non-date notices', async () => {
  const first = await read();
  expect(first).toMatchObject({
    total: 4,
    has_more: true,
    truncated: true,
    attribution: expect.stringContaining('Bank of Japan website, not for commercial reproduction'),
    entries: [
      {
        url: schedule,
        start_date: '2027-12-16',
        end_date: '2027-12-17',
        statement_links: [],
        documents: [
          { kind: 'outlook_report', status: 'dash', release_date: null, links: [] },
          {
            kind: 'summary_of_opinions',
            status: 'scheduled',
            release_date: '2027-12-27',
            links: [],
          },
          { kind: 'minutes', status: 'to_be_announced', release_date: null, links: [] },
        ],
      },
    ],
  });
  const second = await read(first.next_cursor ?? '');
  expect(second.entries[0]).toMatchObject({ start_date: '2027-04-30', end_date: '2027-05-01' });
  const third = await read(second.next_cursor ?? '');
  expect(third.entries[0]).toMatchObject({
    url: archive,
    documents: [
      { kind: 'minutes', release_date: '2016-02-03', status: 'published' },
      { kind: 'outlook_report', status: 'dash' },
      { kind: 'monthly_report', release_date: '2015-12-21' },
      { kind: 'summary_of_opinions', release_date: '2016-01-08' },
    ],
  });
  const last = await read(third.next_cursor ?? '');
  expect(last).toMatchObject({
    has_more: false,
    next_cursor: null,
    entries: [
      {
        start_date: '2010-01-26',
        end_date: '2010-01-26',
        statement_links: [
          { format: 'PDF', url: 'https://www.boj.or.jp/statement.pdf' },
          { format: 'HTML', url: 'https://www.boj.or.jp/en/mopo/mpmsche_minu/statement.htm' },
        ],
        documents: [
          {
            kind: 'minutes',
            release_date: '2010-02-23',
            links: [
              { url: 'https://www.boj.or.jp/minutes.pdf', format: 'PDF' },
              { url: 'https://www.boj.or.jp/minutes.htm', format: 'HTML' },
            ],
          },
          { kind: 'outlook_report', status: 'interim_assessment', release_date: null, links: [] },
          { kind: 'monthly_report', release_date: '2010-01-27' },
        ],
      },
    ],
  });
  const position = JSON.parse(Buffer.from(first.next_cursor ?? '', 'base64url').toString('utf8'));
  position[3] = 10;
  expect(await read(Buffer.from(JSON.stringify(position)).toString('base64url'))).toMatchObject({
    entries: [],
    total: 4,
    next_cursor: null,
  });
  expect(requests).toEqual([schedule, archive]);
});
it('keeps a changed calendar out of a continuation and rejects changed filters before fetching', async () => {
  expectToolError(
    await runToolContract(bojListReference, { topic: 'policy_meetings', db: 'FM01' }),
    'invalid_reference_filter',
    'Use db',
  );
  expectToolError(await call('bad'), 'invalid_cursor', 'Restart');
  expect(requests).toEqual([]);
  const first = await read();
  expectToolError(await call(first.next_cursor ?? '', 2), 'invalid_cursor', 'Restart');
  monotonic += 301_000;
  scheduleBody = current.replace('To be announced', 'Jan. 27 (Thurs.), 2028.');
  expectToolError(await call(first.next_cursor ?? ''), 'cursor_expired', 'Repeat');
  expect(await read(undefined, 101)).toMatchObject({
    notice: expect.stringContaining('100'),
    total: 4,
  });
  expect((await read()).entries[0]?.documents?.[2]?.release_date).toBe('2028-01-27');
  expect(requests).toEqual([schedule, archive, schedule, archive]);
});
it('applies the 100-meeting cap before following a cursor to the remaining entries', async () => {
  archiveBody = Array.from({ length: 100 }, (_, i) =>
    old.replace('Table : 2010', `Table : ${1911 + i}`),
  ).join('');
  const first = await read(undefined, 101);
  expect(first.entries).toHaveLength(100);
  expect(first).toMatchObject({
    total: 102,
    has_more: true,
    truncated: true,
    notice: expect.stringContaining('100'),
  });
  const last = await read(first.next_cursor ?? '', 100);
  expect(last).toMatchObject({
    has_more: false,
    next_cursor: null,
    entries: [{ end_date: '1912-01-26' }, { end_date: '1911-01-26' }],
  });
});

it('turns a calendar deadline into a retryable read failure and skips further requests', async () => {
  vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) =>
    ms === 20_000
      ? AbortSignal.abort(new DOMException('Expired', 'TimeoutError'))
      : new AbortController().signal,
  );
  expectToolError(await call(), 'policy_meetings_unavailable', 'Retry when both');
  expect(requests).toEqual([]);
});

it.each([
  ['empty page', ''],
  ['missing advertised year', `<a href="#p2015">2015</a><a href="#p2010">2010</a>${old}`],
  ['truncated table', old.split('</table>')[0] ?? ''],
  ['empty year', old.replace(/<tbody>[\s\S]*<\/tbody>/, '<tbody><tr></tr></tbody>')],
  ['missing release cell', old.replace('<td>Interim assessment</td>', '')],
  ['unknown column', old.replace('Monthly Report', 'Other')],
  ['invalid date', old.replace('Feb. 23', 'Feb. 31')],
  ['invalid meeting', old.replace('Jan. 26', 'Jan. 33')],
  ['backwards release', old.replace('Feb. 23', 'Jan. 25')],
  ['unknown release label', old.replace('Interim assessment', 'Pending')],
  ['foreign document', old.replace('/statement.pdf', 'https://example.org/statement.pdf')],
  ['unrecognized document format', old.replace('/statement.pdf', '/statement.txt')],
  ['duplicate meeting', old + old],
])(
  'rejects an incomplete calendar (%s) and retries without a poisoned snapshot',
  async (_, html) => {
    archiveBody = html;
    expectToolError(await call(), 'policy_meetings_unavailable', 'Retry when both');
    archiveBody = old;
    expect((await read()).total).toBe(3);
  },
);
it('fails a missing schedule and propagates cancellation instead of returning a partial list', async () => {
  scheduleBody = '';
  expectToolError(await call(), 'policy_meetings_unavailable', 'Retry when both');
  expect(requests).toEqual([schedule]);
  const controller = new AbortController();
  vi.stubGlobal(
    'fetch',
    vi.fn(() => {
      controller.abort(new Error('Cancel calendar read'));
      return new Response(current);
    }),
  );
  await expect(policyMeetings(controller.signal)).rejects.toThrow('Cancel calendar read');
});
it('retries an interrupted body under one deadline and never caches an exhausted failure', async () => {
  const signals = new Set<AbortSignal>();
  const fetch = vi.fn((url: URL, { signal }: { signal: AbortSignal }) => {
    monotonic += 2_000;
    signals.add(signal);
    if (url.href === schedule) return new Response(current);
    return new Response(
      new ReadableStream({
        start(controller) {
          controller.error(new Error('Read interrupted'));
        },
      }),
    );
  });
  vi.stubGlobal('fetch', fetch);
  expectToolError(await call(), 'policy_meetings_unavailable', 'Retry when both');
  expect(fetch).toHaveBeenCalledTimes(3);
  expect(signals.size).toBe(1);
  fetch.mockImplementation((url: URL) => {
    monotonic += 2_000;
    return new Response(url.href === schedule ? current : old);
  });
  expect((await read()).total).toBe(3);
});

it('credits all three BOJ policy pages in the attribution directory', async () => {
  const result = resultPayload(
    await runToolContract(bojListReference, { topic: 'attribution' }),
    bojListReference.output.parse,
  );
  const entry = result.entries.find((e) => e.url === 'https://www.boj.or.jp/en/copyright.htm');
  for (const source of [
    'https://www.boj.or.jp/en/index.htm',
    schedule,
    archive,
    'not for commercial reproduction',
  ])
    expect(entry?.description).toContain(source);
});
