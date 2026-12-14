/**
 * RFP & High-Intent Forum / Board Discovery Sources:
 *   - `hn-builders`: Hacker News Algolia Search API (Ask HN / Who is hiring / Freelancer / RFP build requests)
 *   - `reddit-forhire`: Reddit public JSON endpoints for high-intent hiring / build-request posts
 *   - `sam-gov-rfps`: SAM.gov Public Opportunities API (IT/AI/Software/R&D/Drone NAICS codes)
 *   - `state-rfp-boards`: Extensible RSS & HTML procurement board parser (Nebraska DAS, Omaha/Douglas County, custom state/local portals)
 *
 * Read-only discovery sources: no SubmitAdapter is registered, and every
 * source is `incremental: true` (absence on a rolling feed does not imply delisting).
 */
import { createHash } from "node:crypto";
import { parseHTML } from "linkedom";
import { z } from "zod";
import type { Gig, SourceConfig } from "../types.js";
import type { Source } from "./source.js";

export type RawGig = Gig;

const FETCH_TIMEOUT_MS = 15_000;
const USER_AGENT = "gigradar/1.0 (+https://github.com/mdostal/gigradar)";

export const SAM_GOV_SETUP_HINT =
  "SAM.gov source requires SAM_GOV_API_KEY (free public key from https://sam.gov/profile/details). Set SAM_GOV_API_KEY in your environment or settings.apiKey to enable federal RFP scanning.";

export const DEFAULT_HN_QUERIES = [
  "SEEKING FREELANCER",
  "fractional CTO",
  "looking for developer AI automation",
  "RFP software",
] as const;

export const DEFAULT_REDDIT_SUBREDDITS = [
  "forhire",
  "freelance_forhire",
  "startups",
  "SaaS",
  "AI_Agents",
  "Entrepreneur",
] as const;

export const DEFAULT_SAM_NAICS_CODES = [
  "541511", // Custom Computer Programming Services
  "541512", // Computer Systems Design Services
  "541519", // Other Computer Related Services
  "541715", // R&D in Physical, Engineering, and Life Sciences (AI/Drones/Systems)
] as const;

export interface StateRfpFeedSpec {
  id: string;
  agency: string;
  url: string;
  format?: "auto" | "rss" | "html";
}

export const DEFAULT_STATE_RFP_FEEDS: readonly StateRfpFeedSpec[] = [
  {
    id: "nebraska-das",
    agency: "Nebraska DAS State Purchasing Bureau",
    url: "https://das.nebraska.gov/materiel/bid-opportunities.html",
    format: "html",
  },
  {
    id: "omaha-douglas",
    agency: "City of Omaha / Douglas County Procurement",
    url: "https://procurement.cityofomaha.org/bids",
    format: "html",
  },
];

// ---------------------------------------------------------------------------
// Shared text / pay / date / URL helpers

function htmlToPlainText(html: string | null | undefined): string {
  if (!html) return "";
  const spaced = html
    .replace(/<\s*br\s*\/?>/gi, "\n")
    .replace(/<\/\s*(?:p|div|li|tr|h[1-6]|blockquote|pre)\s*>/gi, "\n");
  const { document } = parseHTML(`<!doctype html><html><body>${spaced}</body></html>`);
  return (document.body?.textContent ?? "")
    .replace(/[ \t\r]+/g, " ")
    .replace(/\n[ \t]+/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function decodeXml(value: string): string {
  return value
    .replace(/^<!\[CDATA\[([\s\S]*)\]\]>$/, "$1")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, d: string) => String.fromCodePoint(Number(d)))
    .replace(/&#x([0-9a-f]+);/gi, (_, h: string) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&amp;/g, "&");
}

function parseNumericToken(raw: string): number | undefined {
  const cleaned = raw.replace(/[$,\s]/g, "").toLowerCase();
  const m = /^(\d+(?:\.\d+)?)([km])?$/.exec(cleaned);
  if (!m) return undefined;
  const base = Number(m[1]);
  if (!Number.isFinite(base) || base <= 0) return undefined;
  const mult = m[2] === "m" ? 1_000_000 : m[2] === "k" ? 1_000 : 1;
  return Math.round(base * mult);
}

/**
 * Extracts a structured rate (hour / month / year) from freeform forum/RFP text.
 */
export function extractRateFromText(text: string): Gig["rate"] | undefined {
  // Hourly range or single: $150-$250/hr, $175/hour, $200 per hr
  const hourly = /\$\s*(\d+(?:,\d{3})*(?:\.\d+)?)\s*(?:(?:-|–|to)\s*\$?\s*(\d+(?:,\d{3})*(?:\.\d+)?))?\s*(?:\/|\s*per\s*|\s*an?\s*)(?:hr|hour)\b/i.exec(text);
  if (hourly) {
    const min = parseNumericToken(hourly[1]!);
    const max = hourly[2] ? parseNumericToken(hourly[2]) : undefined;
    if (min !== undefined) return { unit: "hour", min, ...(max !== undefined ? { max } : {}) };
  }

  // Monthly: $10k-$15k/mo, $12,000/month
  const monthly = /\$\s*(\d+(?:,\d{3})*(?:\.\d+)?\s*[kKmM]?)\s*(?:(?:-|–|to)\s*\$?\s*(\d+(?:,\d{3})*(?:\.\d+)?\s*[kKmM]?))?\s*(?:\/|\s*per\s*|\s*a\s*)(?:mo|month)\b/i.exec(text);
  if (monthly) {
    const min = parseNumericToken(monthly[1]!);
    const max = monthly[2] ? parseNumericToken(monthly[2]) : undefined;
    if (min !== undefined) return { unit: "month", min, ...(max !== undefined ? { max } : {}) };
  }

  // Annual: $180k-$250k, $220,000/yr
  const annual = /\$\s*(\d+(?:,\d{3})*(?:\.\d+)?\s*[kKmM])\s*(?:(?:-|–|to)\s*\$?\s*(\d+(?:,\d{3})*(?:\.\d+)?\s*[kKmM]?))?(?:\s*(?:\/|\s*per\s*|\s*a\s*)(?:yr|year|annum))?/i.exec(text);
  if (annual) {
    const min = parseNumericToken(annual[1]!);
    const max = annual[2] ? parseNumericToken(annual[2]) : undefined;
    if (min !== undefined && min >= 50_000) {
      return { unit: "year", min, ...(max !== undefined ? { max } : {}) };
    }
  }

  return undefined;
}

/**
 * Extracts flat project budget figures in USD (excluding hourly/monthly/annual rates)
 * so low-budget (< $500) forum posts can be filtered cleanly without dropping $150/hr roles.
 */
export function extractFlatBudgetsUsd(text: string): number[] {
  const withoutRates = text.replace(
    /\$\s*\d+(?:,\d{3})*(?:\.\d+)?\s*[kKmM]?(?:\s*(?:-|–|to)\s*\$?\s*\d+(?:,\d{3})*(?:\.\d+)?\s*[kKmM]?)?\s*(?:\/|\s*per\s*|\s*an?\s*)(?:hr|hour|mo|month|yr|year|week|wk|day)\b/gi,
    " ",
  );
  const amounts: number[] = [];
  for (const m of withoutRates.matchAll(/\$\s*(\d+(?:,\d{3})*(?:\.\d+)?\s*[kKmM]?)\b/g)) {
    const n = parseNumericToken(m[1]!);
    if (n !== undefined) amounts.push(n);
  }
  return amounts;
}

function inferRemote(text: string): boolean | undefined {
  if (/\b(?:no remote|onsite only|on-site only|in[- ]office only|must be local|local only)\b/i.test(text)) {
    return false;
  }
  if (/\b(?:remote|distributed|anywhere|work from home|wfh|telework|async)\b/i.test(text)) {
    return true;
  }
  return undefined;
}

function inferEmploymentType(text: string): Gig["employmentType"] {
  if (/\bfractional\b/i.test(text)) return "fractional";
  if (/\b(?:contract|freelance|rfp|consultant|consulting|project[- ]based|retainer|sow|sources sought|solicitation)\b/i.test(text)) {
    return "contract";
  }
  if (/\b(?:full[- ]?time|w-?2|salaried)\b/i.test(text)) return "full-time";
  return "contract";
}

function extractUrls(text: string): string[] {
  const urls: string[] = [];
  for (const m of text.matchAll(/https?:\/\/[^\s<>"'()[\]]+/gi)) {
    const cleaned = m[0].replace(/[.,;:!?]+$/, "");
    const parsed = URL.parse(cleaned);
    if (parsed && (parsed.protocol === "https:" || parsed.protocol === "http:") && !parsed.username && !parsed.password) {
      if (!urls.includes(parsed.href)) urls.push(parsed.href);
    }
  }
  return urls;
}

function extractEmail(text: string): string | undefined {
  const m = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/.exec(text);
  return m?.[0];
}

export function parseProcurementDate(raw: string | null | undefined): string | undefined {
  if (!raw) return undefined;
  const cleaned = raw
    .replace(/\b(?:CDT|CST|EDT|EST|PDT|PST|MDT|MST|CT|ET|PT)\b/gi, "")
    .replace(/\bat\b/gi, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return undefined;

  // ISO-like YYYY-MM-DD
  const iso = /\b(\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2})?(?:Z|[+-]\d{2}:?\d{2})?)?)\b/.exec(cleaned);
  if (iso) {
    const d = new Date(iso[1]!.includes("T") ? iso[1]! : `${iso[1]!}T23:59:59Z`);
    if (!Number.isNaN(d.getTime())) return d.toISOString();
  }

  // US numeric MM/DD/YYYY or MM-DD-YYYY
  const us = /\b(\d{1,2})[/-](\d{1,2})[/-](\d{2,4})\b/.exec(cleaned);
  if (us) {
    const month = Number(us[1]);
    const day = Number(us[2]);
    let year = Number(us[3]);
    if (year < 100) year += 2000;
    if (month >= 1 && month <= 12 && day >= 1 && day <= 31) {
      const d = new Date(Date.UTC(year, month - 1, day, 23, 59, 59));
      if (!Number.isNaN(d.getTime())) return d.toISOString();
    }
  }

  // Named month: e.g. "January 15, 2027" or "Jan 15 2027"
  const named = /\b(?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\s+\d{1,2},?\s+\d{4}\b/i.exec(cleaned);
  if (named) {
    const d = new Date(`${named[0]} UTC`);
    if (!Number.isNaN(d.getTime())) return d.toISOString();
  }

  const fallback = new Date(cleaned);
  if (!Number.isNaN(fallback.getTime())) return fallback.toISOString();
  return undefined;
}

async function fetchText(sourceId: string, url: string, headers: Record<string, string> = {}): Promise<string> {
  let res: Response;
  try {
    res = await fetch(url, {
      headers: { "user-agent": USER_AGENT, ...headers },
      redirect: "follow",
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
  } catch (err) {
    throw new Error(`${sourceId}: request failed for ${url}: ${(err as Error).message}`);
  }
  if (!res.ok) {
    throw new Error(`${sourceId}: ${url} returned HTTP ${res.status}`);
  }
  return res.text();
}

// ---------------------------------------------------------------------------
// 1. hn-builders (Hacker News Algolia Search API)

const hnHitSchema = z.object({
  objectID: z.union([z.string(), z.number()]),
  title: z.string().nullish(),
  story_title: z.string().nullish(),
  comment_text: z.string().nullish(),
  story_text: z.string().nullish(),
  url: z.string().nullish(),
  story_url: z.string().nullish(),
  author: z.string().nullish(),
  created_at: z.string().nullish(),
  created_at_i: z.number().nullish(),
  points: z.number().nullish(),
  _tags: z.array(z.string()).optional(),
}).passthrough();

const HN_SELF_PROMO_PATTERN =
  /\b(?:seeking work|for hire|available for (?:hire|work|contract|consulting)|looking for (?:a )?(?:new role|job|my next role|contract work)|open to work|i am a (?:senior|freelance|full[- ]?stack) (?:developer|engineer) looking)\b/i;

const HN_BUYER_INTENT_PATTERN =
  /\b(?:seeking freelancer|we(?:'re| are) hiring|hiring\b|looking for (?:a |an )?(?:fractional )?(?:cto|architect|developer|engineer|contractor|consultant|freelancer|builder|technical co-?founder)|need help building|rfp\b|request for proposal|budget\b|contract(?:or)? needed|ai automation|build(?:ing)? an? (?:mvp|platform|agent|system))\b/i;

const HN_HIRING_THREAD_PATTERN = /who is hiring|freelancer\?\s*seeking freelancer/i;

export function parseHnAlgoliaResponse(body: string): Gig[] {
  const parsed = z.object({ hits: z.array(z.unknown()).max(1000) }).parse(JSON.parse(body));
  const gigs: Gig[] = [];
  const seen = new Set<string>();

  for (const entry of parsed.hits) {
    const res = hnHitSchema.safeParse(entry);
    if (!res.success) continue;
    const hit = res.data;
    const objectID = String(hit.objectID).trim();
    if (!objectID || seen.has(objectID)) continue;

    const storyTitle = (hit.story_title ?? hit.title ?? "").trim();
    const rawBody = htmlToPlainText(hit.comment_text ?? hit.story_text ?? "");
    const combined = `${storyTitle}\n${rawBody}`.trim();
    if (!combined) continue;

    // Exclude job-seeker self-promotion ("SEEKING WORK", "FOR HIRE", etc.)
    const explicitlySeekingFreelancer = /\bseeking freelancer\b/i.test(rawBody);
    if (HN_SELF_PROMO_PATTERN.test(combined) && !explicitlySeekingFreelancer) {
      continue;
    }

    const inHiringThread = HN_HIRING_THREAD_PATTERN.test(storyTitle) && Boolean(hit.comment_text);
    const hasBuyerIntent = explicitlySeekingFreelancer || HN_BUYER_INTENT_PATTERN.test(combined) || inHiringThread;
    if (!hasBuyerIntent) continue;

    // Extract title & company from pipe-delimited HN format if present
    const firstLine = (rawBody.split(/\n|(?<=\.)\s+/)[0] ?? storyTitle).trim();
    let company: string | undefined;
    let title: string;
    const pipes = firstLine.split("|").map((p) => p.trim()).filter(Boolean);
    if (pipes.length >= 2 && pipes[0]!.length <= 60) {
      company = pipes[0]!.replace(/^SEEKING FREELANCER\s*[-:]?\s*/i, "").trim() || undefined;
      title = pipes.slice(0, 3).join(" | ").slice(0, 140);
    } else if (hit.title?.trim()) {
      title = hit.title.trim().slice(0, 140);
      company = hit.author ? `HN: ${hit.author}` : undefined;
    } else {
      title = (firstLine || storyTitle || `HN Builder Request #${objectID}`).slice(0, 140);
      company = hit.author ? `HN: ${hit.author}` : undefined;
    }

    const extractedUrls = extractUrls(rawBody).filter((u) => !u.includes("news.ycombinator.com"));
    const applyUrl = hit.url && !hit.url.includes("news.ycombinator.com") ? hit.url : extractedUrls[0];
    const contactEmail = extractEmail(rawBody);
    const postedAt = hit.created_at
      ? parseProcurementDate(hit.created_at) ?? new Date(hit.created_at).toISOString()
      : hit.created_at_i
        ? new Date(hit.created_at_i * 1000).toISOString()
        : undefined;

    const gig: Gig = {
      sourceId: "hn-builders",
      externalId: `hn-${objectID}`,
      title,
      ...(company ? { company } : {}),
      url: `https://news.ycombinator.com/item?id=${encodeURIComponent(objectID)}`,
      ...(applyUrl ? { applyUrl } : {}),
      ...(inferRemote(combined) !== undefined ? { remote: inferRemote(combined) } : {}),
      ...(extractRateFromText(combined) ? { rate: extractRateFromText(combined) } : {}),
      employmentType: inferEmploymentType(combined),
      ...(postedAt ? { postedAt } : {}),
      description: rawBody || storyTitle,
      raw: {
        board: "hn-builders",
        objectID,
        author: hit.author ?? null,
        storyTitle: storyTitle || null,
        contactEmail: contactEmail ?? null,
        extractedUrls,
        points: hit.points ?? null,
      },
    };
    seen.add(objectID);
    gigs.push(gig);
  }

  return gigs;
}

export const hnBuildersSource: Source = {
  id: "hn-builders",
  label: "Hacker News Builders & RFPs",
  auth: "none",
  applicationFormat: "proposal",
  incremental: true,
  async fetch(cfg: SourceConfig): Promise<Gig[]> {
    const rawQueries = cfg.settings?.queries;
    const queries = Array.isArray(rawQueries) && rawQueries.every((q) => typeof q === "string" && q.trim())
      ? rawQueries
      : [...DEFAULT_HN_QUERIES];
    const lookbackDays = typeof cfg.settings?.lookbackDays === "number" && cfg.settings.lookbackDays > 0
      ? Math.min(cfg.settings.lookbackDays, 180)
      : 30;
    const hitsPerPage = typeof cfg.settings?.hitsPerPage === "number" && cfg.settings.hitsPerPage > 0
      ? Math.min(Math.floor(cfg.settings.hitsPerPage), 100)
      : 50;
    const sinceEpoch = Math.floor((Date.now() - lookbackDays * 86_400_000) / 1000);

    const byId = new Map<string, Gig>();
    for (const query of queries) {
      const url = new URL("https://hn.algolia.com/api/v1/search_by_date");
      url.searchParams.set("query", query);
      url.searchParams.set("hitsPerPage", String(hitsPerPage));
      url.searchParams.set("numericFilters", `created_at_i>${sinceEpoch}`);
      const body = await fetchText("hn-builders", url.href, { accept: "application/json" });
      for (const gig of parseHnAlgoliaResponse(body)) {
        if (!byId.has(gig.externalId)) byId.set(gig.externalId, gig);
      }
    }
    return [...byId.values()];
  },
};

// ---------------------------------------------------------------------------
// 2. reddit-forhire (Reddit Public JSON Endpoints)

const redditPostSchema = z.object({
  id: z.string().min(1),
  title: z.string().min(1),
  selftext: z.string().nullish(),
  author: z.string().nullish(),
  permalink: z.string().min(1),
  url: z.string().nullish(),
  subreddit: z.string().nullish(),
  link_flair_text: z.string().nullish(),
  created_utc: z.number().nullish(),
  score: z.number().nullish(),
  num_comments: z.number().nullish(),
}).passthrough();

const REDDIT_SELF_PROMO_PATTERN =
  /^\s*\[?\s*for\s+hire\s*\]?|\[\s*for\s+hire\s*\]|\[\s*offer\s*\]|\b(?:hire me|i am available for (?:hire|work)|offering my services|seeking work)\b/i;

const REDDIT_BUYER_INTENT_PATTERN =
  /\[\s*hiring\s*\]|\b(?:hiring\b|looking for (?:a |an )?(?:fractional )?(?:cto|technical co-?founder|developer|architect|engineer|contractor|consultant|freelancer|ai engineer)|need help building|seeking (?:a |an )?(?:developer|architect|cto|engineer|contractor)|rfp\b|request for proposal|need a dev\b|paid project|want to hire)\b/i;

export function parseRedditListing(
  body: string,
  subreddit: string,
  opts: { minBudgetUsd?: number } = {},
): Gig[] {
  const minBudgetUsd = opts.minBudgetUsd ?? 500;
  const parsed = z
    .object({
      data: z.object({
        children: z.array(z.object({ data: z.unknown() }).passthrough()).max(500),
      }),
    })
    .parse(JSON.parse(body));

  const gigs: Gig[] = [];
  for (const child of parsed.data.children) {
    const res = redditPostSchema.safeParse(child.data);
    if (!res.success) continue;
    const post = res.data;
    const title = post.title.trim();
    const selftext = (post.selftext ?? "").trim();
    const flair = (post.link_flair_text ?? "").trim();
    const combined = `${title}\n${selftext}`;

    // Reject [For Hire] self-promotion
    if (REDDIT_SELF_PROMO_PATTERN.test(title) || /^for\s*hire$/i.test(flair)) {
      continue;
    }

    // Require buyer / hiring / build-request intent
    const flairIsHiring = /\bhiring\b/i.test(flair);
    if (!flairIsHiring && !REDDIT_BUYER_INTENT_PATTERN.test(combined)) {
      continue;
    }

    // Reject obvious low-budget flat project posts (< minBudgetUsd) while preserving hourly rates
    const rate = extractRateFromText(combined);
    const flatBudgets = extractFlatBudgetsUsd(combined);
    if (!rate && flatBudgets.length > 0 && Math.max(...flatBudgets) < minBudgetUsd) {
      continue;
    }

    const sub = post.subreddit?.trim() || subreddit;
    const permalink = post.permalink.startsWith("http")
      ? post.permalink
      : `https://www.reddit.com${post.permalink.startsWith("/") ? post.permalink : `/${post.permalink}`}`;
    const postedAt = post.created_utc && Number.isFinite(post.created_utc)
      ? new Date(post.created_utc * 1000).toISOString()
      : undefined;
    const extractedUrls = extractUrls(selftext).filter((u) => !u.includes("reddit.com"));
    const remote = inferRemote(combined) ?? true;

    gigs.push({
      sourceId: "reddit-forhire",
      externalId: `reddit-${post.id}`,
      title: title.slice(0, 200),
      company: post.author ? `r/${sub} (u/${post.author})` : `r/${sub}`,
      url: permalink,
      ...(extractedUrls[0] ? { applyUrl: extractedUrls[0] } : {}),
      remote,
      ...(rate ? { rate } : {}),
      employmentType: inferEmploymentType(combined),
      ...(postedAt ? { postedAt } : {}),
      description: selftext || title,
      raw: {
        board: "reddit-forhire",
        subreddit: sub,
        postId: post.id,
        author: post.author ?? null,
        flair: flair || null,
        score: post.score ?? null,
        numComments: post.num_comments ?? null,
        flatBudgetsUsd: flatBudgets,
      },
    });
  }

  return gigs;
}

export const redditForHireSource: Source = {
  id: "reddit-forhire",
  label: "Reddit ForHire & Startup Build Requests",
  auth: "none",
  applicationFormat: "proposal",
  incremental: true,
  async fetch(cfg: SourceConfig): Promise<Gig[]> {
    const rawSubs = cfg.settings?.subreddits;
    const subreddits = Array.isArray(rawSubs) && rawSubs.every((s) => typeof s === "string" && s.trim())
      ? rawSubs.map((s) => s.replace(/^r\//i, "").trim())
      : [...DEFAULT_REDDIT_SUBREDDITS];
    const limit = typeof cfg.settings?.limit === "number" && cfg.settings.limit > 0
      ? Math.min(Math.floor(cfg.settings.limit), 100)
      : 25;
    const minBudgetUsd = typeof cfg.settings?.minBudgetUsd === "number" && cfg.settings.minBudgetUsd >= 0
      ? cfg.settings.minBudgetUsd
      : 500;

    const byId = new Map<string, Gig>();
    for (const sub of subreddits) {
      const url = `https://www.reddit.com/r/${encodeURIComponent(sub)}/new.json?limit=${limit}`;
      const body = await fetchText("reddit-forhire", url, { accept: "application/json" });
      for (const gig of parseRedditListing(body, sub, { minBudgetUsd })) {
        if (!byId.has(gig.externalId)) byId.set(gig.externalId, gig);
      }
    }
    return [...byId.values()];
  },
};

// ---------------------------------------------------------------------------
// 3. sam-gov-rfps (SAM.gov Public Opportunities API)

const samOpportunitySchema = z.object({
  noticeId: z.string().min(1),
  title: z.string().min(1),
  solicitationNumber: z.string().nullish(),
  fullParentPathName: z.string().nullish(),
  department: z.string().nullish(),
  subTier: z.string().nullish(),
  office: z.string().nullish(),
  postedDate: z.string().nullish(),
  type: z.string().nullish(),
  baseType: z.string().nullish(),
  typeOfSetAsideDescription: z.string().nullish(),
  typeOfSetAside: z.string().nullish(),
  responseDeadLine: z.string().nullish(),
  naicsCode: z.string().nullish(),
  active: z.string().nullish(),
  uiLink: z.string().nullish(),
  description: z.string().nullish(),
  placeOfPerformance: z.unknown().optional(),
  pointOfContact: z.unknown().optional(),
}).passthrough();

function formatSamDate(date: Date): string {
  const mm = String(date.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(date.getUTCDate()).padStart(2, "0");
  const yyyy = date.getUTCFullYear();
  return `${mm}/${dd}/${yyyy}`;
}

export function parseSamGovResponse(body: string): Gig[] {
  const parsed = z
    .object({
      opportunitiesData: z.array(z.unknown()).max(1000).default([]),
    })
    .parse(JSON.parse(body));

  const gigs: Gig[] = [];
  for (const entry of parsed.opportunitiesData) {
    const res = samOpportunitySchema.safeParse(entry);
    if (!res.success) continue;
    const opp = res.data;
    if (opp.active && opp.active.toLowerCase() === "no") continue;

    const agency =
      opp.fullParentPathName?.trim() ||
      [opp.department, opp.subTier, opp.office].filter(Boolean).join(" / ").trim() ||
      "U.S. Federal Agency";

    const url = opp.uiLink?.trim() || `https://sam.gov/opp/${encodeURIComponent(opp.noticeId)}/view`;
    const postedAt = parseProcurementDate(opp.postedDate);
    const closesAt = parseProcurementDate(opp.responseDeadLine);

    const descParts = [
      opp.type ? `Notice Type: ${opp.type}` : "",
      opp.solicitationNumber ? `Solicitation #: ${opp.solicitationNumber}` : "",
      opp.naicsCode ? `NAICS: ${opp.naicsCode}` : "",
      opp.typeOfSetAsideDescription
        ? `Set-Aside: ${opp.typeOfSetAsideDescription}`
        : opp.typeOfSetAside
          ? `Set-Aside: ${opp.typeOfSetAside}`
          : "",
      opp.description && !opp.description.startsWith("https://api.sam.gov/")
        ? htmlToPlainText(opp.description)
        : "",
    ].filter(Boolean);

    const description = descParts.join(" | ");
    const remote = inferRemote(`${opp.title} ${description}`);

    gigs.push({
      sourceId: "sam-gov-rfps",
      externalId: `sam-${opp.noticeId}`,
      title: opp.title.trim(),
      company: agency,
      url,
      ...(remote !== undefined ? { remote } : {}),
      employmentType: "contract",
      ...(postedAt ? { postedAt } : {}),
      ...(closesAt ? { closesAt } : {}),
      description,
      raw: {
        board: "sam-gov-rfps",
        noticeId: opp.noticeId,
        solicitationNumber: opp.solicitationNumber ?? null,
        type: opp.type ?? opp.baseType ?? null,
        naicsCode: opp.naicsCode ?? null,
        setAsideCode: opp.typeOfSetAside ?? null,
        setAsideDescription: opp.typeOfSetAsideDescription ?? null,
        pointOfContact: opp.pointOfContact ?? null,
        setupHint: SAM_GOV_SETUP_HINT,
      },
    });
  }

  return gigs;
}

export const samGovRfpsSource: Source = {
  id: "sam-gov-rfps",
  label: "SAM.gov Federal RFPs & Sources Sought",
  auth: "api-key",
  applicationFormat: "proposal",
  incremental: true,
  async fetch(cfg: SourceConfig): Promise<Gig[]> {
    const apiKey = (
      (typeof cfg.settings?.apiKey === "string" ? cfg.settings.apiKey.trim() : "") ||
      (process.env.SAM_GOV_API_KEY?.trim() ?? "")
    );
    if (!apiKey) {
      // Clean non-crashing empty result with clear setup hint when API key is unset.
      console.warn(`[sam-gov-rfps] ${SAM_GOV_SETUP_HINT}`);
      return [];
    }

    const rawNaics = cfg.settings?.naicsCodes;
    const naicsCodes = Array.isArray(rawNaics) && rawNaics.every((n) => typeof n === "string" && n.trim())
      ? rawNaics
      : [...DEFAULT_SAM_NAICS_CODES];
    const rawTypes = cfg.settings?.noticeTypes;
    const noticeTypes = Array.isArray(rawTypes) && rawTypes.every((t) => typeof t === "string" && t.trim())
      ? rawTypes
      : ["r", "k", "o"];
    const lookbackDays = typeof cfg.settings?.lookbackDays === "number" && cfg.settings.lookbackDays > 0
      ? Math.min(cfg.settings.lookbackDays, 180)
      : 30;
    const limit = typeof cfg.settings?.limit === "number" && cfg.settings.limit > 0
      ? Math.min(Math.floor(cfg.settings.limit), 100)
      : 50;
    const setAside = typeof cfg.settings?.setAside === "string" && cfg.settings.setAside.trim()
      ? cfg.settings.setAside.trim()
      : undefined;

    const now = new Date();
    const from = new Date(now.getTime() - lookbackDays * 86_400_000);
    const byId = new Map<string, Gig>();

    for (const naics of naicsCodes) {
      const url = new URL("https://api.sam.gov/opportunities/v2/search");
      url.searchParams.set("api_key", apiKey);
      url.searchParams.set("postedFrom", formatSamDate(from));
      url.searchParams.set("postedTo", formatSamDate(now));
      url.searchParams.set("ncode", naics);
      url.searchParams.set("ptype", noticeTypes.join(","));
      url.searchParams.set("limit", String(limit));
      if (setAside) url.searchParams.set("typeOfSetAside", setAside);

      const body = await fetchText("sam-gov-rfps", url.href, { accept: "application/json" });
      for (const gig of parseSamGovResponse(body)) {
        if (!byId.has(gig.externalId)) byId.set(gig.externalId, gig);
      }
    }

    return [...byId.values()];
  },
};

// ---------------------------------------------------------------------------
// 4. state-rfp-boards (Extensible RSS / HTML Procurement Portal Parser)

function stableId(feedId: string, solicitationNumber: string | undefined, url: string, title: string): string {
  if (solicitationNumber) {
    const slug = solicitationNumber.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
    if (slug) return `${feedId}-${slug}`;
  }
  const digest = createHash("sha256").update(`${feedId}:${url}:${title}`).digest("hex").slice(0, 12);
  return `${feedId}-${digest}`;
}

function resolveUrlSafe(href: string | null | undefined, baseUrl: string): string | undefined {
  if (!href) return undefined;
  const trimmed = href.trim();
  if (!trimmed || trimmed.startsWith("#") || trimmed.toLowerCase().startsWith("javascript:")) return undefined;
  const parsed = URL.parse(trimmed, baseUrl);
  if (!parsed || (parsed.protocol !== "https:" && parsed.protocol !== "http:") || parsed.username || parsed.password) {
    return undefined;
  }
  return parsed.href;
}

function extractSolicitationNumber(text: string): string | undefined {
  const m = /\b(?:RFP|RFQ|IFB|ITB|RFI|BID|SOL)[-#\s]*([A-Z0-9]{2,}(?:[-/][A-Z0-9]+)*)\b/i.exec(text);
  return m ? m[0].replace(/\s+/g, " ").trim() : undefined;
}

function extractDueDateFromText(text: string): string | undefined {
  const labeled = /(?:due(?:\s+date)?|closing(?:\s+date)?|closes|deadline|bids?\s+due|proposals?\s+due)\s*[:\-]?\s*([A-Za-z0-9,/: -]{6,36})/i.exec(text);
  if (labeled) {
    const parsed = parseProcurementDate(labeled[1]);
    if (parsed) return parsed;
  }
  return undefined;
}

function matchesKeywords(text: string, keywords?: readonly string[]): boolean {
  if (!keywords || keywords.length === 0) return true;
  const lower = text.toLowerCase();
  return keywords.some((kw) => lower.includes(kw.toLowerCase()));
}

export function parseStateRfpRss(
  body: string,
  feed: StateRfpFeedSpec,
  opts: { keywords?: readonly string[] } = {},
): Gig[] {
  const gigs: Gig[] = [];
  const itemMatches = [...body.matchAll(/<(?:item|entry)[\s>]([\s\S]*?)<\/(?:item|entry)>/gi)];
  for (const [, block] of itemMatches) {
    const tag = (name: string): string | undefined => {
      const m = new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${name}>`, "i").exec(block!);
      return m ? decodeXml(m[1]!.trim()) : undefined;
    };
    const atomLink = /<link[^>]+href=["']([^"']+)["']/i.exec(block!)?.[1];
    const title = htmlToPlainText(tag("title") ?? "");
    const url = resolveUrlSafe(tag("link") ?? atomLink ?? tag("guid"), feed.url);
    if (!title || !url) continue;

    const rawDesc = htmlToPlainText(tag("description") ?? tag("summary") ?? tag("content") ?? "");
    const combined = `${title} ${rawDesc}`;
    if (!matchesKeywords(combined, opts.keywords)) continue;

    const postedAt = parseProcurementDate(tag("pubDate") ?? tag("published") ?? tag("updated"));
    const closesAt =
      parseProcurementDate(tag("dueDate") ?? tag("closingDate") ?? tag("closesAt") ?? tag("deadline")) ??
      extractDueDateFromText(combined);
    const solicitationNumber = tag("solicitationNumber") ?? extractSolicitationNumber(combined);
    const agency = tag("agency") ?? tag("department") ?? feed.agency;

    gigs.push({
      sourceId: "state-rfp-boards",
      externalId: stableId(feed.id, solicitationNumber, url, title),
      title,
      company: agency,
      url,
      employmentType: "contract",
      ...(postedAt ? { postedAt } : {}),
      ...(closesAt ? { closesAt } : {}),
      description: [solicitationNumber ? `Solicitation: ${solicitationNumber}` : "", rawDesc].filter(Boolean).join(" | ") || title,
      raw: {
        board: "state-rfp-boards",
        feedId: feed.id,
        agency,
        solicitationNumber: solicitationNumber ?? null,
        format: "rss",
      },
    });
  }
  return gigs;
}

export function parseStateRfpHtml(
  body: string,
  feed: StateRfpFeedSpec,
  opts: { keywords?: readonly string[] } = {},
): Gig[] {
  const { document } = parseHTML(body);
  const gigs: Gig[] = [];
  const seen = new Set<string>();

  // 1) Structured procurement tables (e.g., Nebraska DAS State Purchasing Bureau, Omaha Bids)
  for (const table of document.querySelectorAll("table")) {
    const headerCells = [...table.querySelectorAll("thead th, tr:first-child th")].map((th) =>
      (th.textContent ?? "").replace(/\s+/g, " ").trim().toLowerCase(),
    );
    const colIdx = {
      solicitation: headerCells.findIndex((h) => /rfp|bid|solicitation|number|#|id/.test(h)),
      title: headerCells.findIndex((h) => /title|description|project|name|opportunity|commodity/.test(h)),
      agency: headerCells.findIndex((h) => /agency|department|division|buyer|entity/.test(h)),
      posted: headerCells.findIndex((h) => /open|post|issue|publish|release/.test(h)),
      closes: headerCells.findIndex((h) => /due|close|closing|deadline|opening date|end/.test(h)),
    };

    for (const row of table.querySelectorAll("tr")) {
      const cells = [...row.querySelectorAll("td")];
      if (cells.length === 0) continue;
      const linkEl = row.querySelector("a[href]");
      const url = resolveUrlSafe(linkEl?.getAttribute("href"), feed.url);
      if (!url) continue;

      const cellTexts = cells.map((td) => (td.textContent ?? "").replace(/\s+/g, " ").trim());
      const rowText = cellTexts.join(" | ");

      const solicitationNumber =
        (colIdx.solicitation >= 0 ? cellTexts[colIdx.solicitation] : undefined) ||
        extractSolicitationNumber(rowText);
      const rawTitle =
        (colIdx.title >= 0 && cellTexts[colIdx.title] ? cellTexts[colIdx.title]! : "") ||
        (linkEl?.textContent ?? "").replace(/\s+/g, " ").trim() ||
        cellTexts.find((t) => t.length > 8) ||
        "";
      const title = rawTitle.trim();
      if (!title) continue;

      if (!matchesKeywords(`${title} ${rowText}`, opts.keywords)) continue;

      const agency = (colIdx.agency >= 0 && cellTexts[colIdx.agency] ? cellTexts[colIdx.agency]! : "") || feed.agency;
      const postedAt = colIdx.posted >= 0 ? parseProcurementDate(cellTexts[colIdx.posted]) : undefined;
      let closesAt = colIdx.closes >= 0 ? parseProcurementDate(cellTexts[colIdx.closes]) : undefined;
      if (!closesAt) {
        // Fallback: scan remaining cells from right to left for a date (typically the due date column)
        for (let i = cellTexts.length - 1; i >= 0; i -= 1) {
          if (i === colIdx.posted) continue;
          const d = parseProcurementDate(cellTexts[i]);
          if (d) {
            closesAt = d;
            break;
          }
        }
      }

      const externalId = stableId(feed.id, solicitationNumber || undefined, url, title);
      if (seen.has(externalId)) continue;
      seen.add(externalId);

      gigs.push({
        sourceId: "state-rfp-boards",
        externalId,
        title,
        company: agency,
        url,
        employmentType: "contract",
        ...(postedAt ? { postedAt } : {}),
        ...(closesAt ? { closesAt } : {}),
        description: [
          solicitationNumber ? `Solicitation: ${solicitationNumber}` : "",
          `Agency: ${agency}`,
          closesAt ? `Closes: ${closesAt}` : "",
          rowText,
        ]
          .filter(Boolean)
          .join(" | "),
        raw: {
          board: "state-rfp-boards",
          feedId: feed.id,
          agency,
          solicitationNumber: solicitationNumber ?? null,
          format: "html-table",
        },
      });
    }
  }

  // 2) Fallback: structured cards / list items if no table rows were matched
  if (gigs.length === 0) {
    for (const card of document.querySelectorAll("article, .bid-item, .rfp-item, .opportunity, li")) {
      const linkEl = card.querySelector("a[href]");
      const url = resolveUrlSafe(linkEl?.getAttribute("href"), feed.url);
      if (!url) continue;
      const cardText = (card.textContent ?? "").replace(/\s+/g, " ").trim();
      const title = (linkEl?.textContent ?? "").replace(/\s+/g, " ").trim();
      if (!title || title.length < 4) continue;
      const solicitationNumber = extractSolicitationNumber(cardText);
      const closesAt = extractDueDateFromText(cardText);
      if (!solicitationNumber && !closesAt && !/\b(?:rfp|rfq|bid|solicitation|procurement)\b/i.test(cardText)) {
        continue;
      }
      if (!matchesKeywords(`${title} ${cardText}`, opts.keywords)) continue;

      const externalId = stableId(feed.id, solicitationNumber, url, title);
      if (seen.has(externalId)) continue;
      seen.add(externalId);

      gigs.push({
        sourceId: "state-rfp-boards",
        externalId,
        title,
        company: feed.agency,
        url,
        employmentType: "contract",
        ...(closesAt ? { closesAt } : {}),
        description: cardText,
        raw: {
          board: "state-rfp-boards",
          feedId: feed.id,
          agency: feed.agency,
          solicitationNumber: solicitationNumber ?? null,
          format: "html-card",
        },
      });
    }
  }

  return gigs;
}

export function parseStateRfpFeed(
  body: string,
  feed: StateRfpFeedSpec,
  opts: { keywords?: readonly string[] } = {},
): Gig[] {
  const format = feed.format ?? "auto";
  const looksLikeRss = /<(?:rss|feed)[\s>]/i.test(body) || (/<item[\s>]/i.test(body) && !/<html[\s>]/i.test(body));
  if (format === "rss" || (format === "auto" && looksLikeRss)) {
    return parseStateRfpRss(body, feed, opts);
  }
  return parseStateRfpHtml(body, feed, opts);
}

function feedsFromConfig(cfg: SourceConfig): StateRfpFeedSpec[] {
  const rawFeeds = cfg.settings?.feeds;
  if (Array.isArray(rawFeeds) && rawFeeds.length > 0) {
    const valid: StateRfpFeedSpec[] = [];
    for (const item of rawFeeds) {
      if (!item || typeof item !== "object") continue;
      const r = item as Record<string, unknown>;
      if (typeof r.id === "string" && typeof r.agency === "string" && typeof r.url === "string") {
        const parsed = URL.parse(r.url);
        if (!parsed || (parsed.protocol !== "https:" && parsed.protocol !== "http:")) continue;
        valid.push({
          id: r.id,
          agency: r.agency,
          url: parsed.href,
          format: r.format === "rss" || r.format === "html" || r.format === "auto" ? r.format : "auto",
        });
      }
    }
    if (valid.length > 0) return valid;
  }
  return [...DEFAULT_STATE_RFP_FEEDS];
}

export const stateRfpBoardsSource: Source = {
  id: "state-rfp-boards",
  label: "State & Local RFP Procurement Boards",
  auth: "none",
  applicationFormat: "proposal",
  incremental: true,
  async fetch(cfg: SourceConfig): Promise<Gig[]> {
    const feeds = feedsFromConfig(cfg);
    const rawKeywords = cfg.settings?.keywords;
    const keywords = Array.isArray(rawKeywords) && rawKeywords.every((k) => typeof k === "string" && k.trim())
      ? rawKeywords
      : undefined;

    const byId = new Map<string, Gig>();
    for (const feed of feeds) {
      const accept = feed.format === "rss"
        ? "application/rss+xml, application/xml, text/xml"
        : "text/html, application/xhtml+xml, application/rss+xml, application/xml";
      const body = await fetchText("state-rfp-boards", feed.url, { accept });
      for (const gig of parseStateRfpFeed(body, feed, { keywords })) {
        if (!byId.has(gig.externalId)) byId.set(gig.externalId, gig);
      }
    }
    return [...byId.values()];
  },
};

export const RFP_BOARD_SOURCES: readonly Source[] = [
  hnBuildersSource,
  redditForHireSource,
  samGovRfpsSource,
  stateRfpBoardsSource,
];
