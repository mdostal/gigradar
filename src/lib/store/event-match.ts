// "Is this the same event?" for In person events (#727). The same meetup can
// arrive from a confirmation mail, a calendar feed and a pasted link; each
// must end up as one row. The rule from text-key.ts holds here too: when
// unsure, keep the difference. Two rows for one event cost the owner a look;
// one row for two events hides one of them.
import { foldText, keyTokens } from "./text-key.js";

const TRACKING = /^(?:utm_.*|aff|ref|ref_src|refId|fbclid|gclid|mc_[a-z]+|_ga|source|eventOrigin)$/i;

/** The link without tracking parameters, `www.` or a trailing slash. The hash stays: a mail client keeps the thread there. */
export function canonicalEventUrl(url: string | null | undefined): string | null {
  if (!url || !URL.canParse(url)) return null;
  const parsed = new URL(url);
  for (const key of [...parsed.searchParams.keys()]) if (TRACKING.test(key)) parsed.searchParams.delete(key);
  parsed.searchParams.sort();
  const path = parsed.pathname.replace(/\/+$/, "");
  const query = parsed.searchParams.toString();
  return `${parsed.protocol}//${parsed.hostname.replace(/^www\./, "").toLowerCase()}${path}${query ? `?${query}` : ""}${parsed.hash}`;
}

// Words every event title shares; matching on them alone would merge unrelated events.
const COMMON = new Set([
  "the", "and", "for", "with", "event", "events", "meetup", "meet", "night", "monthly", "weekly", "group",
  "jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "sept", "oct", "nov", "dec",
  "january", "february", "march", "april", "june", "july", "august", "september", "october", "november", "december",
  "invitation", "invite", "invited", "registration", "confirmed", "confirmation", "rsvp", "you're", "your", "you",
  "tickets", "ticket", "registered", "reminder", "updated",
]);

export function eventTitleTokens(title: string): Set<string> {
  return new Set(keyTokens(foldText(title)).filter((t) => t.length > 1 && !COMMON.has(t) && !/^\d{1,2}$/.test(t)));
}

export interface EventIdentity {
  url: string | null;
  title: string;
  date: string;
  dateKnown: boolean;
  venue?: string | null;
  address?: string | null;
}

const placeTokens = (e: EventIdentity) => eventTitleTokens([e.venue, e.address].filter(Boolean).join(" "));

const TWO_HOURS = 2 * 3_600_000;

/**
 * The same title (at least two thirds of the distinctive words of the
 * longer one shared), and either: the same link (after canonicalEventUrl)
 * with start times within two hours or one unknown, since a series or a venue
 * page shares one link across dates and events; or both start times known,
 * within two hours, and no two known places with no word in common.
 */
export function sameEvent(a: EventIdentity, b: EventIdentity): boolean {
  const close = a.dateKnown && b.dateKnown && Math.abs(Date.parse(a.date) - Date.parse(b.date)) <= TWO_HOURS;
  const left = eventTitleTokens(a.title);
  const right = eventTitleTokens(b.title);
  const shared = [...left].filter((t) => right.has(t)).length;
  const sameTitle = shared > 0 && shared / Math.max(left.size, right.size) >= 2 / 3;
  const urlA = canonicalEventUrl(a.url);
  if (urlA && urlA === canonicalEventUrl(b.url)) return sameTitle && (close || !a.dateKnown || !b.dateKnown);
  if (!close) return false;
  const placeA = placeTokens(a);
  const placeB = placeTokens(b);
  if (placeA.size && placeB.size && ![...placeA].some((t) => placeB.has(t))) return false;
  return sameTitle;
}
