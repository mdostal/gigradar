import { z } from "zod";
import type { Page } from "playwright";
import { withBrowserSession } from "../auth/browser-session.js";
import { sessionBackendFrom } from "../auth/session-backend.js";
import { resolveJobUrl } from "../apply/job-url.js";
import { cdpUrlFrom } from "../trackers/extract.js";
import type { Gig, SourceConfig } from "../types.js";
import { laddersRemote, parseLaddersPay } from "./ladders-parse.js";
import { checkedBoardExtractor } from "./page-extractor.js";
import type { Source } from "./source.js";

/**
 * Aggregator boards that rank every job against a resume and preferences
 * stored on the board itself (TalentHop, Jobgether; PANT-1961).
 *
 * Such a board is only as good as its own setup: with no resume, or with
 * preferences that say "entry level, on-site, part-time", its matches page
 * fills with unrelated roles and gives the roles that fit a low score. The
 * listings themselves mostly link out to the employer's own applicant
 * tracking system (ATS), which is where the application really happens.
 *
 * So a match board here is three things:
 *
 * - a source whose browser extractor reads the signed-in matches page:
 *   title, employer, pay, remote/location, the board's match score
 *   (`Gig.boardMatchScore`, shown beside gigradar's own score, never fed to
 *   the gate) and the employer ATS link (`Gig.applyUrl`, unwrapped from the
 *   board's out-link when the link carries it). The store merges the gig
 *   with the same ATS job from any other source, and the apply queue opens
 *   the ATS URL with that ATS's driver (`applyTargetUrl()`), not the board;
 * - a preferences extractor that reads the board's own settings page;
 * - a setup check (`checkMatchBoardSetup()`) comparing those settings and
 *   the scores on the matches page with the user's config, listing the
 *   exact settings to change.
 *
 * Each board is plain data (`MatchBoardSpec`): adding one is a spec and a
 * `registerSource()` call, no change to the extractor or the check.
 */
export interface MatchBoardSpec {
  /** Source id, e.g. "talenthop". */
  id: string;
  label: string;
  /** e.g. "https://jobgether.com". Card links are resolved against it. */
  origin: string;
  /** Bare domains the browser may hold cookies for (subdomains match). */
  allowedOrigins: readonly string[];
  /** The signed-in matches page(s). `settings.pageUrls` overrides them per install. */
  matchesUrls: readonly string[];
  /** The board's resume and preferences page(s). `settings.preferencesUrls` overrides them. */
  preferencesUrls: readonly string[];
  /** Regex source a listing link's path must match; group 1 is the board's listing id. */
  listingPath: string;
}

/** Raw, flat data read from one card on a matches page. */
export interface MatchBoardRawCard {
  /** Site-relative listing path, e.g. "/offer/66f0c0ffee-staff-engineer". */
  href: string;
  title: string;
  company: string | null;
  pay: string | null;
  location: string | null;
  /** The board's match score as shown ("92%", "92% match", "Match 4.6/5"). */
  score: string | null;
  /** The card's out-link (absolute): an ATS URL, or a board redirect that may wrap one. */
  applyHref: string | null;
  closed: boolean;
}

/**
 * Reads every job card on a matches page. Runs inside the live page and on
 * saved HTML (page-extractor.ts), so it declares no named helper
 * functions: the runtime's keepNames build wraps those in a helper the page
 * does not have (see trackers/ats-portals.ts).
 *
 * A card is the smallest element around a listing link that holds no other
 * listing link. Its out-link is a link to another host, or a link whose
 * text says "apply"; the board's own listing link never counts.
 *
 * NOT LIVE-VERIFIED: no TalentHop or Jobgether account was available while
 * this was built. The markup read here is generic (headings, `class*=`
 * hints, `data-*` attributes, "% match" text) and was written against
 * anonymised, invented fixtures (src/lib/sources/__tests__/fixtures/
 * talenthop-*.html, jobgether-*.html). A card it cannot read is dropped and
 * zero cards throws, so drift shows up as a scan error, never a silent
 * empty result.
 */
function extractMatchCards(doc: Document, spec: { origin: string; listingPath: string }): MatchBoardRawCard[] {
  const listing = new RegExp(spec.listingPath, "i");
  const boardHost = new URL(spec.origin).hostname.replace(/^www\./, "");
  const cards: MatchBoardRawCard[] = [];
  const seen = new Set<string>();
  const anchors = [...doc.querySelectorAll("a[href]")];
  const listingPathOf = new Map<Element, string>();
  for (const anchor of anchors) {
    try {
      const url = new URL(anchor.getAttribute("href") ?? "", spec.origin);
      const host = url.hostname.replace(/^www\./, "");
      if ((host === boardHost || host.endsWith(`.${boardHost}`)) && listing.test(url.pathname)) {
        listingPathOf.set(anchor, url.pathname.replace(/\/$/, ""));
      }
    } catch {
      // Not a URL: not a listing link.
    }
  }
  for (const [anchor, path] of listingPathOf) {
    if (seen.has(path)) continue;
    let card: Element = anchor;
    for (let i = 0; i < 10 && card.parentElement; i++) {
      const parent: Element = card.parentElement;
      if ([...parent.querySelectorAll("a[href]")].some((other) => listingPathOf.has(other) && listingPathOf.get(other) !== path)) break;
      card = parent;
      if (card.matches("article, li, [data-job-id], [data-offer-id], [class*='job-card'], [class*='offer-card'], [class*='match-card']")) break;
    }
    const title = (card.querySelector("h2, h3, h4, [class*='title'], [data-field='title']")?.textContent ?? anchor.textContent ?? "")
      .replace(/\s+/g, " ").trim();
    if (!title) continue;
    seen.add(path);
    const cardText = (card.textContent ?? "").replace(/\s+/g, " ").trim();
    const company = (card.querySelector("[class*='company'], [class*='employer'], [data-field='company']")?.textContent ?? "")
      .replace(/\s+/g, " ").trim();
    const payEl = card.querySelector("[class*='salary'], [class*='pay'], [class*='compensation'], [data-field='pay']");
    const payMatch = /\$\s?\d[\d,.]*\s?[kKmM]?(?:\s?\+)?(?:\s*(?:-|–|to)\s*\$\s?\d[\d,.]*\s?[kKmM]?)?(?:\s*(?:\/|per)\s*(?:hr|hour|yr|year|month|mo))?/.exec(cardText);
    const location = (card.querySelector("[class*='location'], [class*='work-mode'], [class*='workplace'], [data-field='location']")?.textContent ?? "")
      .replace(/\s+/g, " ").trim();
    const scoreEl = card.querySelector("[data-match-score], [data-score], [class*='match-score'], [class*='matchScore'], [class*='score']");
    const scoreAttr = scoreEl?.getAttribute("data-match-score") ?? scoreEl?.getAttribute("data-score") ?? null;
    const scoreText = (scoreEl?.textContent ?? "").replace(/\s+/g, " ").trim();
    const scoreInText = /(\d{1,3}(?:\.\d+)?)\s*%\s*(?:match|fit)/i.exec(cardText)?.[0]
      ?? /(?:match|fit)(?:\s*score)?\s*:?\s*(\d{1,3}(?:\.\d+)?\s*(?:%|\/\s*\d+)?)/i.exec(cardText)?.[0]
      ?? null;
    let applyHref: string | null = null;
    for (const link of card.querySelectorAll("a[href]")) {
      if (link === anchor || listingPathOf.has(link)) continue;
      let url: URL;
      try {
        url = new URL(link.getAttribute("href") ?? "", spec.origin);
      } catch {
        continue;
      }
      if (url.protocol !== "https:" && url.protocol !== "http:") continue;
      const host = url.hostname.replace(/^www\./, "");
      const offBoard = host !== boardHost && !host.endsWith(`.${boardHost}`);
      const saysApply = /\bapply\b/i.test(link.textContent ?? "") || /\/apply\b|\/redirect\b|\/out\b/i.test(url.pathname);
      if (saysApply || (offBoard && applyHref === null)) {
        applyHref = url.href;
        if (saysApply) break;
      }
    }
    cards.push({
      href: path,
      title,
      company: company || null,
      pay: (payEl?.textContent ?? "").replace(/\s+/g, " ").trim() || (payMatch ? payMatch[0] : null),
      location: location || null,
      score: scoreAttr || scoreText || scoreInText,
      applyHref,
      closed: /\b(?:no longer accepting applications|this (?:job|offer) (?:is|has) (?:closed|expired)|(?:job|offer) (?:is )?closed|position (?:has been )?filled)\b/i.test(cardText),
    });
  }
  return cards;
}

const cardSchema = z.object({
  href: z.string().min(1).max(2000),
  title: z.string().trim().min(1).max(500),
  company: z.string().max(500).nullable(),
  pay: z.string().max(500).nullable(),
  location: z.string().max(500).nullable(),
  score: z.string().max(200).nullable(),
  applyHref: z.string().max(4000).nullable(),
  closed: z.boolean(),
});

/**
 * A shown match score as 0-100: "92%", "92% match", "Match: 87", "4.6/5"
 * (scaled), "0.92" (a fraction). Undefined when it is not a score.
 */
export function parseBoardMatchScore(text: string | null | undefined): number | undefined {
  if (!text) return undefined;
  const m = /(\d{1,3}(?:\.\d+)?)\s*(%|\/\s*(\d{1,3}))?/.exec(text);
  if (!m) return undefined;
  let value = Number(m[1]);
  if (m[3] !== undefined) {
    const of = Number(m[3]);
    if (!(of > 0)) return undefined;
    value = (value / of) * 100;
  } else if (m[2] === undefined && value <= 1 && m[1]!.includes(".")) {
    value *= 100;
  }
  if (!Number.isFinite(value) || value < 0 || value > 100) return undefined;
  return Math.round(value * 10) / 10;
}

/**
 * The employer ATS URL a card's out-link leads to, unwrapped from a board
 * redirect when the redirect carries it. A redirect whose target is opaque
 * is kept as it is: it is still the listing's off-site apply link, and
 * apply-time checks resolve it again.
 */
export function employerApplyUrl(applyHref: string | null | undefined): string | undefined {
  if (!applyHref) return undefined;
  const resolved = resolveJobUrl(applyHref);
  if (!resolved) return undefined;
  return resolved.ats?.url ?? applyHref;
}

function toGig(spec: MatchBoardSpec, card: z.infer<typeof cardSchema>): Gig | null {
  const listingId = new RegExp(spec.listingPath, "i").exec(card.href)?.[1];
  if (!listingId) return null;
  const gig: Gig = {
    sourceId: spec.id,
    externalId: listingId.toLowerCase(),
    title: card.title,
    url: `${spec.origin}${card.href}`,
    raw: card,
  };
  if (card.company) gig.company = card.company;
  const rate = parseLaddersPay(card.pay);
  if (rate) gig.rate = rate;
  const remote = laddersRemote(card.location);
  if (remote !== undefined) gig.remote = remote;
  const score = parseBoardMatchScore(card.score);
  if (score !== undefined) gig.boardMatchScore = score;
  const applyUrl = employerApplyUrl(card.applyHref);
  if (applyUrl) gig.applyUrl = applyUrl;
  if (card.closed) gig.closed = true;
  return gig;
}

/** Validates untrusted card rows (from a page or a snapshot) and turns them into gigs, one per listing. */
export function normalizeMatchCards(spec: MatchBoardSpec, listings: unknown): Gig[] {
  const gigs = new Map<string, Gig>();
  for (const card of cardSchema.array().max(5000).parse(listings)) {
    const gig = toGig(spec, card);
    if (gig && !gigs.has(gig.externalId)) gigs.set(gig.externalId, gig);
  }
  return [...gigs.values()];
}

// ---------------------------------------------------------------------------
// The board's own resume and preferences page

/** One setting as the board shows it: its label and the value(s) chosen. */
export interface BoardSettingRow {
  field: string;
  value: string;
}

export interface BoardPreferencesRaw {
  settings: BoardSettingRow[];
  /** Text of the resume area, when the page has one. */
  resumeText: string | null;
  /** A file name (.pdf, .doc, .docx) shown in the resume area. */
  resumeFile: string | null;
}

/**
 * Reads the chosen value of every setting on a preferences page: checked
 * boxes and radios, selected options, filled inputs, and pressed or
 * selected chips, each under the label of its group (a fieldset legend, an
 * aria-label, a `<label for>`, a `data-preference` group, or the nearest
 * heading). Plus the resume area: its text and any file name in it. Same
 * no-named-helper rule as extractMatchCards(). Returns one row (the
 * page-extractor contract is a list).
 */
function extractBoardPreferences(doc: Document): BoardPreferencesRaw[] {
  const settings: BoardSettingRow[] = [];
  const controls = [...doc.querySelectorAll(
    "input, select, textarea, [role='option'][aria-selected='true'], [aria-pressed='true'], [class*='chip'][class*='selected'], [class*='tag'][class*='selected'], [data-selected='true']",
  )];
  for (const control of controls) {
    if (control.closest("[hidden], [aria-hidden='true'], nav, header, footer")) continue;
    const tag = control.tagName.toLowerCase();
    const type = (control.getAttribute("type") ?? "").toLowerCase();
    // Only inputs are skipped by type: a pressed chip is often a <button type="button">.
    if (tag === "input" && ["hidden", "submit", "button", "reset", "image", "file", "password", "search"].includes(type)) continue;
    const group = control.closest("fieldset, [data-preference], [role='group'], [role='listbox'], [class*='preference'], [class*='field']");
    let field = control.getAttribute("data-preference") ?? group?.getAttribute("data-preference") ?? "";
    if (!field) field = group?.querySelector("legend")?.textContent ?? "";
    if (!field) field = group?.getAttribute("aria-label") ?? "";
    if (!field && control.id) field = doc.querySelector(`label[for="${control.id}"]`)?.textContent ?? "";
    if (!field) field = control.getAttribute("aria-label") ?? control.getAttribute("name") ?? "";
    if (!field) {
      let node: Element | null = control;
      for (let i = 0; i < 6 && node && !field; i++) {
        let prev: Element | null = node.previousElementSibling;
        while (prev && !field) {
          if (/^(h[1-6]|legend|label)$/i.test(prev.tagName)) field = prev.textContent ?? "";
          prev = prev.previousElementSibling;
        }
        node = node.parentElement;
      }
    }
    field = field.replace(/\s+/g, " ").trim();
    if (!field) continue;
    const values: string[] = [];
    if (tag === "input" && (type === "checkbox" || type === "radio")) {
      const input = control as HTMLInputElement;
      if (!(input.checked || input.hasAttribute("checked"))) continue;
      const own = control.id ? doc.querySelector(`label[for="${control.id}"]`)?.textContent ?? "" : "";
      values.push(own || control.closest("label")?.textContent || control.getAttribute("value") || "");
    } else if (tag === "select") {
      for (const option of control.querySelectorAll("option")) {
        if ((option as HTMLOptionElement).selected || option.hasAttribute("selected")) values.push(option.textContent ?? "");
      }
    } else if (tag === "input" || tag === "textarea") {
      values.push((control as HTMLInputElement).value || control.getAttribute("value") || control.textContent || "");
    } else {
      values.push(control.textContent ?? "");
    }
    for (const value of values) {
      const clean = value.replace(/\s+/g, " ").trim();
      if (clean && clean !== field && !settings.some((row) => row.field === field && row.value === clean)) settings.push({ field, value: clean });
    }
  }
  const resumeArea = doc.querySelector("[data-resume], [class*='resume'], [id*='resume'], [class*='Resume'], [class*='cv-'], [id*='cv']");
  const resumeText = (resumeArea?.textContent ?? "").replace(/\s+/g, " ").trim();
  const fileMatch = /[\w][\w .()-]*\.(?:pdf|docx?|rtf|odt)\b/i.exec(resumeText);
  return [{ settings, resumeText: resumeText || null, resumeFile: fileMatch ? fileMatch[0].trim() : null }];
}

export const matchBoardPreferencesExtractor = checkedBoardExtractor(extractBoardPreferences);

const preferencesSchema = z.object({
  settings: z.array(z.object({ field: z.string().max(500), value: z.string().max(2000) })).max(2000),
  resumeText: z.string().max(20_000).nullable(),
  resumeFile: z.string().max(500).nullable(),
});

/** Validates untrusted preferences data from a page or a snapshot (one row, or the extractor's one-row list). */
export function parseBoardPreferences(raw: unknown): BoardPreferencesRaw {
  return preferencesSchema.parse(Array.isArray(raw) ? raw[0] : raw);
}

// ---------------------------------------------------------------------------
// The source

function stringList(value: unknown): string[] | undefined {
  return Array.isArray(value) && value.length > 0 && value.every((item) => typeof item === "string" && item.length > 0)
    ? value as string[]
    : undefined;
}

/** The matches pages for this install: `settings.pageUrls`, else the board's defaults. */
export function matchesUrlsFor(spec: MatchBoardSpec, cfg?: SourceConfig): readonly string[] {
  return stringList(cfg?.settings?.pageUrls) ?? spec.matchesUrls;
}

/** The preferences pages for this install: `settings.preferencesUrls`, else the board's defaults. */
export function preferencesUrlsFor(spec: MatchBoardSpec, cfg?: SourceConfig): readonly string[] {
  return stringList(cfg?.settings?.preferencesUrls) ?? spec.preferencesUrls;
}

function sameBoardHost(spec: MatchBoardSpec, href: string): boolean {
  const host = URL.parse(href)?.hostname.toLowerCase().replace(/^www\./, "");
  return host !== undefined && spec.allowedOrigins.some((origin) => host === origin || host.endsWith(`.${origin}`));
}

async function isSignedIn(spec: MatchBoardSpec, page: Page): Promise<boolean> {
  const url = URL.parse(page.url());
  if (!url || !sameBoardHost(spec, url.href) || /\/(?:login|log-in|sign-?in|signup|sign-?up|register|auth)\b/i.test(url.pathname)) return false;
  return (await page.locator('input[type="password"]').count()) === 0;
}

/** Reads pages in the user's attached browser (settings.cdpUrl) or a stored session, one extractor script per page. */
export async function readMatchBoardPages<T>(
  spec: MatchBoardSpec,
  cfg: SourceConfig,
  urls: readonly string[],
  script: string,
): Promise<T[]> {
  const cdpUrl = cdpUrlFrom(cfg);
  const sessionBackend = sessionBackendFrom(cfg);
  const sessionStatePath = typeof cfg.settings?.sessionStatePath === "string" && cfg.settings.sessionStatePath.length > 0
    ? cfg.settings.sessionStatePath
    : undefined;
  if (!cdpUrl && sessionBackend === "local" && !sessionStatePath) {
    throw new Error(
      `${spec.id}: source "${spec.id}" needs settings.cdpUrl (a signed-in browser) or settings.sessionStatePath (a storageState file) — ` +
        `the matches page is only shown when signed in. See docs/ARCHITECTURE.md "Aggregator boards with their own matching".`,
    );
  }
  const [first, ...rest] = urls;
  if (!first) return [];
  return withBrowserSession(
    {
      sourceId: spec.id,
      ...(cdpUrl ? { cdpUrl } : { storageStatePathSetting: sessionStatePath, sessionBackend }),
      allowedOrigins: [...spec.allowedOrigins],
      url: first,
      isAuthenticated: (page) => isSignedIn(spec, page),
      attended: false,
    },
    async (page) => {
      const results: T[] = [];
      for (const [index, url] of [first, ...rest].entries()) {
        if (index > 0) {
          const response = await page.goto(url, { waitUntil: "domcontentloaded", timeout: 15_000 });
          if (response && !response.ok()) throw new Error(`${spec.id}: page unavailable (HTTP ${response.status()})`);
        }
        await page.waitForLoadState("networkidle", { timeout: 10_000 }).catch(() => {});
        if (!(await isSignedIn(spec, page))) throw new Error(`${spec.id}: page unavailable or signed out`);
        results.push(await page.evaluate<T>(script));
      }
      return results;
    },
  );
}

export interface MatchBoard {
  spec: MatchBoardSpec;
  source: Source;
  /** Parse a saved matches page. */
  parseMatchesPage(html: string): Gig[];
  /** Parse a saved preferences page. */
  parsePreferencesPage(html: string): BoardPreferencesRaw;
}

/** Builds the Source for one match board. The caller registers it. */
export function defineMatchBoard(spec: MatchBoardSpec): MatchBoard {
  const extractor = checkedBoardExtractor(extractMatchCards, { origin: spec.origin, listingPath: spec.listingPath });
  const normalize = (listings: unknown) => normalizeMatchCards(spec, listings);
  const source: Source = {
    id: spec.id,
    label: spec.label,
    auth: "browser-session",
    // The application happens on the employer's ATS form, not the board.
    applicationFormat: "form-fields",
    // A matches page is a ranked slice: absence proves nothing.
    incremental: true,
    browserPreferred: true,
    pageExtractor: {
      ...extractor,
      pageUrls: spec.matchesUrls,
      allowedOrigins: spec.allowedOrigins,
      normalize,
    },
    async fetch(cfg: SourceConfig): Promise<Gig[]> {
      const urls = matchesUrlsFor(spec, cfg);
      const pages = await readMatchBoardPages<unknown[]>(spec, cfg, urls, extractor.script);
      const cards = pages.flat();
      if (cards.length === 0) {
        throw new Error(`${spec.id}: found 0 job cards at ${urls.join(" or ")} — the card markup this adapter expects may have changed, or the matches page is empty`);
      }
      const gigs = normalize(cards);
      if (gigs.length === 0) throw new Error(`${spec.id}: found ${cards.length} job card(s) but could not parse any of them`);
      return gigs;
    },
  };
  return {
    spec,
    source,
    parseMatchesPage: (html) => normalize(extractor.parse(html)),
    parsePreferencesPage: (html) => parseBoardPreferences(matchBoardPreferencesExtractor.parse(html)),
  };
}
