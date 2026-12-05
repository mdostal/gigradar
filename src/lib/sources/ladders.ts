import { z } from "zod";
import { parseHTML } from "linkedom";
import type { Page } from "playwright";
import { withBrowserSession } from "../auth/browser-session.js";
import { sessionBackendFrom } from "../auth/session-backend.js";
import type { Gig, SourceConfig } from "../types.js";
import { SOURCE_ORIGINS } from "./origins.js";
import { pageExtractor } from "./page-extractor.js";
import { registerSource, type Source } from "./source.js";

/**
 * Ladders (theladders.com), PANT-1960: the signed-in matches feed and job
 * search, Ladders' alert emails, and Ladders reposts on LinkedIn all
 * describe the same listings. Everything here keys a listing by its Ladders
 * job id, which store/listing-identity.ts reads as `ladders:<id>`, so the
 * three paths merge into one gig instead of three.
 *
 * NOT LIVE-VERIFIED: no Ladders session was available while this was
 * built. The job URL shape (`/job/<slug>_<digits>`), the page URLs and the
 * card markup the extractor reads are assumptions written against invented
 * fixtures (src/lib/sources/__tests__/fixtures/ladders-*.html). Confirm
 * them against a live page before relying on this source; a card the
 * extractor cannot read is dropped and zero cards throws, so drift shows up
 * as a scan error, never as a silent empty result.
 */

export const LADDERS_ORIGIN = "https://www.theladders.com";
const MATCHES_URL = `${LADDERS_ORIGIN}/jobs/matches`;
const SEARCH_URL = `${LADDERS_ORIGIN}/jobs/search-jobs`;
const ALLOWED_ORIGINS = SOURCE_ORIGINS["ladders"]!;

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

function isLaddersHost(hostname: string): boolean {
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

const MONEY = String.raw`\$\s?(\d[\d,]*(?:\.\d+)?)\s?([kKmM])?`;
const PAY_RE = new RegExp(`${MONEY}(?:\\s?\\+)?(?:\\s*(?:-|–|—|to)\\s*${MONEY})?(?:\\s*(?:/|per|an?)\\s*(hr|hour|yr|year|annum|month|mo))?`, "i");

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
  const max = amount(m[3], m[4] ?? (m[3] !== undefined ? m[2] : undefined));
  const unitText = m[5]?.toLowerCase();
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

export interface LaddersRawCard {
  href: string;
  title: string;
  company: string | null;
  pay: string | null;
  location: string | null;
  closed: boolean;
}

/**
 * Reads every job card on a Ladders matches or search page. A card is the
 * smallest element around a `/job/<slug>_<id>` link that holds no other
 * job link. Links to paid services (resume writing, "boost", discounts) do
 * not match that path and are never read as listings.
 */
const extractor = pageExtractor((doc): LaddersRawCard[] => {
  const JOB_PATH = /^\/job\/[^/?#]*_\d{4,}\/?$/;
  const pathOf = (anchor: Element): string | undefined => {
    const href = anchor.getAttribute("href") ?? "";
    try {
      const url = new URL(href, "https://www.theladders.com");
      if (url.hostname !== "theladders.com" && !url.hostname.endsWith(".theladders.com")) return undefined;
      return JOB_PATH.test(url.pathname) ? url.pathname.replace(/\/$/, "") : undefined;
    } catch {
      return undefined;
    }
  };
  const text = (el: Element | null | undefined): string | null => {
    const value = (el?.textContent ?? "").replace(/\s+/g, " ").trim();
    return value.length > 0 ? value : null;
  };
  const seen = new Set<string>();
  const cards: LaddersRawCard[] = [];
  for (const anchor of doc.querySelectorAll("a[href]")) {
    const path = pathOf(anchor);
    if (!path || seen.has(path)) continue;
    let card: Element = anchor;
    for (let i = 0; i < 10 && card.parentElement; i++) {
      const parent: Element = card.parentElement;
      if ([...parent.querySelectorAll("a[href]")].some((other) => { const p = pathOf(other); return p !== undefined && p !== path; })) break;
      card = parent;
      if (card.matches("article, li, [data-job-id], [class*='job-card']")) break;
    }
    const title = text(card.querySelector("h2, h3, h4, [class*='title']")) ?? text(anchor);
    if (!title) continue;
    seen.add(path);
    const payEl = card.querySelector("[class*='salary'], [class*='pay'], [class*='compensation']");
    const payMatch = /\$\s?\d[\d,.]*\s?[kKmM]?(?:\s?\+)?(?:\s*(?:-|–|to)\s*\$\s?\d[\d,.]*\s?[kKmM]?)?(?:\s*(?:\/|per)\s*(?:hr|hour|yr|year))?/.exec(card.textContent ?? "");
    cards.push({
      href: path,
      title,
      company: text(card.querySelector("[class*='company'], [class*='employer']")),
      pay: text(payEl) ?? (payMatch ? payMatch[0] : null),
      location: text(card.querySelector("[class*='location']")),
      closed: /\b(?:no longer accepting applications|not currently accepting applications|this job (?:is|has) (?:closed|expired)|job (?:is )?closed|position (?:has been )?filled)\b/i.test(card.textContent ?? ""),
    });
  }
  return cards;
});

const cardSchema = z.object({
  href: z.string().regex(/^\/job\/[^/?#]*_\d{4,}$/),
  title: z.string().trim().min(1).max(500),
  company: z.string().max(500).nullable(),
  pay: z.string().max(500).nullable(),
  location: z.string().max(500).nullable(),
  closed: z.boolean(),
});

function toGig(card: LaddersRawCard): Gig | null {
  const url = canonicalLaddersUrl(`${LADDERS_ORIGIN}${card.href}`);
  const jobId = url ? laddersJobId(url) : undefined;
  if (!url || !jobId) return null;
  const gig: Gig = { sourceId: "ladders", externalId: jobId, title: card.title, url, raw: card };
  if (card.company) gig.company = card.company;
  const rate = parseLaddersPay(card.pay);
  if (rate) gig.rate = rate;
  const remote = laddersRemote(card.location);
  if (remote !== undefined) gig.remote = remote;
  if (card.closed) gig.closed = true;
  return gig;
}

export function normalizeLaddersCards(listings: unknown): Gig[] {
  const gigs = new Map<string, Gig>();
  for (const card of cardSchema.array().max(5000).parse(listings)) {
    const gig = toGig(card);
    if (gig && !gigs.has(gig.externalId)) gigs.set(gig.externalId, gig);
  }
  return [...gigs.values()];
}

/** Parse a saved Ladders matches or search page. */
export function parseLaddersPage(html: string): Gig[] {
  return normalizeLaddersCards(extractor.parse(html));
}

export async function isAuthenticatedLadders(page: Page): Promise<boolean> {
  const url = URL.parse(page.url());
  if (!url || !isLaddersHost(url.hostname) || /\/(?:login|sign-?in|register)\b/i.test(url.pathname)) return false;
  return (await page.locator('input[type="password"]').count()) === 0;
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

// ---------------------------------------------------------------------------
// The source

function sessionStatePathFrom(cfg: SourceConfig): string | undefined {
  const configured = cfg.settings?.sessionStatePath;
  return typeof configured === "string" && configured.length > 0 ? configured : undefined;
}

export const laddersSource: Source = {
  id: "ladders",
  label: "Ladders",
  auth: "browser-session",
  applicationFormat: "form-fields",
  // The matches feed and search are pages of a larger set: absence proves
  // nothing. A card in Ladders' closed state is a positive signal instead
  // (Gig.closed), which recordScan applies even to an incremental source.
  incremental: true,
  browserPreferred: true,
  pageExtractor: {
    ...extractor,
    pageUrls: [MATCHES_URL, SEARCH_URL],
    allowedOrigins: ALLOWED_ORIGINS,
    normalize: normalizeLaddersCards,
  },
  async fetch(cfg: SourceConfig): Promise<Gig[]> {
    const sessionBackend = sessionBackendFrom(cfg);
    const sessionStatePath = sessionBackend === "local" ? sessionStatePathFrom(cfg) : undefined;
    if (sessionBackend === "local" && !sessionStatePath) {
      throw new Error('ladders: source "ladders" needs settings.sessionStatePath (a storageState file) or a portunus session backend — see docs/ARCHITECTURE.md "Ladders".');
    }
    const cards = await withBrowserSession(
      {
        sourceId: "ladders",
        storageStatePathSetting: sessionStatePath,
        sessionBackend,
        allowedOrigins: [...ALLOWED_ORIGINS],
        url: MATCHES_URL,
        isAuthenticated: isAuthenticatedLadders,
        attended: false,
      },
      async (page) => {
        const all: unknown[] = [];
        for (const [index, url] of [MATCHES_URL, SEARCH_URL].entries()) {
          if (index > 0) await page.goto(url, { waitUntil: "domcontentloaded", timeout: 10_000 });
          if (!isLaddersHost(new URL(page.url()).hostname)) throw new Error(`ladders: unexpected redirect away from ${url}`);
          all.push(...await page.evaluate<unknown[]>(extractor.script));
        }
        return all;
      },
    );
    if (cards.length === 0) {
      throw new Error(`ladders: found 0 job cards at ${MATCHES_URL} or ${SEARCH_URL} — the card markup this adapter expects may have changed`);
    }
    return normalizeLaddersCards(cards);
  },
};

registerSource(laddersSource);
