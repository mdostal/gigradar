import { parseHTML } from "linkedom";
import type { Gig } from "../types.js";

/**
 * Pure Ladders parsing (PANT-1960), kept free of the source registration in
 * ladders.ts so the gmail-digest source can parse Ladders alert emails
 * without registering a second source. Job URL shapes and email markup are
 * assumptions written against invented fixtures, not live-verified; see
 * ladders.ts.
 */

export const LADDERS_ORIGIN = "https://www.theladders.com";
/** Paid services and promotions. A control or block that reads like this is never part of applying. */
export const LADDERS_UPSELL =
  /\b(?:premium|upgrade|discount|\d+\s?% off|promo(?:tion)?|coupon|special offer|resume (?:writing|review|rewrite|makeover)|professional(?:ly)? (?:written )?resume|career coach(?:ing)?|boost (?:your|my) (?:profile|application)|featured applicant|pricing|subscribe|subscription|free trial|buy|purchase|checkout|paid service)\b/i;
/** Phrases Ladders and LinkedIn use for a posting that no longer takes applications. */
export const LADDERS_CLOSED_TEXT =
  /\b(?:no longer accepting applications|not currently accepting applications|this job (?:is|has) (?:closed|expired)|job (?:is )?closed|position (?:has been )?filled)\b/i;

/**
 * The Ladders job id in a Ladders URL: `/job/<slug>_<digits>` (optionally
 * followed by `/apply` or similar), or a `jobId` query parameter. Click
 * trackers and LinkedIn's externalApply links that wrap a Ladders URL in a
 * query parameter are unwrapped first.
 */
export function laddersJobId(value: string): string | undefined {
  const url = unwrapLaddersUrl(value);
  if (!url) return undefined;
  const fromPath = url.pathname.match(/^\/job\/(?:[^/]*_)?(\d{4,})(?:\/|$)/)?.[1];
  if (fromPath) return fromPath;
  const fromQuery = url.searchParams.get("jobId") ?? url.searchParams.get("job_id");
  return fromQuery && /^\d{4,}$/.test(fromQuery) ? fromQuery : undefined;
}

export function isLaddersHost(hostname: string): boolean {
  return hostname === "theladders.com" || hostname.endsWith(".theladders.com");
}

/** The theladders.com URL itself, or the first theladders.com URL wrapped in one of its query parameters. */
export function unwrapLaddersUrl(value: string): URL | undefined {
  const url = URL.parse(value.trim());
  if (!url || (url.protocol !== "https:" && url.protocol !== "http:")) return undefined;
  if (isLaddersHost(url.hostname) && url.pathname.startsWith("/job")) return url;
  for (const inner of url.searchParams.values()) {
    const wrapped = URL.parse(inner);
    if (wrapped && (wrapped.protocol === "https:" || wrapped.protocol === "http:") && isLaddersHost(wrapped.hostname)) return wrapped;
  }
  return isLaddersHost(url.hostname) ? url : undefined;
}

/** The listing's own Ladders URL: the job page path with no query or fragment. */
export function canonicalLaddersUrl(value: string): string | undefined {
  const url = unwrapLaddersUrl(value);
  if (!url || !laddersJobId(url.href)) return undefined;
  const path = url.pathname.match(/^\/job\/[^/]+/)?.[0];
  return path ? `${LADDERS_ORIGIN}${path}` : `${LADDERS_ORIGIN}/job/${laddersJobId(url.href)}`;
}

const FIGURE = String.raw`(\d[\d,]*(?:\.\d+)?)\s?([kKmM](?![a-zA-Z]))?`;
const MONEY = String.raw`\$\s?${FIGURE}`;
// The second figure may drop its dollar sign when it is written in full
// ("$150K - 180,000"), so "401k" or "40 hours" after a dash is not read as pay.
const SECOND = String.raw`(\$\s?|(?=\d{1,3}(?:,\d{3})+(?!\d)|\d{5,}))${FIGURE}`;
const UNIT = String.raw`(?:\s*(?:/|per|an?)\s*(hr|hour|yr|year|annum|month|mo)\b)?`;
// Each figure may carry its own unit ("$220,000.00/yr - $260,000.00/yr").
const PAY_RE = new RegExp(`${MONEY}(?:\\s?\\+)?${UNIT}(?:\\s*(?:-|–|—|to)\\s*${SECOND}${UNIT})?`, "i");
// What follows a number of people: "200,000+ global employees", "200,000-person company".
// "Staff" in a job title ("Staff Software Engineer") is not one.
const PEOPLE_RE = new RegExp(
  String.raw`^[\s+(]*(?:(?:-|–|—|to)\s*\d[\d,]*[\s+]*)?-?` +
  String.raw`(?:(?!(?:for|per|and|or|with|plus|in|at|to|an?|base|salary)\b)[a-z]+[\s-]+){0,2}` +
  String.raw`(?:employees|people|persons?|staff(?!\s+(?:[a-z]+\s+)?(?:engineer|developer|architect|scientist)\b)|workers|members|associates|colleagues|professionals|engineers|customers|clients|users|headcount|strong)\b`, "i");

/**
 * A pay range as Ladders prints it: "$150K - $200K", "$180K+", "$95/hr",
 * "$150,000 to $175,000 per year". A figure with a K/M suffix, or a bare
 * figure of 20,000 or more, is annual; a figure with no unit below that is
 * left unset rather than guessed. A second figure without a dollar sign is
 * read as written, and dropped with its unit when it cannot be the top of
 * the range.
 */
export function parseLaddersPay(text: string | null | undefined): Gig["rate"] | undefined {
  if (!text) return undefined;
  const m = PAY_RE.exec(text);
  if (!m) return undefined;
  const amount = (digits: string | undefined, suffix: string | undefined): number | undefined => {
    if (digits === undefined) return undefined;
    const n = Number(digits.replaceAll(",", ""));
    if (!Number.isFinite(n)) return undefined;
    // "$180,000k" is already in full: the suffix, its own or the first figure's, adds nothing.
    const mult = n >= 10_000 ? 1 : suffix?.toLowerCase() === "k" ? 1_000 : suffix?.toLowerCase() === "m" ? 1_000_000 : 1;
    return Math.round(n * mult);
  };
  const min = amount(m[1], m[2]);
  const firstUnit = m[3]?.toLowerCase();
  const plain = m[5] !== undefined && m[4] === "";
  // Only a figure with its own dollar sign takes the first figure's suffix.
  let max = amount(m[5], m[6] ?? (plain ? undefined : m[2]));
  let unitText = m[7]?.toLowerCase() ?? firstUnit;
  if (plain && max !== undefined && min !== undefined && (
    max < min ||
    (max >= 10_000 && (firstUnit ?? unitText)?.startsWith("h")) ||
    // No comma, no unit and not a round thousand: a postal code, not pay.
    (/^\d+$/.test(m[5]!) && !m[6] && !m[7] && max % 1_000 !== 0) ||
    PEOPLE_RE.test(text.slice(m.index + m[0].length))
  )) {
    max = undefined;
    unitText = firstUnit;
  }
  const unit: NonNullable<Gig["rate"]>["unit"] | undefined =
    unitText === "hr" || unitText === "hour" ? "hour" :
    unitText === "month" || unitText === "mo" ? "month" :
    unitText ? "year" :
    m[2] || (min ?? 0) >= 20_000 ? "year" : undefined;
  if (!unit || min === undefined) return undefined;
  return { unit, min, ...(max !== undefined && max >= min && { max }) };
}

/** True for a remote location, false for an explicitly on-site one, unset otherwise. */
export function laddersRemote(location: string | null | undefined): boolean | undefined {
  if (!location) return undefined;
  if (/\bremote\b/i.test(location)) return true;
  if (/\b(?:on-?site|in[- ]office)\b/i.test(location)) return false;
  return undefined;
}
// ---------------------------------------------------------------------------
// Job pages (PANT-3143)

/** What a Ladders job page gave: the posting itself, or a paid-upgrade offer in its place. */
export interface LaddersJobPage {
  /** "upsell" when the job URL led to a paid-upgrade offer instead of the posting. */
  kind: "posting" | "upsell";
  /** The listing's description as text, when the page shows one. */
  description?: string;
  /** The employer's own application link, when the page links to one. Never a theladders.com page. */
  applyUrl?: string;
}

/** Ladders pages that sell an upgrade. A job URL that lands on one shows no posting. */
const UPSELL_PATH = /^\/(?:premium|upgrade|pricing|plans?|checkout|subscribe|subscription|membership|join-premium)(?:\/|$)/i;
const UPSELL_BLOCK = /(?:^|[\s_-])(?:upsell|promo|offer|premium|paywall|ad|ads|advert|banner-ad)(?:$|[\s_-])/i;
const APPLY_LABEL = /\bapply\b/i;
const DESCRIPTION_SELECTOR = "[itemprop='description'], [class*='job-description'], [class*='jobDescription'], [data-job-description], #job-description";
/** Shorter than this, a description block is a teaser or a placeholder, not the listing. */
const MIN_DESCRIPTION_CHARS = 80;

function inUpsellBlock(el: Element): boolean {
  for (let cur: Element | null = el; cur; cur = cur.parentElement) {
    if (UPSELL_BLOCK.test(cur.getAttribute("class") ?? "") || cur.hasAttribute("data-upsell")) return true;
  }
  return false;
}

/** HTML (markup or an HTML string from JSON-LD) as text, one line per paragraph or list item. */
function descriptionText(html: string): string {
  const marked = html
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(?:p|div|li|h[1-6]|ul|ol|section|tr)>/gi, "\n")
    .replace(/<li\b[^>]*>/gi, "\n- ");
  const { document } = parseHTML(`<!doctype html><html><body>${marked}</body></html>`);
  for (const el of document.querySelectorAll("script, style")) el.remove();
  return (document.body.textContent ?? "")
    .split("\n")
    .map((line) => line.replace(/\s+/g, " ").trim())
    .filter((line) => line.length > 0 && line !== "-")
    .join("\n");
}

/** A real description: long enough, and not an upgrade teaser ("Upgrade to Premium to see the full description"). */
function usableDescription(text: string | undefined): string | undefined {
  if (!text || text.length < MIN_DESCRIPTION_CHARS) return undefined;
  if (text.length < 300 && LADDERS_UPSELL.test(text)) return undefined;
  return text;
}

function jsonLdDescription(document: Document): string | undefined {
  for (const script of document.querySelectorAll('script[type="application/ld+json"]')) {
    let data: unknown;
    try {
      data = JSON.parse(script.textContent ?? "");
    } catch {
      continue;
    }
    const nodes = Array.isArray(data) ? data : [data, ...((data as { "@graph"?: unknown[] } | null)?.["@graph"] ?? [])];
    for (const node of nodes) {
      const n = node as { "@type"?: unknown; description?: unknown } | null;
      if (n && n["@type"] === "JobPosting" && typeof n.description === "string") {
        const text = usableDescription(descriptionText(n.description));
        if (text) return text;
      }
    }
  }
  return undefined;
}

/**
 * The off-site URL a Ladders link leads to: the link itself when it leaves
 * theladders.com, or the first off-site URL a theladders.com redirect
 * carries in a query parameter. A link that stays on theladders.com (its own
 * apply flow, an upgrade page) has none.
 */
function offSiteUrl(href: string): string | undefined {
  const url = URL.parse(href, LADDERS_ORIGIN);
  if (!url || (url.protocol !== "https:" && url.protocol !== "http:")) return undefined;
  if (!isLaddersHost(url.hostname)) return url.href;
  for (const inner of url.searchParams.values()) {
    const wrapped = URL.parse(inner);
    if (wrapped && (wrapped.protocol === "https:" || wrapped.protocol === "http:") && !isLaddersHost(wrapped.hostname)) return wrapped.href;
  }
  return undefined;
}

/**
 * Read a Ladders job page, given the URL the browser ended on. A job URL
 * that ends on an upgrade page (`/premium`, `/upgrade`, `/pricing`, ...), or
 * a page with no description and no application link whose headings sell
 * an upgrade, is `upsell`. The application link is the first Apply link or
 * button whose target leaves theladders.com (unwrapped from a Ladders
 * redirect); a control whose label, target or container reads as an offer
 * is never taken, so an upgrade page is never the application route.
 */
export function parseLaddersJobPage(html: string, finalUrl: string): LaddersJobPage {
  const landed = URL.parse(finalUrl);
  if (landed && isLaddersHost(landed.hostname) && UPSELL_PATH.test(landed.pathname)) return { kind: "upsell" };
  const { document } = parseHTML(html);

  const block = [...document.querySelectorAll(DESCRIPTION_SELECTOR)].find((el) => !inUpsellBlock(el));
  const description = jsonLdDescription(document) ?? usableDescription(block ? descriptionText(block.innerHTML) : undefined);

  let applyUrl: string | undefined;
  for (const el of document.querySelectorAll("a[href], [data-apply-url]")) {
    const label = (el.getAttribute("aria-label") || el.textContent || "").replace(/\s+/g, " ").trim();
    if (!APPLY_LABEL.test(label) || LADDERS_UPSELL.test(label) || inUpsellBlock(el)) continue;
    const target = offSiteUrl(el.getAttribute("data-apply-url") ?? el.getAttribute("href") ?? "");
    if (!target || LADDERS_UPSELL.test(URL.parse(target)?.pathname.replace(/[-/]/g, " ") ?? "")) continue;
    applyUrl = target;
    break;
  }

  if (!description && !applyUrl) {
    const headings = [...document.querySelectorAll("title, h1, h2")].map((el) => el.textContent ?? "").join(" ");
    if (LADDERS_UPSELL.test(headings)) return { kind: "upsell" };
  }
  return { kind: "posting", ...(description && { description }), ...(applyUrl && { applyUrl }) };
}

// ---------------------------------------------------------------------------
// Alert emails

export type LaddersEmailKind = "new-match" | "company-hiring" | "pay-band" | "unknown";

const EMAIL_SKIP_LINE = /^(?:view (?:job|details|all)|apply(?: now)?|see (?:job|more|all)|save|unsubscribe|new|featured|\W*)$/i;

/** True when an email body links to at least one Ladders job page. */
export function isLaddersAlertEmail(html: string): boolean {
  const { document } = parseHTML(`<!doctype html><html><body>${html}</body></html>`);
  return [...document.querySelectorAll("a[href]")].some((a) => laddersJobId(a.getAttribute("href") ?? "") !== undefined);
}

/** Which Ladders alert this is, from its heading text. */
export function laddersEmailKind(text: string): LaddersEmailKind {
  if (/\bis hiring\b|\bnew jobs? at\b/i.test(text)) return "company-hiring";
  if (/\$\s?\d[\d,]*\s?[kK]?\s?\+|\bpay(?:ing)? band\b|\bjobs? paying\b/i.test(text)) return "pay-band";
  if (/\bmatch(?:es|ed)?\b|\brecommended\b/i.test(text)) return "new-match";
  return "unknown";
}

/**
 * Parse a Ladders alert email (new matches, "<Company> is hiring", pay-band
 * digests) into listings. Deterministic, no LLM: each listing is the block
 * around one Ladders job link; the link text is the title and the block's
 * other lines give employer, pay and location. A company-hiring email
 * names the employer once in its heading, which every listing inherits
 * when its block does not name one. A pay-band digest's band ("$200K+")
 * is the pay floor Ladders states for each listing in it, used only when
 * the listing's own block shows no pay.
 *
 * `sourceId` is the digest source's id; `externalId` and `url` are the
 * canonical Ladders job URL, so the store links the email listing to the
 * direct Ladders listing by job id.
 */
export function parseLaddersAlertEmail(html: string, sourceId: string): Gig[] {
  const { document } = parseHTML(`<!doctype html><html><body>${html}</body></html>`);
  const body = document.body as unknown as Element;
  const lines = (el: Element): string[] => {
    const out: string[] = [];
    const walk = (node: Element) => {
      const ownText = [...node.childNodes].filter((child) => child.nodeType === 3).map((child) => child.textContent ?? "").join(" ").replace(/\s+/g, " ").trim();
      if (ownText) out.push(ownText);
      for (const child of node.children) walk(child);
    };
    walk(el);
    return out;
  };
  const headingText = [...body.querySelectorAll("h1, h2, h3, title, [class*='heading'], [class*='header']")].map((el) => el.textContent ?? "").join(" ");
  const kind = laddersEmailKind(headingText);
  const hiringCompany = kind === "company-hiring"
    ? headingText.match(/([A-Z][\w&.,' -]{0,80}?)\s+is hiring\b/)?.[1]?.trim() ?? headingText.match(/\bnew jobs? at\s+([A-Z][\w&.,' -]{0,80}?)(?:[.!:]|$)/i)?.[1]?.trim()
    : undefined;
  const band = kind === "pay-band" ? parseLaddersPay(headingText.match(/\$\s?\d[\d,]*\s?[kK]?\s?\+?/)?.[0]) : undefined;

  const links = [...body.querySelectorAll("a[href]")].filter((a) => laddersJobId(a.getAttribute("href") ?? "") !== undefined);
  const jobIdOf = (a: Element) => laddersJobId(a.getAttribute("href") ?? "");
  const gigs = new Map<string, Gig>();
  for (const link of links) {
    const jobId = jobIdOf(link)!;
    if (gigs.has(jobId)) continue;
    const url = canonicalLaddersUrl(link.getAttribute("href") ?? "");
    if (!url) continue;
    let block: Element = link;
    for (let i = 0; i < 8 && block.parentElement && block.parentElement !== body; i++) {
      const parent: Element = block.parentElement;
      if ([...parent.querySelectorAll("a[href]")].some((other) => { const id = jobIdOf(other); return id !== undefined && id !== jobId; })) break;
      block = parent;
    }
    // The title is the first job link in the block with readable text (an
    // image link and a "View job" button usually share the same href).
    const titleLink = [...block.querySelectorAll("a[href]")].find((a) => jobIdOf(a) === jobId && !EMAIL_SKIP_LINE.test((a.textContent ?? "").trim()));
    const title = (titleLink?.textContent ?? "").replace(/\s+/g, " ").trim();
    if (!title) continue;
    const rest = lines(block).filter((line) => line !== title && !EMAIL_SKIP_LINE.test(line));
    const payLine = rest.find((line) => parseLaddersPay(line) !== undefined);
    const locationLine = rest.find((line) => line !== payLine && (/\bremote\b|\bhybrid\b|\bon-?site\b/i.test(line) || /,\s*[A-Z]{2}\b/.test(line)));
    const companyLine = rest.find((line) => line !== payLine && line !== locationLine && !LADDERS_CLOSED_TEXT.test(line) && line.length <= 120);
    const gig: Gig = { sourceId, externalId: url, title, url, raw: { ladders: { jobId, emailKind: kind } } };
    const company = companyLine ?? hiringCompany;
    if (company) gig.company = company;
    const rate = parseLaddersPay(payLine) ?? band;
    if (rate) gig.rate = rate;
    const remote = laddersRemote(locationLine);
    if (remote !== undefined) gig.remote = remote;
    if (rest.some((line) => LADDERS_CLOSED_TEXT.test(line))) gig.closed = true;
    gigs.set(jobId, gig);
  }
  return [...gigs.values()];
}

