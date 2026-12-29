import { z } from "zod";
import type { Page } from "playwright";
import { withBrowserSession } from "../auth/browser-session.js";
import { sessionBackendFrom } from "../auth/session-backend.js";
import { atsListingId, jobBoardListing, type JobBoard } from "../store/listing-identity.js";
import type { Gig, SourceConfig } from "../types.js";
import { laddersRemote, parseLaddersPay } from "./ladders-parse.js";
import { SOURCE_ORIGINS } from "./origins.js";
import { pageExtractor, type PageExtractor } from "./page-extractor.js";
import type { Source } from "./source.js";

/**
 * The major job boards as signed-in sources (PANT-1963): Indeed,
 * ZipRecruiter, Dice, Glassdoor, Built In and Wellfound. One spec-driven
 * card reader serves every board: a card is the smallest element around one
 * listing link that holds no other listing link, and it yields the title,
 * employer, pay, location (remote flag), the board's own job id, the
 * employer's ATS link when the card shows one, and whether the card offers
 * the board's one-click apply.
 *
 * Every listing is keyed by store/listing-identity.ts jobBoardListing(), so
 * a board id is `<board>:<id>` and the store merges the same role posted on
 * several boards (same employer and normalised title, or the same ATS
 * posting) into one gig.
 *
 * NOT LIVE-VERIFIED: no signed-in session on any of these boards was
 * available while this was built. The page URLs, listing URL shapes and
 * card markup are assumptions written against invented fixtures
 * (src/lib/sources/__tests__/fixtures/job-board-*.html). A card the reader
 * cannot place is dropped, and zero cards throws, so drift shows up as a
 * scan error, never as a silent empty result.
 */

/** Hosts of employer ATSes whose links a board card may carry. */
export const ATS_HOSTS: readonly string[] = [
  "greenhouse.io", "lever.co", "ashbyhq.com", "workable.com", "smartrecruiters.com", "myworkdayjobs.com",
  "icims.com", "jobvite.com", "bamboohr.com", "breezy.hr", "recruitee.com", "teamtailor.com", "rippling.com",
  "workday.com", "taleo.net", "successfactors.com", "jazzhr.com", "applytojob.com",
];

export interface JobBoardRawCard {
  /** The listing link, absolute, on the board's own host. */
  href: string;
  title: string;
  company: string | null;
  pay: string | null;
  location: string | null;
  /** The employer's own ATS posting the card links to, when it shows one. */
  atsUrl: string | null;
  /** The card offers the board's one-click apply (Indeed Apply, ZipRecruiter 1-Click, Easy Apply). */
  oneClick: boolean;
  closed: boolean;
  /** The card says seeing or applying needs payment (a subscription, trial or upsell; PANT-1965). */
  paywalled?: boolean;
}

/** What the in-page reader needs: JSON only, since it is serialized into the extractor script. */
interface CardSpec {
  base: string;
  domain: string;
  /** Tested against a link's path plus query; a match is a listing link. */
  jobPattern: string;
  /** An attribute that carries the job id on a card with no listing href (Indeed's `data-jk`). */
  idAttr?: string;
  /** Turns that id into a listing path: `{id}` is replaced. */
  idHref?: string;
  atsHosts: readonly string[];
  oneClick: string;
  /** Text on a card that gates the listing behind payment (PANT-1965). */
  paywall?: string;
}

/**
 * Standalone: serialized into a script for a live page, so it may use
 * nothing from this module's scope. Each card is read only within itself.
 */
function extractJobCards(doc: Document, spec: CardSpec): JobBoardRawCard[] {
  // No helper is bound to a name in here: under tsx (esbuild keepNames) a
  // named inner function is wrapped in a helper the page does not have.
  const jobPattern = new RegExp(spec.jobPattern, "i");
  const selector = spec.idAttr ? `a[href], [${spec.idAttr}]` : "a[href]";
  // Every listing element on the page, with its job key, in document order.
  const listings: { el: Element; href: string; key: string; visible: boolean }[] = [];
  for (const el of doc.querySelectorAll(selector)) {
    const attrId = spec.idAttr ? el.getAttribute(spec.idAttr) : null;
    const raw = attrId && spec.idHref ? spec.idHref.replace("{id}", encodeURIComponent(attrId)) : el.getAttribute("href");
    if (!raw) continue;
    let url: URL;
    try {
      url = new URL(raw, spec.base);
    } catch {
      continue;
    }
    const host = url.hostname.toLowerCase();
    if ((url.protocol !== "https:" && url.protocol !== "http:") || url.username || url.password) continue;
    if (host !== spec.domain && !host.endsWith(`.${spec.domain}`)) continue;
    const m = jobPattern.exec(url.pathname + url.search);
    if (!m) continue;
    const key = ((m.slice(1).find((g) => g !== undefined) ?? m[0]) || url.href).toLowerCase();
    listings.push({ el, href: url.href, key, visible: !el.closest("nav, header, footer, [hidden], [aria-hidden=true]") });
  }

  const seen = new Set<string>();
  const cards: JobBoardRawCard[] = [];
  for (const { el: anchor, href, key, visible } of listings) {
    if (!visible || seen.has(key)) continue;
    let card: Element = anchor;
    for (let i = 0; i < 10 && card.parentElement; i++) {
      const parent: Element = card.parentElement;
      if (listings.some((other) => other.key !== key && parent.contains(other.el))) break;
      card = parent;
      if (card.matches("article, li, [data-job-id], [data-jobid], [class*='job-card'], [class*='jobCard'], [data-testid*='job-card']")) break;
    }
    // The title inside the listing link first: a card's first heading may
    // be the employer's name (Wellfound puts it above the role).
    const titleSelector = "h2, h3, h4, h5, [class*='title'], [class*='Title'], [data-testid*='title']";
    const [title, company, payText, location, workplace] = [
      [anchor.querySelector(titleSelector), anchor.matches("a") ? anchor : null, card.querySelector(titleSelector)],
      [card.querySelector("[class*='company'], [class*='Company'], [class*='employer'], [class*='Employer'], [data-testid*='company']"), card.querySelector("a[href^='/company/'], a[href*='/company/']")],
      [card.querySelector("[class*='salary'], [class*='Salary'], [class*='pay'], [class*='compensation'], [data-testid*='salary']")],
      [card.querySelector("[class*='location'], [class*='Location'], [data-testid*='location']")],
      [card.querySelector("[class*='remote'], [class*='workplace'], [data-testid*='remote']")],
    ].map((nodes) => nodes.map((node) => (node?.textContent ?? "").replace(/\s+/g, " ").trim()).find((value) => value.length > 0) ?? null);
    if (!title) continue;
    seen.add(key);

    // The employer's ATS link: a data-apply-url, else any link on the card;
    // a board's outbound click tracker wraps the ATS URL in a parameter.
    const candidates: string[] = [];
    for (const value of [card.getAttribute("data-apply-url"), card.querySelector("[data-apply-url]")?.getAttribute("data-apply-url") ?? null]) if (value) candidates.push(value);
    for (const link of card.querySelectorAll("a[href]")) candidates.push(link.getAttribute("href") ?? "");
    let atsUrl: string | null = null;
    for (let i = 0; i < candidates.length && !atsUrl && i < 200; i++) {
      let url: URL;
      try {
        url = new URL(candidates[i]!, spec.base);
      } catch {
        continue;
      }
      if (url.protocol !== "https:" && url.protocol !== "http:") continue;
      const host = url.hostname.toLowerCase();
      if (spec.atsHosts.some((domain) => host === domain || host.endsWith(`.${domain}`))) {
        atsUrl = url.href;
        break;
      }
      // Unwrapped candidates are checked right after the link that carried them.
      const inner = [...url.searchParams.values()].filter((value) => value.startsWith("http"));
      candidates.splice(i + 1, 0, ...inner);
    }

    const payMatch = /\$\s?\d[\d,.]*\s?[kKmM]?(?:\s?\+)?(?:\s*(?:-|–|to)\s*\$\s?\d[\d,.]*\s?[kKmM]?)?(?:\s*(?:\/|per|an?)\s*(?:hr|hour|yr|year|month))?/.exec(card.textContent ?? "");
    cards.push({
      href,
      title,
      company: company ?? null,
      pay: payText ?? (payMatch ? payMatch[0] : null),
      location: [location, workplace].filter((part) => part != null).join(" · ") || null,
      atsUrl,
      oneClick: new RegExp(spec.oneClick, "i").test(card.textContent ?? ""),
      ...(spec.paywall && { paywalled: new RegExp(spec.paywall, "i").test(`${card.textContent ?? ""} ${[...card.querySelectorAll("a[href]")].map((a) => a.getAttribute("href") ?? "").join(" ")}`) }),
      closed: /\b(?:no longer accepting applications|not currently accepting applications|this job (?:is|has) (?:closed|expired)|job (?:is )?closed|position (?:has been )?filled|job (?:has )?expired)\b/i.test(card.textContent ?? ""),
    });
  }
  return cards;
}

export interface JobBoardSpec {
  allowSearchUrl?: (url: URL) => boolean;
  /** The source id this spec registers. */
  sourceId: string;
  board: JobBoard;
  label: string;
  /** Origin card hrefs resolve against. */
  base: string;
  /** The registrable domain listings and the session are scoped to. */
  domain: string;
  jobPattern: RegExp;
  idAttr?: string;
  idHref?: string;
  /** Text on a card that offers the board's one-click apply. */
  oneClick: RegExp;
  /** Text (or a link path) on a card that gates the listing behind payment; such a gig is marked `paywalled` (PANT-1965). */
  paywall?: RegExp;
  /** Signed-in recommended feed first, then search. NOT LIVE-VERIFIED. */
  pageUrls: readonly string[];
  /** The listing's `externalId`; the board's own id by default. */
  externalId?(listing: NonNullable<ReturnType<typeof jobBoardListing>>): string;
  applicationFormat?: Source["applicationFormat"];
}

const cardSchema = z.object({
  href: z.string().url().max(2000),
  title: z.string().trim().min(1).max(500),
  company: z.string().max(500).nullable(),
  pay: z.string().max(500).nullable(),
  location: z.string().max(500).nullable(),
  atsUrl: z.string().max(2000).nullable(),
  oneClick: z.boolean(),
  closed: z.boolean(),
  paywalled: z.boolean().optional(),
});

/** The ATS URL itself when it is one of the known ATS hosts, http(s) and credential-free. */
function safeAtsUrl(value: string | null): string | undefined {
  const url = value ? URL.parse(value) : null;
  if (!url || (url.protocol !== "https:" && url.protocol !== "http:") || url.username || url.password) return undefined;
  const host = url.hostname.toLowerCase();
  return ATS_HOSTS.some((domain) => host === domain || host.endsWith(`.${domain}`)) ? url.href : undefined;
}

export interface JobBoardReader {
  extractor: PageExtractor<JobBoardRawCard>;
  normalize(listings: unknown): Gig[];
  parsePage(html: string): Gig[];
}

export function jobBoardReader(spec: JobBoardSpec): JobBoardReader {
  const extractor = pageExtractor(extractJobCards, {
    base: spec.base,
    domain: spec.domain,
    jobPattern: spec.jobPattern.source,
    ...(spec.idAttr && { idAttr: spec.idAttr }),
    ...(spec.idHref && { idHref: spec.idHref }),
    atsHosts: ATS_HOSTS,
    oneClick: spec.oneClick.source,
    ...(spec.paywall && { paywall: spec.paywall.source }),
  } satisfies CardSpec);
  const toGig = (card: z.infer<typeof cardSchema>): Gig | null => {
    const listing = jobBoardListing(card.href);
    if (!listing || listing.board !== spec.board) return null;
    const gig: Gig = {
      sourceId: spec.sourceId,
      externalId: spec.externalId?.(listing) ?? listing.id,
      title: card.title,
      url: listing.url,
      raw: { board: spec.board, jobId: listing.id, oneClick: card.oneClick, ...(card.atsUrl && { atsUrl: card.atsUrl }) },
    };
    if (card.company) gig.company = card.company;
    const rate = parseLaddersPay(card.pay);
    if (rate) gig.rate = rate;
    const remote = laddersRemote(card.location);
    if (remote !== undefined) gig.remote = remote;
    const applyUrl = safeAtsUrl(card.atsUrl);
    if (applyUrl) {
      gig.applyUrl = applyUrl;
      const ats = atsListingId(applyUrl);
      if (ats) (gig.raw as Record<string, unknown>).atsId = ats;
    }
    if (card.closed) gig.closed = true;
    if (card.paywalled) gig.paywalled = true;
    return gig;
  };
  const normalize = (listings: unknown): Gig[] => {
    const gigs = new Map<string, Gig>();
    for (const card of cardSchema.array().max(5000).parse(listings)) {
      const gig = toGig(card);
      if (gig && !gigs.has(gig.externalId)) gigs.set(gig.externalId, gig);
    }
    return [...gigs.values()];
  };
  return { extractor, normalize, parsePage: (html) => normalize(extractor.parse(html)) };
}

/**
 * A checkout, pricing, subscription, trial or billing route (PANT-1965).
 * Free-tier sources never read, click or fill anything on such a page.
 */
export function isPaymentPath(url: URL): boolean {
  return /\/(?:checkout|pricing|plans?|subscribe|subscription|upgrade|premium|billing|payment|pay|trial|find-your-plan|go-pro|pro-plan)(?:[/?#._-]|$)/i.test(url.pathname);
}

/** Signed in when the page stayed on the board, off its sign-in routes, with no password box. */
export function isAuthenticatedOnBoard(domain: string) {
  return async (page: Page): Promise<boolean> => {
    const url = URL.parse(page.url());
    if (!url) return false;
    const host = url.hostname.toLowerCase();
    if (host !== domain && !host.endsWith(`.${domain}`)) return false;
    if (/\/(?:login|log-in|sign-?in|signup|register|auth(?:n)?)(?:\/|\b)/i.test(url.pathname) || /^secure\./.test(host)) return false;
    return (await page.locator('input[type="password"]').count()) === 0;
  };
}

/**
 * Owner-configured extra search pages (`settings.searchUrls`), kept to the
 * board's own host so a config typo never sends the session elsewhere. A
 * search query is the owner's own data, so it lives in their config, never
 * in this core module.
 */
export function boardSearchUrls(cfg: SourceConfig, domain: string, allow?: JobBoardSpec["allowSearchUrl"]): string[] {
  const value = cfg.settings?.searchUrls;
  const list = Array.isArray(value) ? value : typeof value === "string" ? [value] : [];
  return list.flatMap((entry) => {
    const url = typeof entry === "string" ? URL.parse(entry) : null;
    if (!url || url.protocol !== "https:" || url.username || url.password) return [];
    if (allow && !allow(url)) return [];
    const host = url.hostname.toLowerCase();
    return host === domain || host.endsWith(`.${domain}`) ? [url.href] : [];
  });
}

/** A browser-session, browser-preferred, incremental source over a board's signed-in pages. */
export function jobBoardSource(spec: JobBoardSpec, reader: JobBoardReader = jobBoardReader(spec)): Source {
  const allowedOrigins = SOURCE_ORIGINS[spec.sourceId] ?? [spec.domain];
  const isAuthenticated = isAuthenticatedOnBoard(spec.domain);
  return {
    id: spec.sourceId,
    label: spec.label,
    auth: "browser-session",
    applicationFormat: spec.applicationFormat ?? "form-fields",
    // Recommended feeds and search results are pages of a larger set:
    // absence proves nothing. A card in a closed state is applied anyway.
    incremental: true,
    browserPreferred: true,
    pageExtractor: { ...reader.extractor, pageUrls: spec.pageUrls, allowedOrigins, normalize: reader.normalize },
    async fetch(cfg: SourceConfig): Promise<Gig[]> {
      const sessionBackend = sessionBackendFrom(cfg);
      const configured = cfg.settings?.sessionStatePath;
      const sessionStatePath = sessionBackend === "local" && typeof configured === "string" && configured.length > 0 ? configured : undefined;
      if (sessionBackend === "local" && !sessionStatePath) {
        throw new Error(`${spec.sourceId}: source "${spec.sourceId}" needs settings.sessionStatePath (a storageState file) or a portunus session backend — see docs/ARCHITECTURE.md "Major job boards".`);
      }
      const urls = [...new Set([...spec.pageUrls, ...boardSearchUrls(cfg, spec.domain, spec.allowSearchUrl)])];
      const paywalledPages: string[] = [];
      const cards = await withBrowserSession(
        {
          sourceId: spec.sourceId,
          storageStatePathSetting: sessionStatePath,
          sessionBackend,
          allowedOrigins: [...allowedOrigins],
          url: urls[0]!,
          isAuthenticated,
          attended: false,
        },
        async (page) => {
          const all: unknown[] = [];
          paywalledPages.length = 0;
          for (const [index, url] of urls.entries()) {
            if (index > 0) await page.goto(url, { waitUntil: "domcontentloaded", timeout: 10_000 });
            const landed = new URL(page.url());
            const host = landed.hostname.toLowerCase();
            if (host !== spec.domain && !host.endsWith(`.${spec.domain}`)) throw new Error(`${spec.sourceId}: unexpected redirect away from ${url}`);
            // PANT-1965: a list page that sends the session to a checkout or
            // pricing page is a paywall. Read nothing there and move on.
            if (isPaymentPath(landed)) {
              paywalledPages.push(url);
              continue;
            }
            all.push(...await page.evaluate<unknown[]>(reader.extractor.script));
          }
          return all;
        },
      );
      if (cards.length === 0 && paywalledPages.length === urls.length) {
        throw new Error(`${spec.sourceId}: every page asked for payment (${paywalledPages.join(", ")}); gigradar never pays, so nothing was read`);
      }
      if (cards.length === 0) {
        throw new Error(`${spec.sourceId}: found 0 job cards at ${urls.join(", ")} — the card markup this adapter expects may have changed`);
      }
      return reader.normalize(cards);
    },
  };
}

// ---------------------------------------------------------------------------
// The boards. Every URL below is NOT LIVE-VERIFIED.

export const INDEED_SPEC: JobBoardSpec = {
  sourceId: "indeed",
  board: "indeed",
  label: "Indeed",
  base: "https://www.indeed.com",
  domain: "indeed.com",
  jobPattern: /[?&](?:jk|vjk)=([0-9a-f]{16})(?:&|$)/,
  idAttr: "data-jk",
  idHref: "/viewjob?jk={id}",
  oneClick: /\b(?:easily apply|indeed apply)\b/,
  pageUrls: ["https://www.indeed.com/", "https://www.indeed.com/jobs?q=&l=Remote"],
};

export const ZIPRECRUITER_SPEC: JobBoardSpec = {
  sourceId: "ziprecruiter",
  board: "ziprecruiter",
  label: "ZipRecruiter",
  base: "https://www.ziprecruiter.com",
  domain: "ziprecruiter.com",
  jobPattern: /(?:[?&]jid=([A-Za-z0-9_-]{6,64})(?:&|$)|^\/(?:ek|k)\/l\/([A-Za-z0-9_-]{6,64})\/?(?:\?|$))/,
  oneClick: /\b(?:1-click apply|one-click apply|quick apply)\b/,
  pageUrls: ["https://www.ziprecruiter.com/candidate/suggested-jobs", "https://www.ziprecruiter.com/jobs-search?search=&location=Remote"],
};

export const DICE_SPEC: JobBoardSpec = {
  sourceId: "dice",
  board: "dice",
  label: "Dice",
  base: "https://www.dice.com",
  domain: "dice.com",
  jobPattern: /^\/(?:job-detail|jobs\/detail\/[^/]+)\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[0-9a-f]{32})\/?(?:\?|$)/,
  oneClick: /\beasy apply\b/,
  pageUrls: ["https://www.dice.com/dashboard/recommended-jobs", "https://www.dice.com/jobs?filters.workplaceTypes=Remote"],
};

/**
 * Monster (PANT-3981), read through the shared card reader like Dice.
 *
 * robots.txt, read 2026-12-29 (one `User-agent: *` group, no AI-crawler
 * rules): `/job-openings/` (the listing pages) is not disallowed. Search is
 * allowed only as `/jobs/search?q=…` (`Allow: /jobs/search?q=`); search URLs
 * with `page=`, `recency=`, `rd=` or `et=` are disallowed, as are any `/apply/` path,
 * `/profile/recommended-jobs`, `/profile/saved-jobs` and `/jobs/job-title/*`.
 * So the reader only opens `?q=` search pages (first page only, no paging)
 * and never Monster's recommended or saved-jobs feeds. An owner's own
 * `settings.searchUrls` must keep to the same `?q=` shape.
 *
 * https://www.monster.com/inside/terms-of-use (checked 2026-12-29),
 * user restrictions (c)-(d), prohibits bots and similar extraction.
 * A permitted URL in robots.txt does not authorize that use. Enable only
 * with separate permission. Focus presets leave this source opt-in.
 *
 * NOT LIVE-VERIFIED: the listing URL shape and card markup are assumptions
 * written against an invented fixture (job-board-monster.html).
 */
export const MONSTER_SPEC: JobBoardSpec = {
  allowSearchUrl: (url) => url.origin === "https://www.monster.com" && url.pathname === "/jobs/search"
    && url.search.startsWith("?q=") && [...url.searchParams.keys()].every((key) => key === "q" || key === "where"),
  sourceId: "monster",
  board: "monster",
  label: "Monster",
  base: "https://www.monster.com",
  domain: "monster.com",
  jobPattern: /^\/job-openings\/[a-z0-9-]*?--([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/?(?:\?|$)/,
  oneClick: /\b(?:quick apply|easy apply)\b/,
  pageUrls: ["https://www.monster.com/jobs/search?q=&where=Remote"],
};

export const GLASSDOOR_SPEC: JobBoardSpec = {
  sourceId: "glassdoor",
  board: "glassdoor",
  label: "Glassdoor",
  base: "https://www.glassdoor.com",
  domain: "glassdoor.com",
  jobPattern: /[?&](?:jl|jobListingId)=(\d{5,})(?:&|$)/,
  oneClick: /\beasy apply\b/,
  pageUrls: ["https://www.glassdoor.com/Job/index.htm", "https://www.glassdoor.com/Job/remote-jobs-SRCH_IL.0,6_IS11047.htm"],
};

/**
 * Built In's signed-in pages, a source of its own: the public `builtin`
 * source (builtin.ts) scans category pages and flags delisted gigs from
 * them, so its listings cannot also come from a personal, partial feed.
 * Same `externalId` (the numeric job id) and the same `builtin:<id>`
 * listing key, so both copies of a listing merge into one gig.
 */
export const BUILTIN_SIGNED_IN_SPEC: JobBoardSpec = {
  sourceId: "builtin-signed-in",
  board: "builtin",
  label: "Built In (signed in)",
  base: "https://builtin.com",
  domain: "builtin.com",
  jobPattern: /^\/job\/[^/]+\/(\d{3,})\/?(?:\?|$)/,
  oneClick: /\beasy apply\b/,
  pageUrls: ["https://builtin.com/jobs/for-you", "https://builtin.com/jobs/remote"],
};

/**
 * Wellfound's `/jobs` board (live-verified 2026-08-31 in wellfound.ts) read
 * through the shared card reader, so a snapshot also yields the employer,
 * pay and remote flag when the card shows them. `externalId` keeps
 * wellfound.ts's `{id}-{slug}` shape so stored gigs keep their keys.
 */
export const WELLFOUND_SPEC: JobBoardSpec = {
  sourceId: "wellfound",
  board: "wellfound",
  label: "Wellfound",
  base: "https://wellfound.com",
  domain: "wellfound.com",
  jobPattern: /^(?:\/company\/[^/]+)?\/jobs\/(\d+)(?:-[a-z0-9-]*)?\/?(?:\?|$)/,
  oneClick: /\beasy apply\b/,
  pageUrls: ["https://wellfound.com/jobs"],
  externalId: (listing) => listing.url.replace(/^https:\/\/wellfound\.com\/jobs\//, ""),
  applicationFormat: "why-fit",
};

export const indeedReader = jobBoardReader(INDEED_SPEC);
export const zipRecruiterReader = jobBoardReader(ZIPRECRUITER_SPEC);
export const diceReader = jobBoardReader(DICE_SPEC);
export const glassdoorReader = jobBoardReader(GLASSDOOR_SPEC);
export const monsterReader = jobBoardReader(MONSTER_SPEC);
export const builtinSignedInReader = jobBoardReader(BUILTIN_SIGNED_IN_SPEC);
export const wellfoundReader = jobBoardReader(WELLFOUND_SPEC);
