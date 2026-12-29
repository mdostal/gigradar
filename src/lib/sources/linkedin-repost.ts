import { parseHTML } from "linkedom";
import type { Gig } from "../types.js";
import { listAwaitingPageRead } from "../store/index.js";
import { LADDERS_CLOSED_TEXT, canonicalLaddersUrl, laddersJobId, parseLaddersPay } from "./ladders-parse.js";

/**
 * LinkedIn jobs reposted by Ladders (PANT-1960). Ladders posts its own
 * listings on LinkedIn under the company name "Ladders"; the Apply button
 * leaves LinkedIn for the Ladders job page, and the employer is usually
 * named only by industry ("a leader in the healthcare space"). Reading the
 * posting's public detail page gives the pay, the industry hint, the closed
 * state and the off-site Apply URL. The store keys that Apply URL as
 * `ladders:<id>` (store/listing-identity.ts), so the repost merges with the
 * direct Ladders listing instead of making a second gig.
 *
 * The detail URL is LinkedIn's public guest posting endpoint, the same
 * cookieless guest surface linkedin.ts reads. Its markup (the
 * `compensation__salary` block, the hidden `<code id="applyUrl">` comment,
 * the closed banner) is written against invented fixtures, not checked live
 * in this change; a posting the parser cannot read is left unenriched.
 */

export const LINKEDIN_POSTING_URL = "https://www.linkedin.com/jobs-guest/jobs/api/jobPosting/";
/** Detail fetches per scan, so a feed full of reposts cannot fan out without bound. */
export const MAX_REPOST_DETAILS = 15;
/** The share of that budget for listed gigs a scan had closed: only their own page can open them again (#700). */
const MAX_CLOSED_GIG_DETAILS = 3;

export interface LinkedInPosting {
  company?: string;
  description?: string;
  pay?: string;
  /** Off-site Apply URL with any LinkedIn redirect unwrapped. */
  applyUrl?: string;
  closed: boolean;
  industryHint?: string;
}

const clean = (value: string | null | undefined): string | undefined => {
  const text = (value ?? "").replace(/\s+/g, " ").trim();
  return text.length > 0 ? text : undefined;
};

/** The phrase a repost uses for the hidden employer's industry, when it has one. */
export function industryHintFrom(text: string | undefined): string | undefined {
  if (!text) return undefined;
  const patterns = [
    /\bindustry:\s*([A-Za-z][\w &/,-]{1,60}?)(?:[.;\n]|$)/i,
    /\b(?:a|an)\s+(?:leading|leader in(?: the)?|growing|established|well-funded|top)\s+([A-Za-z][\w &/-]{1,50}?)\s+(?:company|firm|organization|space|industry|sector|business)\b/i,
    /\bin the\s+([A-Za-z][\w &/-]{1,50}?)\s+(?:space|industry|sector)\b/i,
  ];
  for (const re of patterns) {
    const hint = clean(re.exec(text)?.[1]);
    if (hint) return hint;
  }
  return undefined;
}

/** The posting's real off-site apply target, unwrapping LinkedIn's externalApply redirect. */
function unwrapApplyUrl(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const url = URL.parse(value.trim().replace(/^"|"$/g, ""));
  if (!url || (url.protocol !== "https:" && url.protocol !== "http:")) return undefined;
  if (/(^|\.)linkedin\.com$/.test(url.hostname)) {
    const inner = url.searchParams.get("url");
    return inner ? unwrapApplyUrl(inner) : undefined;
  }
  return url.href;
}

/** Read a LinkedIn guest job-posting page. */
export function parseLinkedInPosting(html: string): LinkedInPosting {
  const { document } = parseHTML(html);
  const text = (selector: string) => clean(document.querySelector(selector)?.textContent);
  const description = text(".show-more-less-html__markup, .description__text");
  // LinkedIn ships the off-site Apply URL inside an HTML comment in a hidden
  // <code id="applyUrl">; fall back to any link that already points off-site
  // to Ladders.
  const codeComment = document.querySelector("code#applyUrl")?.innerHTML.match(/<!--\s*([\s\S]*?)\s*-->/)?.[1];
  const laddersLink = [...document.querySelectorAll("a[href]")].map((a) => a.getAttribute("href") ?? "").find((href) => laddersJobId(href) !== undefined);
  const applyUrl = unwrapApplyUrl(codeComment) ?? unwrapApplyUrl(laddersLink);
  const closedBanner = text(".closed-job, .closed-job__flavor--closed, [class*='closed-job']");
  const posting: LinkedInPosting = {
    closed: LADDERS_CLOSED_TEXT.test(closedBanner ?? "") || LADDERS_CLOSED_TEXT.test(text(".top-card-layout, .topcard") ?? ""),
  };
  const company = text(".topcard__org-name-link, .top-card-layout__second-subline a");
  if (company) posting.company = company;
  if (description) posting.description = description;
  const pay = text(".compensation__salary, .salary");
  if (pay) posting.pay = pay;
  if (applyUrl) posting.applyUrl = applyUrl;
  const industryHint = industryHintFrom(description);
  if (industryHint) posting.industryHint = industryHint;
  return posting;
}

/**
 * What a posting page says about taking applications. LinkedIn also answers
 * with a sign-in wall, so a page with none of a posting's fields is unclear.
 */
function pageState(posting: LinkedInPosting): Pick<Gig, "closed" | "pageRead"> {
  if (posting.closed) return { closed: true };
  return { pageRead: posting.company || posting.description || posting.applyUrl ? "open" : "unclear" };
}

/** True for a LinkedIn listing posted under the company name Ladders. */
export function isLaddersRepost(gig: Pick<Gig, "company">): boolean {
  return /^(?:the\s*)?ladders(?:,?\s*inc\.?)?$/i.test((gig.company ?? "").trim());
}

/**
 * Apply a Ladders repost's detail page to its gig. The company is cleared:
 * "Ladders" is the reposter, not the employer, and a wrong employer would
 * mislead company memory and dedup. Pay comes from the posting (or the
 * Ladders-style pay text in the description), the Ladders job id from the
 * Apply URL; unknown fields stay unset.
 */
export function applyLaddersRepost(gig: Gig, posting: LinkedInPosting): Gig {
  const out: Gig = { ...gig };
  delete out.company;
  const jobId = posting.applyUrl ? laddersJobId(posting.applyUrl) : undefined;
  if (posting.applyUrl) out.applyUrl = jobId ? canonicalLaddersUrl(posting.applyUrl) ?? posting.applyUrl : posting.applyUrl;
  const rate = parseLaddersPay(posting.pay) ?? parseLaddersPay(posting.description?.match(/\$\s?\d[\d,]*\s?[kK]?(?:\s*(?:-|–|to)\s*\$\s?\d[\d,]*\s?[kK]?)?(?:\s*(?:\/|per)\s*(?:hr|hour|yr|year))?/)?.[0]);
  if (rate) out.rate = rate;
  if (posting.description && !out.description) out.description = posting.description;
  Object.assign(out, pageState(posting));
  out.raw = {
    ...(typeof gig.raw === "object" && gig.raw !== null ? gig.raw : { listing: gig.raw }),
    ladders: { reposter: "Ladders", ...(jobId && { jobId }), ...(posting.industryHint && { industryHint: posting.industryHint }) },
  };
  return out;
}

/**
 * Enrich every Ladders repost among `gigs` from its public detail page (at
 * most MAX_REPOST_DETAILS per call). `jobIdOf` reads the LinkedIn job id.
 * A detail page that fails to load leaves its gig as it was: the listing
 * still came from the search, only the enrichment is missing.
 *
 * Up to MAX_CLOSED_GIG_DETAILS of those reads go to listed gigs, reposts or
 * not, that a scan had closed, oldest reading first, to learn whether they
 * are open again.
 */
export async function enrichLaddersReposts(
  gigs: Gig[],
  jobIdOf: (gig: Gig) => string | undefined,
  fetchImpl: typeof fetch = fetch,
): Promise<Gig[]> {
  const awaiting = new Set(listAwaitingPageRead(gigs.filter((gig) => /^\d+$/.test(jobIdOf(gig) ?? ""))).slice(0, MAX_CLOSED_GIG_DETAILS));
  let budget = MAX_REPOST_DETAILS - awaiting.size;
  const out: Gig[] = [];
  for (const gig of gigs) {
    const reopening = awaiting.has(gig);
    const jobId = reopening || isLaddersRepost(gig) ? jobIdOf(gig) : undefined;
    if (!jobId || !/^\d+$/.test(jobId) || (!reopening && budget <= 0)) {
      out.push(gig);
      continue;
    }
    if (!reopening) budget--;
    // A closed gig whose page fails still had its turn.
    const unread: Gig = reopening ? { ...gig, pageRead: "unclear" } : gig;
    try {
      const res = await fetchImpl(`${LINKEDIN_POSTING_URL}${jobId}`, { headers: { accept: "text/html" } });
      if (!res.ok) out.push(unread);
      else {
        const posting = parseLinkedInPosting(await res.text());
        out.push(isLaddersRepost(gig) ? applyLaddersRepost(gig, posting) : { ...gig, ...pageState(posting) });
      }
    } catch {
      out.push(unread);
    }
  }
  return out;
}

/** How many listings a scan reads the full description of, unless the source config says otherwise (`settings.descriptionDetails`). */
export const MAX_DESCRIPTION_DETAILS = 25;

/**
 * PANT-2813: the full job description for each gig among `gigs` that came
 * without one, read from LinkedIn's public posting page (at most `limit`
 * per call; 0 reads none). A tailored resume needs the description to
 * tailor to. A page that fails to load, or holds no description, leaves its
 * gig as it was; a page that says the posting is closed marks it closed.
 */
export async function enrichLinkedInDescriptions(
  gigs: Gig[],
  jobIdOf: (gig: Gig) => string | undefined,
  limit = MAX_DESCRIPTION_DETAILS,
  fetchImpl: typeof fetch = fetch,
): Promise<Gig[]> {
  let budget = limit;
  const out: Gig[] = [];
  for (const gig of gigs) {
    const jobId = gig.description?.trim() ? undefined : jobIdOf(gig);
    if (!jobId || !/^\d+$/.test(jobId) || budget <= 0) {
      out.push(gig);
      continue;
    }
    budget--;
    try {
      const res = await fetchImpl(`${LINKEDIN_POSTING_URL}${jobId}`, { headers: { accept: "text/html" } });
      if (!res.ok) {
        out.push(gig);
        continue;
      }
      const posting = parseLinkedInPosting(await res.text());
      out.push({ ...gig, ...(posting.description && { description: posting.description }), ...pageState(posting) });
    } catch {
      out.push(gig);
    }
  }
  return out;
}
