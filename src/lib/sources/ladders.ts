import { z } from "zod";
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
const MATCHES_URL = `${LADDERS_ORIGIN}/jobs/matches`;
const SEARCH_URL = `${LADDERS_ORIGIN}/jobs/search-jobs`;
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
