/** src/services/boj-policy-pages.ts — official page transport and English BOJ page fields. */
import { setTimeout as delay } from 'node:timers/promises';
import { type DefaultTreeAdapterTypes as Html, parse } from 'parse5';
import { bojRetryAfterMs, waitForBoj } from './boj-client.js';

/** BOJ pages with policy data outside Time-Series Data Search. */
export const POLICY_PAGES = {
  home: 'https://www.boj.or.jp/en/index.htm',
  schedule: 'https://www.boj.or.jp/en/mopo/mpmsche_minu/index.htm',
  archive: 'https://www.boj.or.jp/en/mopo/mpmsche_minu/past.htm',
} as const;

/** Terms attached to quotations from the BOJ website. */
export const POLICY_CREDIT = 'Bank of Japan website, not for commercial reproduction.';

/** Only unavailable BOJ pages may degrade the optional summary. */
export class PolicyPageError extends Error {}

/** Read one fixed BOJ page, including the pacer and body in the caller's deadline. */
export async function readPolicyPage(
  page: keyof typeof POLICY_PAGES,
  signal: AbortSignal,
): Promise<Html.Document> {
  const url = new URL(POLICY_PAGES[page]);
  for (let attempt = 1; ; attempt++) {
    let body: string;
    try {
      await waitForBoj(signal);
      const response = await fetch(url, {
        signal,
        redirect: 'error',
        headers: { accept: 'text/html' },
      });
      if (response.status !== 200) {
        await response.body?.cancel();
        if (attempt === 1 && [408, 429, 500, 502, 503, 504].includes(response.status)) {
          const wait = bojRetryAfterMs(response);
          if (wait > 0) await delay(wait, undefined, { signal });
          continue;
        }
        throw new PolicyPageError('BOJ policy page unavailable.');
      }
      body = await response.text();
      signal.throwIfAborted();
    } catch (cause) {
      if (cause instanceof PolicyPageError) throw cause;
      if (!signal.aborted && cause instanceof Error && cause.name === 'AbortError') throw cause;
      if (!signal.aborted && attempt === 1) continue;
      throw new PolicyPageError('BOJ policy request failed.', { cause });
    }
    return parse(body, { sourceCodeLocationInfo: true });
  }
}

function* descendants(root: Html.ParentNode) {
  const pending: Html.ChildNode[] = [...root.childNodes].reverse();
  while (pending.length) {
    const child = pending.pop();
    if (!child) continue;
    yield child;
    if ('tagName' in child)
      for (let i = child.childNodes.length - 1; i >= 0; i--) {
        const node = child.childNodes[i];
        if (node) pending.push(node);
      }
  }
}

/** Collect matching descendants in document order. */
export function elements(root: Html.ParentNode, tag: string): Html.Element[] {
  return descendants(root)
    .filter((child): child is Html.Element => 'tagName' in child && child.tagName === tag)
    .toArray();
}

/** Collapse layout whitespace while keeping the published wording and punctuation. */
export function pageText(root: Html.Element): string {
  const parts: string[] = [];
  for (const child of descendants(root)) {
    if ('value' in child) parts.push(child.value);
    else if ('tagName' in child && child.tagName === 'br') parts.push(' ');
  }
  return parts.join('').replace(/\s+/g, ' ').trim();
}

/** Read English month names, including both Sep. and Sept. as used in the archive. */
export function pageDate(year: number, month: string, day: string): string | null {
  const names = [
    'January',
    'February',
    'March',
    'April',
    'May',
    'June',
    'July',
    'August',
    'September',
    'October',
    'November',
    'December',
  ];
  const index = names.findIndex(
    (name) =>
      name === month || name.slice(0, 3) === month || (month === 'Sept' && name === 'September'),
  );
  if (index === -1) return null;
  const value = new Date(Date.UTC(year, index, Number(day)));
  return value.getUTCMonth() === index ? value.toISOString().slice(0, 10) : null;
}
