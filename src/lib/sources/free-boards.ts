import { z } from "zod";
import { parseHTML } from "linkedom";
import { atsListingId, jobBoardListing, type FreeBoard } from "../store/listing-identity.js";
import type { Gig, SourceConfig } from "../types.js";
import { platformForUrl } from "../apply/queue.js";
import { ATS_HOSTS, isPaymentPath, jobBoardReader, type JobBoardSpec } from "./job-boards.js";
import { laddersRemote, parseLaddersPay } from "./ladders-parse.js";
import type { Source } from "./source.js";

/**
 * Long-tail and aggregator boards, read on free tiers only (PANT-1965):
 * Remotive, Himalayas and We Work Remotely through their public feeds, and
 * Lensa, Jooble, SimplyHired and Hiring Cafe through the browser extractor
 * on public pages or the owner's signed-in free account.
 *
 * FREE-ONLY RULE. Nothing here subscribes, starts a trial, enters payment
 * details or clicks an upsell ("AI Auto-Apply", "premium matches", résumé
 * rewrites). The sources only GET pages and read them; none of them clicks
 * or fills anything (src/lib/sources/__tests__/free-boards.test.ts checks
 * the source text). A card or page that needs payment to see or apply marks
 * the gig `paywalled` (Gig.paywalled) and the scan moves on; a list page
 * that sends the session to a checkout or pricing route is skipped
 * (job-boards.ts isPaymentPath()). evaluateAutoFire() refuses a paywalled
 * gig unless the employer's own ATS link is known.
 *
 * READ-ONLY. No board-side apply: none of these boards registers a
 * SubmitAdapter, so the adapter channel stops with "no SubmitAdapter
 * registered", and a gig resolves to the employer's ATS (`applyUrl`) where
 * the board shows one. Each board is its own `sources[]` entry, so
 * `enabled: false` turns it off.
 *
 * Every listing is keyed by store/listing-identity.ts jobBoardListing(), and
 * the free boards are JOB_BOARDS, so a repost merges with the same role
 * from any other board (same ATS posting, or same employer and normalised
 * title) and never produces a second application.
 *
 * LIVE CHECK, 2026-12-05: the Remotive and Himalayas JSON feeds and the We
 * Work Remotely RSS feed answered a plain GET; the field names below are
 * the ones they returned. Lensa, Jooble, SimplyHired, Hiring Cafe and the
 * Himalayas web pages answered 403 (bot wall) to a plain GET, so their
 * card markup and page URLs are NOT LIVE-VERIFIED; their fixtures are
 * invented.
 */

/**
 * Text or a link path on a card that gates the listing behind payment. A
 * free account wall ("create an account to apply") is not a paywall: the
 * free tier covers it. An upsell button next to a free listing (We Work
 * Remotely's "AI Auto-Apply") is not one either; it is simply never used.
 */
export const PAYWALL_PATTERN =
  /\b(?:upgrade (?:to|for) (?:premium|pro|plus|apply|see|view|unlock)\b|premium (?:members?|subscribers?|users?) only|(?:subscribe|subscription required) to (?:apply|see|view|unlock)|start (?:your|a) (?:free )?trial to (?:apply|see|view)|unlock (?:this|the|full) (?:job|listing|posting|details)|requires? an? (?:paid|premium) (?:plan|subscription|membership|account)|payment required|paid members only)|\/(?:checkout|pricing|upgrade)(?:[/?#]|\b)/i;

/** Default feed and page reads stay small: a couple of reads a day is plenty (Remotive asks for at most four). */
const FEED_TIMEOUT_MS = 15_000;

const hostIs = (host: string, domain: string) => host === domain || host.endsWith(`.${domain}`);

/** The first employer ATS link in a block of HTML (a feed's description), credential-free. */
export function firstAtsLink(html: string | null | undefined): string | undefined {
  if (!html) return undefined;
  const { document } = parseHTML(`<!doctype html><html><body>${html}</body></html>`);
  for (const link of document.querySelectorAll("a[href]")) {
    const url = URL.parse(link.getAttribute("href") ?? "");
    if (!url || (url.protocol !== "https:" && url.protocol !== "http:") || url.username || url.password) continue;
    if (ATS_HOSTS.some((domain) => hostIs(url.hostname.toLowerCase(), domain))) return url.href;
  }
  return undefined;
}

/** The text of a block of HTML, whitespace collapsed. */
function textOf(html: string | null | undefined): string {
  if (!html) return "";
  const { document } = parseHTML(`<!doctype html><html><body>${html}</body></html>`);
  return (document.body?.textContent ?? "").replace(/\s+/g, " ").trim();
}

function withAts(gig: Gig, atsUrl: string | undefined): Gig {
  if (!atsUrl) return gig;
  gig.applyUrl = atsUrl;
  const ats = atsListingId(atsUrl);
  if (ats) (gig.raw as Record<string, unknown>).atsId = ats;
  return gig;
}

function employmentTypeOf(value: string | null | undefined): Gig["employmentType"] {
  if (!value) return undefined;
  if (/contract|freelance|temporary/i.test(value)) return "contract";
  if (/full[\s_-]?time/i.test(value)) return "full-time";
  return undefined;
}

/**
 * A feed URL from settings, kept to the board's own host and https, so a
 * config typo never sends a request elsewhere. A search query is the
 * owner's own data and lives in their config, never here.
 */
export function feedUrlsFrom(cfg: SourceConfig, domain: string, defaults: readonly string[]): string[] {
  const value = cfg.settings?.feedUrls;
  const list = Array.isArray(value) ? value : typeof value === "string" ? [value] : [];
  const own = list.flatMap((entry) => {
    const url = typeof entry === "string" ? URL.parse(entry) : null;
    if (!url || url.protocol !== "https:" || url.username || url.password || !hostIs(url.hostname.toLowerCase(), domain)) return [];
    return isPaymentPath(url) ? [] : [url.href];
  });
  return own.length > 0 ? own : [...defaults];
}

async function getText(sourceId: string, url: string, accept: string): Promise<string> {
  let res: Response;
  try {
    res = await fetch(url, { headers: { accept }, redirect: "follow", signal: AbortSignal.timeout(FEED_TIMEOUT_MS) });
  } catch (err) {
    throw new Error(`${sourceId}: could not reach ${url}: ${(err as Error).message}`);
  }
  const landed = URL.parse(res.url || url);
  if (landed && isPaymentPath(landed)) throw new Error(`${sourceId}: ${url} sent the request to a payment page; gigradar never pays, so nothing was read`);
  if (res.status === 402) throw new Error(`${sourceId}: ${url} answered 402 Payment Required; gigradar never pays, so nothing was read`);
  if (!res.ok) throw new Error(`${sourceId}: ${url} answered HTTP ${res.status}`);
  return res.text();
}

function feedSource(opts: {
  id: FreeBoard;
  label: string;
  domain: string;
  defaults: readonly string[];
  accept: string;
  parse(body: string): Gig[];
}): Source {
  return {
    id: opts.id,
    label: opts.label,
    auth: "none",
    applicationFormat: "form-fields",
    // A feed lists the newest postings: absence proves nothing.
    incremental: true,
    async fetch(cfg: SourceConfig): Promise<Gig[]> {
      const gigs = new Map<string, Gig>();
      for (const url of feedUrlsFrom(cfg, opts.domain, opts.defaults)) {
        for (const gig of opts.parse(await getText(opts.id, url, opts.accept))) if (!gigs.has(gig.externalId)) gigs.set(gig.externalId, gig);
      }
      return [...gigs.values()];
    },
  };
}

// ---------------------------------------------------------------------------
// Remotive: the public JSON API. Its terms ask that each job links back to
// Remotive and is read no more than about four times a day; `url` is
// Remotive's own listing URL, so the gig links back.

const remotiveJob = z.object({
  id: z.union([z.number(), z.string()]),
  url: z.string().url(),
  title: z.string().min(1).max(500),
  company_name: z.string().max(500).nullish(),
  job_type: z.string().max(100).nullish(),
  publication_date: z.string().max(100).nullish(),
  candidate_required_location: z.string().max(500).nullish(),
  salary: z.string().max(500).nullish(),
  description: z.string().nullish(),
}).passthrough();

export function parseRemotiveFeed(body: string): Gig[] {
  const parsed = z.object({ jobs: z.array(z.unknown()).max(5000) }).parse(JSON.parse(body));
  const gigs: Gig[] = [];
  for (const entry of parsed.jobs) {
    const job = remotiveJob.safeParse(entry);
    if (!job.success) continue;
    const listing = jobBoardListing(job.data.url);
    if (!listing || listing.board !== "remotive") continue;
    const gig: Gig = {
      sourceId: "remotive",
      externalId: listing.id,
      title: job.data.title.trim(),
      url: listing.url,
      remote: true,
      raw: { board: "remotive", jobId: listing.id, location: job.data.candidate_required_location ?? null },
    };
    if (job.data.company_name?.trim()) gig.company = job.data.company_name.trim();
    const rate = parseLaddersPay(job.data.salary);
    if (rate) gig.rate = rate;
    const employmentType = employmentTypeOf(job.data.job_type);
    if (employmentType) gig.employmentType = employmentType;
    const posted = job.data.publication_date ? new Date(`${job.data.publication_date.replace(/Z?$/, "Z")}`) : null;
    if (posted && !Number.isNaN(posted.getTime())) gig.postedAt = posted.toISOString();
    const description = textOf(job.data.description);
    if (description) gig.description = description;
    if (PAYWALL_PATTERN.test(description)) gig.paywalled = true;
    gigs.push(withAts(gig, firstAtsLink(job.data.description)));
  }
  return gigs;
}

export const remotiveSource = feedSource({
  id: "remotive",
  label: "Remotive",
  domain: "remotive.com",
  defaults: ["https://remotive.com/api/remote-jobs?category=software-dev&limit=100"],
  accept: "application/json",
  parse: parseRemotiveFeed,
});

// ---------------------------------------------------------------------------
// Himalayas: the public JSON API. `applicationLink` is Himalayas' own page
// unless the employer's application page is linked directly. Himalayas'
// apply button needs a sign-in and its pages sit behind a verification
// check (PANT-3142), so a listing is never read headless: the gig carries
// the employer's link as `applyUrl` when the feed or the description names
// one, says when it does not, and is marked `visibleBrowserOnly`.

/** The ATSes a Himalayas listing is recognised as applying through (`raw.applyPlatform`). */
export const HIMALAYAS_ATS_PLATFORMS: readonly string[] = ["greenhouse", "lever", "workable", "ashby", "rippling", "breezy", "smartrecruiters"];

/** What a Himalayas gig says when neither the feed nor the description names the employer's application page. */
export const NO_DIRECT_APPLY_LINK = "No direct employer application link found; open the Himalayas listing in a visible browser to find it.";

/** An http(s), credential-free link off Himalayas' own host: the employer's application page. */
function employerLink(value: string | null | undefined): string | undefined {
  const url = value ? URL.parse(value.trim()) : null;
  if (!url || (url.protocol !== "https:" && url.protocol !== "http:") || url.username || url.password) return undefined;
  return hostIs(url.hostname.toLowerCase(), "himalayas.app") ? undefined : url.href;
}

const himalayasJob = z.object({
  title: z.string().min(1).max(500),
  companyName: z.string().max(500).nullish(),
  employmentType: z.string().max(100).nullish(),
  minSalary: z.union([z.number(), z.string()]).nullish(),
  maxSalary: z.union([z.number(), z.string()]).nullish(),
  salaryPeriod: z.string().max(50).nullish(),
  currency: z.string().max(10).nullish(),
  description: z.string().nullish(),
  pubDate: z.union([z.number(), z.string()]).nullish(),
  expiryDate: z.union([z.number(), z.string()]).nullish(),
  applicationLink: z.string().max(2000).nullish(),
  guid: z.string().max(2000),
}).passthrough();

function epochIso(value: number | string | null | undefined): string | undefined {
  const n = typeof value === "string" ? Number(value) : value;
  if (n == null || !Number.isFinite(n) || n <= 0) return undefined;
  return new Date(n * 1000).toISOString();
}

function himalayasRate(job: z.infer<typeof himalayasJob>): Gig["rate"] {
  if (job.currency && job.currency.toUpperCase() !== "USD") return undefined;
  const num = (v: number | string | null | undefined) => {
    const n = typeof v === "string" ? Number(v) : v;
    return n != null && Number.isFinite(n) && n > 0 ? n : undefined;
  };
  const min = num(job.minSalary);
  const max = num(job.maxSalary);
  if (min === undefined && max === undefined) return undefined;
  const period = (job.salaryPeriod ?? "annual").toLowerCase();
  const unit = /hour/.test(period) ? "hour" : /month/.test(period) ? "month" : /ann|year/.test(period) ? "year" : undefined;
  if (!unit) return undefined;
  return { unit, ...(min !== undefined && { min }), ...(max !== undefined && { max }) };
}

export function parseHimalayasFeed(body: string): Gig[] {
  const parsed = z.object({ jobs: z.array(z.unknown()).max(5000) }).parse(JSON.parse(body));
  const gigs: Gig[] = [];
  for (const entry of parsed.jobs) {
    const job = himalayasJob.safeParse(entry);
    if (!job.success) continue;
    const listing = jobBoardListing(job.data.guid);
    if (!listing || listing.board !== "himalayas") continue;
    const gig: Gig = {
      sourceId: "himalayas",
      externalId: listing.id,
      title: job.data.title.trim(),
      url: listing.url,
      remote: true,
      raw: { board: "himalayas", jobId: listing.id },
    };
    if (job.data.companyName?.trim()) gig.company = job.data.companyName.trim();
    const rate = himalayasRate(job.data);
    if (rate) gig.rate = rate;
    const employmentType = employmentTypeOf(job.data.employmentType);
    if (employmentType) gig.employmentType = employmentType;
    const postedAt = epochIso(job.data.pubDate);
    if (postedAt) gig.postedAt = postedAt;
    const closesAt = epochIso(job.data.expiryDate);
    if (closesAt) gig.closesAt = closesAt;
    const description = textOf(job.data.description);
    if (description) gig.description = description;
    if (PAYWALL_PATTERN.test(description)) gig.paywalled = true;
    gig.visibleBrowserOnly = true;
    const applyUrl = employerLink(job.data.applicationLink) ?? firstAtsLink(job.data.description);
    const raw = gig.raw as Record<string, unknown>;
    if (applyUrl) {
      const platform = platformForUrl(applyUrl);
      if (HIMALAYAS_ATS_PLATFORMS.includes(platform)) raw.applyPlatform = platform;
    } else {
      raw.applyLink = NO_DIRECT_APPLY_LINK;
    }
    gigs.push(withAts(gig, applyUrl));
  }
  return gigs;
}

export const himalayasSource = feedSource({
  id: "himalayas",
  label: "Himalayas",
  domain: "himalayas.app",
  defaults: ["https://himalayas.app/jobs/api?limit=100"],
  accept: "application/json",
  parse: parseHimalayasFeed,
});

// ---------------------------------------------------------------------------
// We Work Remotely: the public RSS feed. An item's title is
// "<Company>: <Role>"; its description is entity-encoded HTML.

function decodeXml(value: string): string {
  return value
    .replace(/^<!\[CDATA\[([\s\S]*)\]\]>$/, "$1")
    .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, d: string) => String.fromCodePoint(Number(d)))
    .replace(/&#x([0-9a-f]+);/gi, (_, h: string) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&amp;/g, "&");
}

export function parseWeWorkRemotelyFeed(body: string): Gig[] {
  if (!/<rss[\s>]/i.test(body)) throw new Error("weworkremotely: the feed is not RSS; the feed this adapter expects may have changed");
  const gigs: Gig[] = [];
  for (const [, item] of body.matchAll(/<item>([\s\S]*?)<\/item>/g)) {
    const field = (name: string) => {
      const m = new RegExp(`<${name}>([\\s\\S]*?)</${name}>`).exec(item!);
      return m ? decodeXml(m[1]!.trim()) : undefined;
    };
    const link = field("guid") ?? field("link");
    const listing = link ? jobBoardListing(link) : undefined;
    if (!listing || listing.board !== "weworkremotely") continue;
    const heading = (field("title") ?? "").trim();
    const split = heading.indexOf(": ");
    const company = split > 0 ? heading.slice(0, split).trim() : undefined;
    const title = (split > 0 ? heading.slice(split + 2) : heading).trim();
    if (!title) continue;
    const gig: Gig = {
      sourceId: "weworkremotely",
      externalId: listing.id,
      title,
      url: listing.url,
      remote: true,
      raw: { board: "weworkremotely", jobId: listing.id, region: field("region") ?? null },
    };
    if (company) gig.company = company;
    const employmentType = employmentTypeOf(field("type"));
    if (employmentType) gig.employmentType = employmentType;
    const posted = field("pubDate");
    const postedAt = posted ? new Date(posted) : null;
    if (postedAt && !Number.isNaN(postedAt.getTime())) gig.postedAt = postedAt.toISOString();
    const expires = field("expires_at");
    const closesAt = expires ? new Date(expires) : null;
    if (closesAt && !Number.isNaN(closesAt.getTime())) gig.closesAt = closesAt.toISOString();
    const html = field("description");
    const description = textOf(html);
    if (description) gig.description = description;
    const rate = parseLaddersPay(description.match(/\$\s?\d[\d,.]*\s?[kK]?(?:\s*(?:-|–|to)\s*\$\s?\d[\d,.]*\s?[kK]?)?(?:\s*(?:\/|per|an?)\s*(?:hr|hour|yr|year|month))?/)?.[0]);
    if (rate) gig.rate = rate;
    if (PAYWALL_PATTERN.test(description)) gig.paywalled = true;
    gigs.push(withAts(gig, firstAtsLink(html)));
  }
  return gigs;
}

export const weWorkRemotelySource = feedSource({
  id: "weworkremotely",
  label: "We Work Remotely",
  domain: "weworkremotely.com",
  defaults: ["https://weworkremotely.com/categories/remote-programming-jobs.rss"],
  accept: "application/rss+xml, application/xml, text/xml",
  parse: parseWeWorkRemotelyFeed,
});

// ---------------------------------------------------------------------------
// Browser-read boards. Every URL and pattern below is NOT LIVE-VERIFIED.

const NO_ONE_CLICK = /(?!)/;

export const LENSA_SPEC: JobBoardSpec = {
  sourceId: "lensa",
  board: "lensa",
  label: "Lensa",
  base: "https://lensa.com",
  domain: "lensa.com",
  jobPattern: /^\/(?:job-v\d+(?:\/[^/?]+)*|job)\/([A-Za-z0-9_-]{10,})\/?(?:\?|$)/,
  oneClick: NO_ONE_CLICK,
  paywall: PAYWALL_PATTERN,
  pageUrls: ["https://lensa.com/talent/job-opportunities"],
};

export const JOOBLE_SPEC: JobBoardSpec = {
  sourceId: "jooble",
  board: "jooble",
  label: "Jooble",
  base: "https://jooble.org",
  domain: "jooble.org",
  jobPattern: /^\/desc\/(-?\d{5,})\/?(?:\?|$)/,
  oneClick: NO_ONE_CLICK,
  paywall: PAYWALL_PATTERN,
  pageUrls: ["https://jooble.org/SearchResult?rgns=Remote"],
};

export const SIMPLYHIRED_SPEC: JobBoardSpec = {
  sourceId: "simplyhired",
  board: "simplyhired",
  label: "SimplyHired",
  base: "https://www.simplyhired.com",
  domain: "simplyhired.com",
  jobPattern: /^\/job\/([A-Za-z0-9_-]{8,})\/?(?:\?|$)/,
  oneClick: NO_ONE_CLICK,
  paywall: PAYWALL_PATTERN,
  pageUrls: ["https://www.simplyhired.com/search?l=remote"],
};

export const HIRINGCAFE_SPEC: JobBoardSpec = {
  sourceId: "hiringcafe",
  board: "hiringcafe",
  label: "Hiring Cafe",
  base: "https://hiring.cafe",
  domain: "hiring.cafe",
  jobPattern: /^\/viewjob\/([A-Za-z0-9_-]{6,})\/?(?:\?|$)/,
  oneClick: NO_ONE_CLICK,
  paywall: PAYWALL_PATTERN,
  pageUrls: ["https://hiring.cafe/"],
};

export const lensaReader = jobBoardReader(LENSA_SPEC);
export const joobleReader = jobBoardReader(JOOBLE_SPEC);
export const simplyHiredReader = jobBoardReader(SIMPLYHIRED_SPEC);
export const hiringCafeReader = jobBoardReader(HIRINGCAFE_SPEC);

/** Every free-tier board's source id (PANT-1965). */
export const FREE_BOARD_SOURCE_IDS: readonly FreeBoard[] = ["lensa", "jooble", "simplyhired", "himalayas", "remotive", "weworkremotely", "hiringcafe"];
