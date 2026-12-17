import { z } from "zod";
import type { Page } from "playwright";
import { withBrowserSession } from "../auth/browser-session.js";
import { sessionBackendFrom } from "../auth/session-backend.js";
import type { Gig, SourceConfig } from "../types.js";
import { boardSearchUrls } from "./job-boards.js";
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
 * LIVE CHECK, 2026-12-14, signed in: `/recommended` and
 * `/search?keywords=...` list the cards read below (`/jobs/matches` is a 404
 * now, and `/search` without a session redirects to the login page). A card
 * the extractor cannot read is dropped and zero cards throws, so drift shows
 * up as a scan error, never as a silent empty result.
 */

import {
  canonicalLaddersUrl,
  isLaddersHost,
  laddersJobId,
  laddersRemote,
  LADDERS_ORIGIN,
  parseLaddersPay,
} from "./ladders-parse.js";

export {
  canonicalLaddersUrl,
  isLaddersAlertEmail,
  laddersEmailKind,
  laddersJobId,
  laddersRemote,
  LADDERS_CLOSED_TEXT,
  LADDERS_ORIGIN,
  parseLaddersAlertEmail,
  parseLaddersPay,
  unwrapLaddersUrl,
  type LaddersEmailKind,
} from "./ladders-parse.js";
const MATCHES_URL = `${LADDERS_ORIGIN}/recommended`;
const SEARCH_URL = `${LADDERS_ORIGIN}/search`;
const ALLOWED_ORIGINS = SOURCE_ORIGINS["ladders"]!;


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
 * not match that path and are never read as listings. Declares no named
 * helper functions: the runtime's keepNames build wraps those in a helper
 * the page does not have (see match-board.ts).
 */
const extractor = pageExtractor((doc): LaddersRawCard[] => {
  const pathOf = new Map<Element, string>();
  for (const anchor of doc.querySelectorAll("a[href]")) {
    try {
      const url = new URL(anchor.getAttribute("href") ?? "", "https://www.theladders.com");
      if (url.hostname !== "theladders.com" && !url.hostname.endsWith(".theladders.com")) continue;
      if (/^\/job\/[^/?#]*_\d{4,}\/?$/.test(url.pathname)) pathOf.set(anchor, url.pathname.replace(/\/$/, ""));
    } catch {
      // Not a URL: not a listing link.
    }
  }
  const seen = new Set<string>();
  const cards: LaddersRawCard[] = [];
  for (const [anchor, path] of pathOf) {
    if (seen.has(path)) continue;
    let card: Element = anchor;
    for (let i = 0; i < 10 && card.parentElement; i++) {
      const parent: Element = card.parentElement;
      if ([...parent.querySelectorAll("a[href]")].some((other) => pathOf.has(other) && pathOf.get(other) !== path)) break;
      card = parent;
      if (card.matches("article, li, [data-job-id], .job-card, [class*='jobCard__']")) break;
    }
    // Company before the logo and the row that wraps company, pay and place, whose class names also say "company".
    const [title, company, pay, location, workplace] = [
      ["h2, h3, h4, [class*='title']"],
      ["[class*='jobCompany_']", "[class*='company']:not([class*='logo']):not([class*='Container']), [class*='employer']"],
      ["[class*='salary'], [class*='jobSalary'], [class*='pay'], [class*='compensation']"],
      ["[class*='location']"],
      ["[data-testid='remote-flag-badge'], [class*='remoteFlag']"],
    ].map((selectors) => selectors
      .map((selector) => (card.querySelector(selector)?.textContent ?? "").replace(/\s+/g, " ").trim())
      .find((value) => value.length > 0) ?? null);
    const name = title || (anchor.textContent ?? "").replace(/\s+/g, " ").trim();
    if (!name) continue;
    seen.add(path);
    const cardText = card.textContent ?? "";
    const payMatch = /\$\s?\d[\d,.]*\s?[kKmM]?(?:\s?\+)?(?:\s*(?:-|–|—|to)\s*\$\s?\d[\d,.]*\s?[kKmM]?)?(?:\s*(?:\/|per)\s*(?:hr|hour|yr|year))?/.exec(cardText);
    cards.push({
      href: path,
      title: name,
      company: company ?? null,
      pay: pay ?? (payMatch ? payMatch[0] : null),
      location: [workplace, location].filter(Boolean).join(", ") || null,
      closed: /\b(?:no longer accepting applications|not currently accepting applications|this job (?:is|has) (?:closed|expired)|job (?:is )?closed|position (?:has been )?filled)\b/i.test(cardText),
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
        for (const [index, url] of [...new Set([MATCHES_URL, SEARCH_URL, ...boardSearchUrls(cfg, "theladders.com")])].entries()) {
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
