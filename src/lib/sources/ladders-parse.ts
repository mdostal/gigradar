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

const MONEY = String.raw`\$\s?(\d[\d,]*(?:\.\d+)?)\s?([kKmM](?![a-zA-Z]))?`;
const UNIT = String.raw`(?:\s*(?:/|per|an?)\s*(hr|hour|yr|year|annum|month|mo)\b)?`;
// Each figure may carry its own unit ("$220,000.00/yr - $260,000.00/yr").
const PAY_RE = new RegExp(`${MONEY}(?:\\s?\\+)?${UNIT}(?:\\s*(?:-|–|—|to)\\s*${MONEY}${UNIT})?`, "i");

/**
 * A pay range as Ladders prints it: "$150K - $200K", "$180K+", "$95/hr",
 * "$150,000 to $175,000 per year". A figure with a K/M suffix, or a bare
 * figure of 20,000 or more, is annual; a figure with no unit below that is
 * left unset rather than guessed.
 */
export function parseLaddersPay(text: string | null | undefined): Gig["rate"] | undefined {
  if (!text) return undefined;
  const m = PAY_RE.exec(text);
  if (!m) return undefined;
  const amount = (digits: string | undefined, suffix: string | undefined): number | undefined => {
    if (digits === undefined) return undefined;
    const n = Number(digits.replaceAll(",", ""));
    if (!Number.isFinite(n)) return undefined;
    const mult = suffix?.toLowerCase() === "k" ? 1_000 : suffix?.toLowerCase() === "m" ? 1_000_000 : 1;
    return Math.round(n * mult);
  };
  const min = amount(m[1], m[2]);
  const max = amount(m[4], m[5] ?? (m[4] !== undefined ? m[2] : undefined));
  const unitText = (m[6] ?? m[3])?.toLowerCase();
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
  if (/\b(?:on-?site|in[- ](?:office|person))\b/i.test(location)) return false;
  return undefined;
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

