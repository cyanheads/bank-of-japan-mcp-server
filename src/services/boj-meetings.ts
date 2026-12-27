/** src/services/boj-meetings.ts — BOJ Monetary Policy Meeting schedule and archive. */
import { serviceUnavailable } from '@cyanheads/mcp-ts-core/errors';
import type { DefaultTreeAdapterTypes as Html } from 'parse5';
import {
  elements,
  POLICY_PAGES,
  PolicyPageError,
  pageDate,
  pageText,
  readPolicyPage,
} from './boj-policy-pages.js';

function unreadable(): never {
  throw new PolicyPageError('Unrecognized BOJ meeting calendar.');
}

function column(header: string) {
  if (header.includes('MPM Minutes')) return 'minutes' as const;
  if (header.includes('Outlook Report')) return 'outlook_report' as const;
  if (header.includes('Monthly Report')) return 'monthly_report' as const;
  if (header.includes('Summary of Opinions')) return 'summary_of_opinions' as const;
  return unreadable();
}

function links(cell: Html.Element, url: string) {
  return elements(cell, 'a').map((anchor) => {
    const href = anchor.attrs.find((attr) => attr.name === 'href')?.value;
    if (!href || !URL.canParse(href, url)) return unreadable();
    const target = new URL(href, url);
    if (target.origin !== new URL(url).origin || target.username || target.password)
      return unreadable();
    const format = /\.pdf$/i.test(target.pathname)
      ? ('PDF' as const)
      : /\.html?$/i.test(target.pathname)
        ? ('HTML' as const)
        : unreadable();
    return { url: target.href, format };
  });
}

function dateLabel(cell: Html.Element) {
  return pageText(cell).split('[PDF', 1)[0]?.trim() ?? unreadable();
}

function meetingDates(cell: Html.Element, year: number) {
  const match =
    /^([a-zA-Z]+)\.? (\d{1,2})(?: \([a-zA-Z.]+\))?(?:, (?:([a-zA-Z]+)\.? )?(\d{1,2})(?: \([a-zA-Z.]+\))?)?$/.exec(
      dateLabel(cell),
    );
  if (!match?.[1] || !match[2]) return unreadable();
  const start_date = pageDate(year, match[1], match[2]);
  const end_date = match[4] ? pageDate(year, match[3] ?? match[1], match[4]) : start_date;
  if (!start_date || !end_date || start_date > end_date) return unreadable();
  return { start_date, end_date };
}

function release(cell: Html.Element, end: string, url: string) {
  const label = dateLabel(cell);
  const versions = links(cell, url);
  if (!versions.length) {
    const status =
      label === '-'
        ? 'dash'
        : label === 'To be announced'
          ? 'to_be_announced'
          : label === 'Interim assessment'
            ? 'interim_assessment'
            : null;
    if (status) return { status, release_date: null, links: versions } as const;
  }
  const match = /^([a-zA-Z]+)\.? (\d{1,2})(?: \([a-zA-Z.]+\))?(?:, (\d{4})\.?)?$/.exec(label);
  if (!match?.[1] || !match[2]) return unreadable();
  const year = Number(match[3] ?? end.slice(0, 4));
  let date = pageDate(year, match[1], match[2]);
  // Earlier tables omit next year's suffix on minutes and summaries released after December.
  if (date && !match[3] && end.slice(5, 7) === '12' && ['01', '02'].includes(date.slice(5, 7)))
    date = pageDate(year + 1, match[1], match[2]);
  if (!date || date < end) return unreadable();
  return {
    status: versions.length ? 'published' : 'scheduled',
    release_date: date,
    links: versions,
  } as const;
}

function calendar(root: Html.Document, url: string) {
  const tables = elements(root, 'table');
  if (!tables.length) return unreadable();
  const years = new Set<string>();
  const entries = tables.flatMap((table) => {
    // parse5 also builds a table for an interrupted response with no closing tag.
    if (!table.sourceCodeLocation?.endTag) return unreadable();
    const caption = elements(table, 'caption')[0];
    const year = caption && /^Table\s*:\s*(\d{4})$/.exec(pageText(caption))?.[1];
    const [first, ...headers] = elements(table, 'th').map(pageText);
    if (!year || first !== 'Date of MPM' || years.has(year)) return unreadable();
    years.add(year);
    const columns = headers.filter((header) => header !== 'Release Schedule').map(column);
    if (
      new Set(columns).size !== columns.length ||
      !columns.includes('minutes') ||
      !columns.includes('outlook_report') ||
      columns.length < 3
    )
      return unreadable();
    // A whitespace-only spacer separates April and May 2020.
    const rows = elements(table, 'tbody')
      .flatMap((body) => elements(body, 'tr'))
      .filter((row) => row.childNodes.some((child) => 'tagName' in child));
    if (!rows.length) return unreadable();
    return rows.map((row) => {
      const [meeting, ...cells] = elements(row, 'td');
      if (!meeting || cells.length !== columns.length) return unreadable();
      const dates = meetingDates(meeting, Number(year));
      return {
        name: `Monetary Policy Meeting, ${dates.end_date}`,
        url,
        ...dates,
        statement_links: links(meeting, url),
        documents: columns.map((kind, index) => {
          const cell = cells[index];
          if (!cell) return unreadable();
          return { kind, ...release(cell, dates.end_date, url) };
        }),
      };
    });
  });
  // A transfer can also end between complete tables. The annual index names every expected year.
  for (const link of elements(root, 'a')) {
    const href = link.attrs.find((attr) => attr.name === 'href')?.value;
    if (href && /^#p\d{4}$/.test(href) && !years.has(href.slice(2))) return unreadable();
  }
  return entries;
}

let snapshot: { expiresAtMs: number; entries: ReturnType<typeof calendar> } | undefined;

/** Keep a complete pair together across page turns and year boundaries. */
export async function policyMeetings(caller: AbortSignal) {
  caller.throwIfAborted();
  if (snapshot && snapshot.expiresAtMs > performance.now()) return snapshot.entries;
  const signal = AbortSignal.any([caller, AbortSignal.timeout(20_000)]);
  try {
    const current = calendar(await readPolicyPage('schedule', signal), POLICY_PAGES.schedule);
    const archive = calendar(await readPolicyPage('archive', signal), POLICY_PAGES.archive);
    const entries = [...current, ...archive].sort((a, b) => b.end_date.localeCompare(a.end_date));
    if (new Set(entries.map((row) => row.end_date)).size !== entries.length) return unreadable();
    caller.throwIfAborted();
    snapshot = { entries, expiresAtMs: performance.now() + 300_000 };
    return entries;
  } catch (cause) {
    caller.throwIfAborted();
    if (!(cause instanceof PolicyPageError)) throw cause;
    throw serviceUnavailable(
      'Could not read the complete BOJ meeting calendar.',
      { reason: 'policy_meetings_unavailable' },
      { cause },
    );
  }
}
