import { z } from "zod";
import { pageExtractor } from "./page-extractor.js";
import type { Page } from "playwright";
import type { Source } from "./source.js";
import type { Gig, SourceConfig } from "../types.js";
import { registerSource } from "./source.js";
import { withBrowserSession } from "../auth/browser-session.js";
import { sessionBackendFrom } from "../auth/session-backend.js";
import { fetchGoFractionalJobsViaMcp, openConnectedBoardMcpClient } from "../board-mcp/gofractional.js";
import { SOURCE_ORIGINS } from "./origins.js";

/**
 * GoFractional (gofractional.com) — a Cloudflare-fronted fractional/interim
 * jobs board. `auth: "browser-session"`: this adapter is the first real
 * consumer of `src/lib/auth/browser-session.ts` (see that module and
 * docs/ARCHITECTURE.md's "browser-session mechanism" section for the shared
 * mechanics — origin-scoping, headed-only launch, centralized cleanup — all
 * owned there, not duplicated here).
 *
 * REAL, LIVE-VERIFIED PAGE SHAPE (verified against the owner's real,
 * already-logged-in session, plain headed Chromium, zero privilege
 * escalation or console-session tricks needed — see this story's
 * completion notes for the full run):
 *
 * - `https://www.gofractional.com/jobs` is **publicly viewable even fully
 *   logged out** — it renders the same real listing cards either way, with
 *   NO sign-in redirect and NO URL change. This contradicts the naive
 *   assumption (and the initial epic-planning note) that an unauthenticated
 *   session would bounce to a distinguishable sign-in URL/page — it does
 *   not. The only reliable authenticated-vs-not signal observed is the
 *   header nav: a "Dashboard" link when authenticated, a "Log in" link
 *   (never both) when not — see isAuthenticatedGoFractional() below.
 * - Each listing's own detail page (`/job/{slug}`) is gated by a Cloudflare
 *   "Performing security verification" interstitial even from this same
 *   authenticated session/context, both via direct navigation and via a
 *   same-page link click — so this adapter deliberately never navigates
 *   there. All scraped fields come from the `/jobs` list view's own cards
 *   (same approach as braintrust.ts/builtin.ts), and `Gig.url` is the real
 *   `/job/{slug}` permalink *constructed* from each card's own anchor href
 *   — a genuine per-listing URL, just never fetched by this adapter.
 * - Re-checked live 2026-12-18 (logged out, headless Chromium): the card
 *   now shows an hourly band ("$175-$250/hr", or "Est. $100-$150/hr" when
 *   GoFractional estimated it), a location span beside the work-type badge
 *   ("London, England, United Kingdom", or "Remote"), and the company in
 *   `div.text-primary-light` (the older `.text-blue-400` is gone). The
 *   page's Next.js flight data (`self.__next_f.push(...)` scripts) also
 *   carries each job's `summary`, `location`, `locationType` and hourly
 *   rates, keyed by the same slug as the card's href; the extractor reads
 *   the summary from there as the description, and the rest only as a
 *   fallback for what the card itself shows.
 * - Only the first page's ~20 cards are scraped (a "Next" pager exists but
 *   is not followed) — deliberately scoped down, matching builtin.ts's own
 *   single-page precedent; DOM-scraping brittleness is an accepted,
 *   documented tradeoff for this source (see the story's risks).
 */

const JOBS_URL = "https://www.gofractional.com/jobs";
const ORIGIN_BASE = "https://www.gofractional.com";

/**
 * Scoped to gofractional.com and its subdomains ONLY (e.g. this also covers
 * `app.gofractional.com`, observed live in the real storageState/DOM) — NEVER
 * Google/Clerk SSO or any other origin a broader multi-site storageState file
 * (like the real `gf.json`, which spans 23 origins) might also carry. See
 * browser-session.ts's domainMatchesAllowlist() for the exact-or-subdomain
 * matching this list is filtered through before any cookie reaches a browser
 * context.
 *
 * Sourced from the shared registry (src/lib/sources/origins.ts) rather than
 * an inline constant, so this adapter and the session-capture mechanism
 * never drift apart on what "gofractional" is allowed to touch.
 */
const ALLOWED_ORIGINS = SOURCE_ORIGINS["gofractional"]!;

/** Raw, already-flat data pulled out of one listing card's DOM — no HTML, no PII beyond public company/job-title text. */
interface GoFractionalRawCard {
  /** e.g. "/job/fractional-cto-cmxxxxx" — always site-relative from the anchor's own href. */
  href: string;
  title: string;
  company: string | null;
  /** e.g. "Posted 1 day", "Posted about 6 hours", "Posted 29 days" (real observed variety). */
  posted: string | null;
  /** e.g. "Remote" | "Hybrid" | "On-site" (real observed values — the work-arrangement badge, distinct from any location text). */
  workType: string | null;
  /** e.g. "5-20 hrs/week" or "40 hrs/week" (real observed shapes — a range or a single figure). */
  hours: string | null;
  /** The span beside the work-type badge, e.g. "London, England, United Kingdom" or "Remote". */
  location?: string | null;
  /** e.g. "$175-$250/hr" or "Est. $100-$150/hr". */
  rateText?: string | null;
  /** The rest come from the page's flight data for this slug (see file-level comment). */
  summary?: string | null;
  /** "REMOTE" | "HYBRID" | "IN_OFFICE" (observed live). */
  locationType?: string | null;
  minHourlyRate?: number | null;
  maxHourlyRate?: number | null;
  ratesAreEstimated?: boolean | null;
}

/**
 * "Remote" -> true; "On-site" and "Hybrid" -> false, because a hybrid role
 * needs regular attendance at the listed place (kept on `Gig.location` for
 * the location gate). Without a badge, the flight data's `locationType` is
 * used the same way. Its separate `remote` boolean is not: live it read
 * `true` on a HYBRID Denver role.
 */
function toRemote(workType: string | null, locationType: string | null | undefined): boolean | undefined {
  if (workType === "Remote") return true;
  if (workType === "On-site" || workType === "Hybrid") return false;
  if (locationType === "REMOTE") return true;
  if (locationType === "HYBRID" || locationType === "IN_OFFICE") return false;
  return undefined;
}

const RATE_TEXT_RE = /^(Est\.\s*)?\$([\d,]+(?:\.\d+)?)(?:\s*[-–]\s*\$?([\d,]+(?:\.\d+)?))?\s*\/\s*(?:hr|hour)$/i;

/** The card's hourly band, else the flight data's hourly rates. Only the hourly shape has been observed, so nothing else is parsed. */
function toRate(card: GoFractionalRawCard): { rate?: Gig["rate"]; estimated: boolean } {
  const m = card.rateText ? RATE_TEXT_RE.exec(card.rateText.trim()) : null;
  if (m) {
    const min = Number(m[2]!.replace(/,/g, ""));
    const max = m[3] !== undefined ? Number(m[3].replace(/,/g, "")) : min;
    return { rate: { min, max, unit: "hour" }, estimated: m[1] !== undefined || card.ratesAreEstimated === true };
  }
  const min = card.minHourlyRate ?? undefined;
  const max = card.maxHourlyRate ?? undefined;
  if (min === undefined && max === undefined) return { estimated: false };
  return { rate: { min: min ?? max, max: max ?? min, unit: "hour" }, estimated: card.ratesAreEstimated === true };
}

function toDescription(card: GoFractionalRawCard, estimatedRate: boolean): string | undefined {
  const summary = card.summary?.trim();
  if (!summary) return undefined;
  return estimatedRate ? `${summary}\n\nRate: GoFractional's estimate, not a figure posted by the company.` : summary;
}

const HOURS_RE = /^(\d+)(?:-(\d+))?\s*hrs\/week$/;

/**
 * GoFractional's card shows a range ("5-20 hrs/week") or a single figure
 * ("40 hrs/week"); `Gig.weeklyHours` only holds one number, so this reports
 * the range's UPPER bound — the real, stated ceiling this listing could
 * demand, which is the correct side to compare against `Needs.maxHours`
 * (a gate should catch "could ask for up to 40h/week", not just the
 * best-case minimum). Never fabricated: both bounds come straight from the
 * page; only which one survives into the single-number field is a choice.
 */
function toWeeklyHours(hours: string | null): number | undefined {
  if (!hours) return undefined;
  const m = HOURS_RE.exec(hours.trim());
  if (!m) return undefined;
  const min = Number(m[1]);
  const max = m[2] !== undefined ? Number(m[2]) : min;
  return max;
}

const POSTED_RE = /^Posted\s+(?:about\s+)?(\d+)\s+(hour|day|week|month)s?$/i;

/**
 * Converts GoFractional's relative "Posted N day(s)/hour(s)/..." card text
 * to an ISO date relative to `now` (the real fetch time) — same approach as
 * builtin.ts's toPostedAt(), since GoFractional's card never shows an
 * absolute date either. An unparseable/missing string leaves postedAt unset
 * (unknown), not guessed.
 */
function toPostedAt(posted: string | null, now: Date): string | undefined {
  if (!posted) return undefined;
  const m = POSTED_RE.exec(posted.trim());
  if (!m) return undefined;
  const n = Number(m[1]);
  const unit = m[2]!.toLowerCase();
  const d = new Date(now.getTime());
  switch (unit) {
    case "hour":
      d.setUTCHours(d.getUTCHours() - n);
      break;
    case "day":
      d.setUTCDate(d.getUTCDate() - n);
      break;
    case "week":
      d.setUTCDate(d.getUTCDate() - n * 7);
      break;
    case "month":
      d.setUTCMonth(d.getUTCMonth() - n);
      break;
  }
  return d.toISOString().slice(0, 10);
}

/**
 * `href` is always "/job/{slug}" (confirmed live — real slugs range from
 * GoFractional's own e.g. "fractional-engineering-director-cmry9syx" to
 * syndicated-listing slugs with no separate id suffix at all, e.g.
 * "ashbyhq-corporate-recruiter-contract-crusoe-jobs"). The whole slug is
 * used as `externalId` — stable and unique either way, no assumption about
 * a trailing id fragment needed.
 */
function externalIdFromHref(href: string): string | undefined {
  const m = /^\/job\/([^/?#]+)/.exec(href);
  return m ? m[1] : undefined;
}

function toGig(card: GoFractionalRawCard, now: Date): Gig | null {
  const externalId = externalIdFromHref(card.href);
  if (!externalId || card.title.length === 0) return null; // can't build a valid Gig without a stable id and a title

  const { rate, estimated } = toRate(card);
  const location = card.location?.trim();
  return {
    sourceId: "gofractional",
    externalId,
    title: card.title,
    company: card.company || undefined,
    // The real per-listing permalink, constructed from the card's own
    // anchor href — never the /jobs search/listing page. Deliberately not
    // fetched (see file-level comment: Cloudflare-gates the detail page).
    url: `${ORIGIN_BASE}${card.href}`,
    rate,
    weeklyHours: toWeeklyHours(card.hours),
    description: toDescription(card, estimated),
    ...(location ? { location } : {}),
    remote: toRemote(card.workType, card.locationType),
    postedAt: toPostedAt(card.posted, now),
    raw: card,
  };
}

/**
 * Confirms this is genuinely GoFractional's real jobs list page, independent
 * of auth state (this check passes whether logged in or out — see file-level
 * comment) — a structural sanity check distinct from isAuthenticatedGoFractional()
 * below. Mirrors braintrust.ts's/builtin.ts's own "is this really the page
 * we expect" guard, just for this DOM shape instead of a JSON/HTML marker.
 */
async function isRealJobsPage(page: Page): Promise<boolean> {
  const title = await page.title();
  return title.includes("Fractional Jobs");
}

/**
 * How long to keep polling for the "Dashboard" nav link before concluding
 * the session is genuinely invalid — see this function's doc comment for
 * why a single immediate check is NOT safe here.
 */
const AUTH_CHECK_POLL_TIMEOUT_MS = 5000;
const AUTH_CHECK_POLL_INTERVAL_MS = 250;

async function hasDashboardLink(page: Page): Promise<boolean> {
  return page.$$eval("a", (anchors) => anchors.some((a) => (a.textContent ?? "").trim() === "Dashboard"));
}

/**
 * GoFractional's `/jobs` page renders identically (same real listings, no
 * redirect) whether authenticated or not — confirmed live, contradicting
 * the "redirects to a distinguishable sign-in URL/state" assumption noted at
 * epic-planning time. The one reliable authenticated-vs-not signal actually
 * observed is the header nav: a "Dashboard" link appears ONLY when
 * authenticated (a "Log in" link appears instead when not, but checking for
 * the positive "Dashboard" signal is more robust than asserting the negative
 * absence of some other text).
 *
 * MUST poll rather than check once immediately after navigation — confirmed
 * live that this is a client-hydrated nav: right after `page.goto()`
 * resolves, the DOM still shows the logged-out shell (no "Dashboard" link)
 * for a few hundred ms even with a perfectly valid, authenticated session,
 * only swapping in the real authenticated nav once client-side hydration
 * catches up. An immediate single check produced a false "session
 * expired/invalid" against a session confirmed valid seconds earlier by a
 * slower, waited check — this loop is what fixed that. A genuinely
 * unauthenticated session never gains the link no matter how long this
 * waits, so the bounded timeout below only ever adds latency to the
 * genuine-failure path, never a false positive.
 */
export async function isAuthenticatedGoFractional(page: Page): Promise<boolean> {
  const deadline = Date.now() + AUTH_CHECK_POLL_TIMEOUT_MS;
  for (;;) {
    if (await hasDashboardLink(page)) return true;
    if (Date.now() >= deadline) return false;
    await page.waitForTimeout(AUTH_CHECK_POLL_INTERVAL_MS);
  }
}

/**
 * Extracts raw card data from the main jobs list and category pages — the
 * data-extraction step runs INSIDE the real browser page in production, and
 * this function returns only flat strings (no live `Page`/DOM handles), so
 * `toGig()` above (and the tests exercising it) never need a real or
 * simulated DOM, only this plain-data shape.
 */
const extractor = pageExtractor((doc): GoFractionalRawCard[] => {
  // The page's Next.js flight data: every `self.__next_f.push([1, "..."])`
  // string, joined. Job objects in it read `"slug":"<slug>",...,"vertical"`.
  let flight = "";
  for (const script of doc.querySelectorAll("script")) {
    const m = /^\s*self\.__next_f\.push\((\[[\s\S]*\])\)\s*;?\s*$/.exec(script.textContent ?? "");
    if (!m) continue;
    try {
      const chunk: unknown = JSON.parse(m[1]!);
      if (Array.isArray(chunk) && typeof chunk[1] === "string") flight += chunk[1];
    } catch {
      // not a JSON push; skip it
    }
  }
  const flightJob = (slug: string): string => {
    const start = flight.indexOf(`"slug":"${slug}"`);
    if (start < 0) return "";
    const end = flight.indexOf('"vertical"', start);
    return flight.slice(start, end > start ? end : start + 4000);
  };
  const flightString = (obj: string, key: string): string | null => {
    const m = new RegExp(`"${key}":("(?:[^"\\\\]|\\\\.)*")`).exec(obj);
    if (!m) return null;
    try {
      return JSON.parse(m[1]!) as string;
    } catch {
      return null;
    }
  };
  const flightNumber = (obj: string, key: string): number | null => {
    const m = new RegExp(`"${key}":(\\d+(?:\\.\\d+)?)`).exec(obj);
    return m ? Number(m[1]) : null;
  };

  const anchors = [...doc.querySelectorAll<HTMLAnchorElement>('a[href^="/job/"]')];
  return anchors.flatMap((anchor) => {
    const href = anchor.getAttribute("href")!.split(/[?#]/)[0]!;
    const title = (anchor.querySelector("h2, h3, h4")?.textContent ?? anchor.textContent ?? "").trim();
    if (!/^\/job\/[a-z0-9-]+$/i.test(href) || !title) return [];

    // Stop at the smallest card with a posted label, even when hours are missing.
    let card: Element = anchor;
    for (let i = 0; i < 12 && card.parentElement && !card.textContent?.includes("Posted"); i++) {
      const parent: Element = card.parentElement;
      if ([...parent.querySelectorAll('a[href^="/job/"]')].some((link) => link.getAttribute("href") !== anchor.getAttribute("href"))) break;
      card = parent;
    }

    const companyEl = card.querySelector(".text-blue-400, div.text-primary-light");
    const company = companyEl ? (companyEl.textContent ?? "").trim() : null;
    const postedEl = [...card.querySelectorAll("span")].find((s) => /^Posted /.test(s.textContent ?? ""));
    const posted = postedEl ? (postedEl.textContent ?? "").trim() : null;
    const badge = [...card.querySelectorAll("span.rounded-full")].find((span) =>
      /^(Remote|Hybrid|On-site)$/.test(span.textContent?.trim() ?? ""));
    const workType = badge ? (badge.textContent ?? "").trim() : null;
    const hoursMatch = /(\d+(?:-\d+)?\s*hrs\/week)/.exec(card.textContent ?? "");
    const hours = hoursMatch ? hoursMatch[1]! : null;
    // The location sits in a div just before the badge: an optional flag
    // span, then the place text.
    const locationBox = badge ? [...(badge.parentElement?.children ?? [])].find((el) => el.tagName === "DIV" && !el.contains(badge)) : undefined;
    const locationSpans = locationBox ? [...locationBox.querySelectorAll("span")].filter((sp) => !sp.classList.contains("text-base")) : [];
    const location = locationSpans.length > 0 ? (locationSpans[locationSpans.length - 1]!.textContent ?? "").trim() || null : null;
    const rateEl = [...card.querySelectorAll("span")].find((sp) => /^(Est\.\s*)?\$[\d,.]+.*\/\s*(hr|hour)$/i.test((sp.textContent ?? "").trim()));
    const rateText = rateEl ? (rateEl.textContent ?? "").trim() : null;

    const job = flightJob(href.slice("/job/".length));
    const estimated = /"ratesAreEstimated":(true|false)/.exec(job)?.[1];
    return [{
      href,
      title,
      company,
      posted,
      workType,
      hours,
      location: location ?? flightString(job, "location"),
      rateText,
      summary: flightString(job, "summary"),
      locationType: flightString(job, "locationType"),
      minHourlyRate: flightNumber(job, "minHourlyRate"),
      maxHourlyRate: flightNumber(job, "maxHourlyRate"),
      ratesAreEstimated: estimated === undefined ? null : estimated === "true",
    }];
  });
});

const cardSchema = z.object({
  href: z.string().regex(/^\/job\/[a-z0-9-]+$/i),
  title: z.string().trim().min(1),
  company: z.string().nullable(),
  posted: z.string().nullable(),
  workType: z.string().nullable(),
  hours: z.string().nullable(),
  location: z.string().nullable().optional(),
  rateText: z.string().nullable().optional(),
  summary: z.string().nullable().optional(),
  locationType: z.string().nullable().optional(),
  minHourlyRate: z.number().nullable().optional(),
  maxHourlyRate: z.number().nullable().optional(),
  ratesAreEstimated: z.boolean().nullable().optional(),
});

function normalizeCards(cards: GoFractionalRawCard[]): Gig[] {
  const now = new Date();
  return cards.map((card) => toGig(card, now)).filter((gig): gig is Gig => gig !== null);
}

/** Required only for the "local" (default) session backend -- see sessionBackendFrom(). A "portunus"-backed source needs no local path at all. */
function sessionStatePathFrom(cfg: SourceConfig): string {
  const configured = cfg.settings?.sessionStatePath;
  if (typeof configured !== "string" || configured.length === 0) {
    throw new Error(
      'gofractional: source "gofractional" is missing settings.sessionStatePath. ' +
        "Set it to a storageState file path (or an \"env:VAR_NAME\" reference) — see docs/ARCHITECTURE.md's browser-session section.",
    );
  }
  return configured;
}

export const gofractionalSource: Source = {
  id: "gofractional",
  label: "GoFractional",
  auth: "browser-session",
  // platform-aware-application-drafting epic, owner's own words: "you add
  // why you're a fit on go-fractional" -- a single, punchy "why are you a
  // fit" statement, not a traditional cover letter.
  applicationFormat: "why-fit",
  // Every list is paged. Absence from these pages cannot establish delisting.
  incremental: true,
  browserPreferred: true,
  pageExtractor: {
    ...extractor,
    pageUrls: [JOBS_URL, `${JOBS_URL}/fractional-cto`, `${JOBS_URL}/engineering`],
    allowedOrigins: ALLOWED_ORIGINS,
    normalize: (listings) => normalizeCards(cardSchema.array().max(5000).parse(listings)),
  },
  async fetch(cfg: SourceConfig): Promise<Gig[]> {
    const sessionBackend = sessionBackendFrom(cfg);

    // Prefer GoFractional's official MCP server when OAuth-connected; fall back
    // to the browser-session reader when not connected.
    const mcpClient = await openConnectedBoardMcpClient("gofractional", cfg.id, sessionBackend, cfg);
    if (mcpClient) {
      try {
        return await fetchGoFractionalJobsViaMcp(mcpClient);
      } finally {
        await mcpClient.close();
      }
    }

    const sessionStatePath = sessionBackend === "local" ? sessionStatePathFrom(cfg) : undefined;

    const cards = await withBrowserSession(
      {
        sourceId: "gofractional",
        storageStatePathSetting: sessionStatePath,
        sessionBackend,
        allowedOrigins: [...ALLOWED_ORIGINS],
        url: JOBS_URL,
        isAuthenticated: isAuthenticatedGoFractional,
        // true-embedded-browser epic: this is an unattended scan -- a
        // headed browser must never open here, see withBrowserSession()'s
        // own attended doc comment.
        attended: false,
      },
      async (page) => {
        // isAuthenticatedGoFractional() above already ruled out the
        // auth-failure case (withBrowserSession throws before this callback
        // ever runs) — this is a SEPARATE structural check: is this really
        // the real jobs page, independent of auth state (see
        // isRealJobsPage()'s doc comment).
        if (!(await isRealJobsPage(page))) {
          throw new Error(`gofractional: unexpected page shape at ${JOBS_URL} (page title did not match)`);
        }
        return page.evaluate<GoFractionalRawCard[]>(extractor.script);
      },
    );

    // Unlike builtin.ts's per-category page (where zero listings in one
    // category is legitimate), GoFractional's unfiltered main /jobs board
    // realistically never has zero listings — confirmed live to always
    // render ~20+ cards. Zero cards here, despite the page-shape check
    // above passing, means the card-selector DOM assumptions broke (markup
    // drift), not a genuinely empty board — throw rather than silently
    // returning [] (this repo's no-silent-zero rule, applied to a scraping
    // break specifically, same spirit as the auth-failure case above).
    if (cards.length === 0) {
      throw new Error(`gofractional: found 0 job cards at ${JOBS_URL} — the card markup this adapter expects may have changed`);
    }

    const gigs = normalizeCards(cards);

    // Cards were found but every single one failed to parse into a valid
    // Gig — a real parsing break, same convention as builtin.ts.
    if (gigs.length === 0) {
      throw new Error(`gofractional: found ${cards.length} job card(s) but could not parse any of them`);
    }

    return gigs;
  },
};

registerSource(gofractionalSource);
