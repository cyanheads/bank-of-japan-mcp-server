/** src/services/boj-current-policy.ts — the BOJ's published guideline and related home-page fields. */
import type { DefaultTreeAdapterTypes as Html } from 'parse5';
import {
  elements,
  POLICY_PAGES,
  PolicyPageError,
  pageDate,
  pageText,
  readPolicyPage,
} from './boj-policy-pages.js';

function nextMeeting(label: string) {
  const match =
    /^([A-Za-z]+)\.? (\d{1,2})(?: (?:and|-) (?:([A-Za-z]+)\.? )?(\d{1,2}))?, (\d{4})$/.exec(label);
  if (!match?.[1] || !match[2]) return null;
  const start_date = pageDate(Number(match[5]), match[1], match[2]);
  const end_date = match[4]
    ? pageDate(Number(match[5]), match[3] ?? match[1], match[4])
    : start_date;
  return start_date && end_date && end_date >= start_date ? { start_date, end_date } : null;
}

function depositRate(label: string) {
  const match = /^([-+]?\d+(?:\.\d+)?) ?% since ([A-Za-z]+)\.? (\d{1,2}), (\d{4})$/.exec(label);
  if (!match?.[2] || !match[3]) return null;
  const effective_date = pageDate(Number(match[4]), match[2], match[3]);
  const value = Number(match[1]);
  return effective_date && Number.isFinite(value)
    ? { value, unit: 'percent' as const, effective_date }
    : null;
}

function summary(root?: Html.Document) {
  const heading = root && elements(root, 'h3').find((h) => pageText(h) === 'Guideline');
  const children = heading?.parentNode?.childNodes;
  const paragraph =
    children &&
    heading &&
    children.slice(children.indexOf(heading) + 1).find((child) => 'tagName' in child);
  // The guideline is linked under its heading. parse5 also builds nodes for a cut response.
  const quote =
    paragraph?.tagName === 'p' && paragraph.sourceCodeLocation?.endTag
      ? elements(paragraph, 'a')[0]
      : undefined;
  const guideline = quote?.sourceCodeLocation?.endTag ? pageText(quote) : undefined;
  const fields = new Map<string, string>();
  if (root)
    for (const anchor of elements(root, 'a')) {
      if (!anchor.sourceCodeLocation?.endTag) continue;
      const heading = elements(anchor, 'b')[0];
      if (!heading) continue;
      const title = pageText(heading);
      fields.set(title, pageText(anchor).slice(title.length).trim());
    }
  const next_meeting = nextMeeting(fields.get('Next Monetary Policy Meeting Date') ?? '');
  const deposit_facility_rate = depositRate(
    fields.get('Interest Rate Applied to the Complementary Deposit Facility') ?? '',
  );
  const values = { guideline, next_meeting, deposit_facility_rate };
  const policy_unavailable = (
    ['guideline', 'next_meeting', 'deposit_facility_rate'] as const
  ).filter((field) => !values[field]);
  return {
    guideline: guideline || 'BOJ guideline unavailable. Retry the BOJ home page.',
    next_meeting,
    deposit_facility_rate,
    policy_unavailable,
    policy_source: POLICY_PAGES.home,
  };
}

let cached: { expiresAtMs: number; value: ReturnType<typeof summary> } | undefined;

/** Failure of this optional read must not hide API rates or cancel a usable continuation. */
export async function currentPolicy(caller: AbortSignal, remainingMs = 8_000) {
  caller.throwIfAborted();
  if (cached && cached.expiresAtMs > performance.now()) return cached.value;
  const timeoutMs = Math.min(8_000, Math.floor(remainingMs));
  if (timeoutMs <= 0) return summary();
  const signal = AbortSignal.any([caller, AbortSignal.timeout(timeoutMs)]);
  let page: Html.Document | undefined;
  try {
    page = await readPolicyPage('home', signal);
  } catch (error) {
    caller.throwIfAborted();
    if (!(error instanceof PolicyPageError)) throw error;
  }
  const value = summary(page);
  if (!value.policy_unavailable.length) cached = { value, expiresAtMs: performance.now() + 60_000 };
  return value;
}
