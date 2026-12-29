import type { Source } from "./source.js";
import type { Gig, SourceConfig } from "../types.js";
import { PartialSourceFetchError, registerSource } from "./source.js";
import { listGigs } from "../store/index.js";
import type { StoredGig } from "../store/index.js";

/**
 * Axial Search (axialsearch.com) — a public, no-login executive-search
 * jobs board specializing in AI-transformation leadership hires (both
 * traditional full-time roles and fractional/part-time engagements).
 * Owner's own direction (2026-09-08): "add axial search to the job
 * board, this seems another solid fractional finder."
 *
 * Live-verified: a plain `curl` with no special headers/User-Agent
 * returns the exact same server-rendered HTML as a browser session — no
 * client-side rendering step needed. `/jobs` (this adapter's target) is
 * NOT in `robots.txt`'s `Disallow` list (only `/profile`, `/applications`,
 * `/onboarding`, `/auth/`, and `/api/` are — this is a Next.js app with
 * genuinely authenticated candidate-portal routes behind those paths, and
 * `/jobs` is explicitly public). `auth: "none"`: a bare `fetch()` with
 * only `{accept: "text/html"}`, matching this project's other `auth:
 * "none"` boards (fractionus.ts/fractionaljobs.ts/fractionalfinders.ts) —
 * no User-Agent spoofing.
 *
 * REAL, live-confirmed pagination: `/jobs?page=N` returns 10 real,
 * distinct listings per page (confirmed: page 1 and page 2 have zero
 * externalId overlap), and the first page with zero listings reliably
 * marks the end (confirmed live: a real 56-listing board across pages
 * 1-6, page 6 returning exactly the remaining 6, page 7 returning 0) — no
 * hardcoded page-count assumption, this adapter simply pages until an
 * empty page, capped defensively at `MAX_PAGES` in case pagination ever
 * breaks and starts looping.
 *
 * Parsed with targeted regexes over the raw HTML (no HTML-parsing
 * dependency exists in this repo), same accepted brittleness/throw-on-
 * unrecognized-shape convention as every other hand-written adapter here.
 *
 * The list card exposes NO company name (live-confirmed against every
 * real card fetched, again 2026-12-19) — Axial is a specialist search firm
 * posting on behalf of confidential end clients. A detail page's JobPosting
 * JSON-LD carries `hiringOrganization.name`, which on every listing checked
 * so far is just "Axial Search" itself (the recruiting firm, not the
 * employer). So the employer is read from that block when it names someone
 * other than Axial (`fetchDetailCompany()`, a bounded lazy detail fetch for
 * already-stored listings, same shape as fractionus.ts's), and otherwise
 * the gig says so explicitly with `UNDISCLOSED_CLIENT` rather than an empty
 * company (#533): per-employer caps, dedupe and the platform chart all key
 * on `company`, and every application to such a listing does go to Axial.
 * The list card also carries no remote/on-site indicator (only a
 * country-level location, e.g. "United States", "Canada") — left unset
 * rather than guessed.
 *
 * The card's own salary text distinguishes fractional from full-time
 * roles unambiguously and for free: "$140 – $590 per hour" (fractional,
 * hourly) vs "$210k – $380k" (full-time, annual, thousands) — no
 * detail-page fetch needed for `employmentType`/`rate`. The only detail
 * fetch is the company one above; there is no closed/filled signal on this
 * board's list card OR detail page to read.
 */

const SITE = "https://axialsearch.com";
const JOBS_PATH = "/jobs";

/** Defensive cap on how many pages this adapter will ever walk in one fetch() call — see file-level comment. Real board size at build time was 56 listings across 6 pages; this leaves ample headroom for real growth while still bounding a broken-pagination loop. */
const MAX_PAGES = 30;

/** The company of a listing whose employer Axial does not name — see file-level comment. */
export const UNDISCLOSED_CLIENT = "Undisclosed client (via Axial Search)";

/** At most this many detail pages are read per scan, this many at a time — same bounds as fractionus.ts. */
const MAX_DETAIL_FETCHES_PER_SCAN = 15;
const DETAIL_FETCH_CONCURRENCY = 3;

interface AxialSearchItem {
  /** The `/jobs/<slug>` path's slug, also this Gig's stable externalId. */
  externalId: string;
  url: string; // absolute per-listing url
  title: string;
  /** Country-level location text, e.g. "United States", "Canada". */
  location?: string;
  /** e.g. "$210k – $380k" (full-time, annual) or "$140 – $590 per hour" (fractional). */
  salaryText?: string;
  /** e.g. "Today" | "7 days ago" | "30+ days ago". */
  postedText?: string;
}

const LD_JSON_RE = /<script type="application\/ld\+json">([\s\S]*?)<\/script>/g;

/** Axial's own name as the hiring organization: the recruiter, not the employer. */
const isAxialItself = (name: string) => /^axial\s*search$/i.test(name.trim());

/**
 * The employer a detail page's JobPosting JSON-LD names, when it names one
 * other than Axial Search itself. `undefined` when it doesn't (the usual case
 * today) or when the page carries no readable JobPosting block.
 */
export function parseDetailCompany(html: string): string | undefined {
  for (const m of html.matchAll(LD_JSON_RE)) {
    let data: unknown;
    try {
      data = JSON.parse(m[1]!);
    } catch {
      continue;
    }
    for (const node of Array.isArray(data) ? data : [data]) {
      if (!node || typeof node !== "object" || (node as { "@type"?: unknown })["@type"] !== "JobPosting") continue;
      const org = (node as { hiringOrganization?: unknown }).hiringOrganization;
      const name = typeof org === "string" ? org : org && typeof org === "object" ? (org as { name?: unknown }).name : undefined;
      if (typeof name !== "string") continue;
      const company = decodeEntities(name).trim();
      if (company.length > 0 && !isAxialItself(company)) return company;
    }
  }
  return undefined;
}

/** Best-effort single detail-page read: any failure degrades to `undefined`, never blocks the list scan. Same as fractionus.ts's fetchDetail(). */
async function fetchDetailCompany(url: string): Promise<{ read: boolean; company?: string }> {
  try {
    const res = await fetch(url, { headers: { accept: "text/html" } });
    if (!res.ok) return { read: false };
    return { read: true, company: parseDetailCompany(await res.text()) };
  } catch {
    return { read: false };
  }
}

/**
 * Listings whose detail page was read and named no employer, so the budget is
 * not spent on the same pages every scan. Kept for the life of the process
 * (there is no stored per-gig "detail read" marker); a restart re-checks each
 * once.
 */
const knownUndisclosed = new Set<string>();

const hasRealCompany = (g: StoredGig | undefined): boolean => !!g?.company && g.company !== UNDISCLOSED_CLIENT;

/**
 * Detail pages are read only for listings already stored by an earlier scan
 * whose employer is still unknown and that the owner has not moved past; a
 * brand-new listing is read on its next scan. Bounded per scan.
 */
async function readDetailCompanies(items: AxialSearchItem[], stored: ReadonlyMap<string, StoredGig>): Promise<Map<string, string>> {
  const candidates = items
    .filter((item) => {
      const g = stored.get(item.externalId);
      if (!g || g.status === "archived" || g.status === "ignored") return false;
      return !hasRealCompany(g) && !knownUndisclosed.has(item.externalId);
    })
    .slice(0, MAX_DETAIL_FETCHES_PER_SCAN);
  const found = new Map<string, string>();
  for (let i = 0; i < candidates.length; i += DETAIL_FETCH_CONCURRENCY) {
    const batch = candidates.slice(i, i + DETAIL_FETCH_CONCURRENCY);
    const results = await Promise.all(batch.map((item) => fetchDetailCompany(item.url)));
    batch.forEach((item, idx) => {
      const r = results[idx]!;
      if (r.company) found.set(item.externalId, r.company);
      else if (r.read) knownUndisclosed.add(item.externalId);
    });
  }
  return found;
}

const NAMED_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  mdash: "—",
  ndash: "–",
};

/** Minimal HTML-entity decoder — same shape/duplication convention as this project's other adapters (see fractionus.ts's own doc comment on why each keeps its own small copy). */
function decodeEntities(s: string): string {
  return s
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex: string) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec: string) => String.fromCodePoint(parseInt(dec, 10)))
    .replace(/&(amp|lt|gt|quot|apos|nbsp|mdash|ndash);/g, (_, name: string) => NAMED_ENTITIES[name] ?? "");
}

/**
 * Splits one page's jobs-list HTML into one raw HTML chunk per job card,
 * using each card's own `<a class="jr" href="/jobs/...">` opening tag as
 * the boundary — same slice-to-next-marker-or-end approach as this
 * project's other adapters' `splitJobCards()`.
 */
function splitJobCards(html: string): string[] {
  const starts: number[] = [];
  const re = /<a class="jr" href="\/jobs\/[^"]+">/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html))) starts.push(m.index);
  return starts.map((start, i) => html.slice(start, starts[i + 1] ?? html.length));
}

const HREF_RE = /^<a class="jr" href="(\/jobs\/[^"]+)">/;
const TITLE_RE = /<h3 class="jr-title">([^<]*)<\/h3>/;
const LOCATION_RE = /<p class="jr-loc-wide">([^<]*)<\/p>/;
const SALARY_RE = /<div class="jr-salary">([^<]*)<\/div>/;
const POSTED_RE = /<div class="jr-posted">([^<]*)<\/div>/;

function parseCard(card: string): AxialSearchItem | null {
  const href = HREF_RE.exec(card)?.[1];
  const title = TITLE_RE.exec(card)?.[1];
  if (href === undefined || title === undefined || title.trim().length === 0) return null; // can't build a valid Gig without a url and a title

  const externalId = /^\/jobs\/([^/?#]+)/.exec(href)?.[1];
  if (!externalId) return null;

  const locationRaw = LOCATION_RE.exec(card)?.[1];
  const salaryRaw = SALARY_RE.exec(card)?.[1];
  const postedRaw = POSTED_RE.exec(card)?.[1];

  return {
    externalId,
    url: `${SITE}${decodeEntities(href)}`,
    title: decodeEntities(title).trim(),
    location: locationRaw ? decodeEntities(locationRaw).trim() : undefined,
    salaryText: salaryRaw ? decodeEntities(salaryRaw).trim() : undefined,
    postedText: postedRaw ? decodeEntities(postedRaw).trim() : undefined,
  };
}

// "$210k – $380k" (annual, thousands) or "$140 – $590 per hour" (hourly) —
// the only two real shapes observed across a live 56-listing sample. Uses
// an en dash ("–", U+2013), not a hyphen, matching the site's own real
// markup exactly.
const SALARY_RE_PARSE = /^\$([\d,]+)(k)?\s*–\s*\$([\d,]+)(k)?(?:\s*(per hour))?$/i;

/** Unrecognized text (a shape this adapter hasn't seen live) leaves rate unset rather than guessed. */
function toRate(salaryText: string | undefined): Gig["rate"] {
  if (!salaryText) return undefined;
  const m = SALARY_RE_PARSE.exec(salaryText);
  if (!m) return undefined;
  const scale = (k: string | undefined) => (k ? 1000 : 1);
  const min = Number(m[1]!.replace(/,/g, "")) * scale(m[2]);
  const max = Number(m[3]!.replace(/,/g, "")) * scale(m[4]);
  const unit = m[5] ? "hour" : "year";
  return { min, max, unit };
}

/** The same "per hour" suffix toRate() reads doubles as this board's own free, honest fractional-vs-full-time signal — see file-level comment. Unrecognized/missing salary text leaves this unset rather than guessed. */
function toEmploymentType(salaryText: string | undefined): Gig["employmentType"] {
  if (!salaryText) return undefined;
  const m = SALARY_RE_PARSE.exec(salaryText);
  if (!m) return undefined;
  return m[5] ? "fractional" : "full-time";
}

const RELATIVE_POSTED_RE = /^(?:(Today)|(\d+)\+?\s+Days?\s+Ago)$/i;

/**
 * Axial's list card never shows an absolute posted date, only a relative
 * string computed against whenever the page was rendered — "Today", "N
 * Days Ago", or "30+ Days Ago" (the trailing "+" is optional in the regex
 * so that last shape matches too, treated as exactly 30 days — a safe
 * lower bound, never guessed higher). Converts to an ISO date relative to
 * `now` (the real fetch time), same convention as builtin.ts's own
 * toPostedAt(). An unparseable string leaves postedAt unset (unknown).
 */
function toPostedAt(postedText: string | undefined, now: Date): string | undefined {
  if (!postedText) return undefined;
  const m = RELATIVE_POSTED_RE.exec(postedText.trim());
  if (!m) return undefined;

  const d = new Date(now.getTime());
  if (!m[1]) {
    d.setUTCDate(d.getUTCDate() - Number(m[2]));
  }
  return d.toISOString().slice(0, 10);
}

const TITLE_TAG_RE = /<title>([^<]*)<\/title>/i;
// Page 1 uses "AI Transformation Jobs | Axial Search"; page 2+ uses
// "AI Transformation Jobs — Page N | Axial Search".
const JOBS_PAGE_TITLE_RE = /^AI Transformation Jobs(?:\s+[—–-]\s+Page\s+\d+)?\s*\|\s*Axial Search$/;

function hasAxialJobsTitle(html: string): boolean {
  const m = TITLE_TAG_RE.exec(html);
  if (!m) return false;
  return JOBS_PAGE_TITLE_RE.test(decodeEntities(m[1]!).trim());
}

async function fetchJobsPage(page: number): Promise<string> {
  const url = page === 1 ? `${SITE}${JOBS_PATH}` : `${SITE}${JOBS_PATH}?page=${page}`;
  let res: Response;
  try {
    res = await fetch(url, { headers: { accept: "text/html" } });
  } catch (e) {
    throw new Error(`axialsearch: network error fetching ${url}: ${e instanceof Error ? e.message : String(e)}`);
  }
  if (!res.ok) {
    throw new Error(`axialsearch: fetch failed for ${url}: HTTP ${res.status} ${res.statusText}`);
  }
  const html = await res.text();
  // Sanity check this is really Axial's own jobs page and not, say, an
  // error/interstitial page — mirrors this project's other adapters' own
  // shape checks, against this site's own real page <title>.
  if (!hasAxialJobsTitle(html)) {
    throw new Error(`axialsearch: unexpected response shape from ${url} (jobs-page title not found)`);
  }
  return html;
}

function toGig(item: AxialSearchItem, now: Date, company: string): Gig {
  return {
    sourceId: "axialsearch",
    externalId: item.externalId,
    title: item.title,
    company,
    url: item.url,
    rate: toRate(item.salaryText),
    employmentType: toEmploymentType(item.salaryText),
    postedAt: toPostedAt(item.postedText, now),
    // item.location (country-level only, e.g. "United States") has no
    // dedicated Gig field to map to — carried here for debugging/future
    // use, same convention as every other adapter's own raw passthrough.
    raw: item,
  };
}

function dedupeItems(items: AxialSearchItem[]): AxialSearchItem[] {
  // Dedup by externalId across pages (defensive, mirrors this project's
  // other adapters even though live pagination showed zero overlap).
  const byId = new Map<string, AxialSearchItem>();
  for (const item of items) byId.set(item.externalId, item);
  return [...byId.values()];
}

/**
 * Company precedence: this scan's detail read, then a real employer stored by
 * an earlier scan (`upsertOne()` overwrites every column, so it is carried
 * forward here), then `UNDISCLOSED_CLIENT`.
 */
async function toGigs(items: AxialSearchItem[], now: Date): Promise<Gig[]> {
  const unique = dedupeItems(items);
  const stored = new Map(listGigs({ sourceId: "axialsearch" }).map((g) => [g.externalId, g]));
  const detail = await readDetailCompanies(unique, stored);
  return unique.map((item) => {
    const g = stored.get(item.externalId);
    const company = detail.get(item.externalId) ?? (hasRealCompany(g) ? g!.company! : UNDISCLOSED_CLIENT);
    return toGig(item, now, company);
  });
}

export const axialSearchSource: Source = {
  id: "axialsearch",
  label: "Axial Search",
  auth: "none",
  // No known application-format signal researched yet for this board (a
  // real per-listing detail-page apply flow would need to be checked
  // live) — left unset, falls through to the documented "cover-letter"
  // default rather than guessed.
  async fetch(_cfg: SourceConfig): Promise<Gig[]> {
    const now = new Date();
    const allItems: AxialSearchItem[] = [];

    for (let page = 1; page <= MAX_PAGES; page++) {
      let html: string;
      try {
        html = await fetchJobsPage(page);
      } catch (err) {
        if (allItems.length > 0) {
          const message = err instanceof Error ? err.message : String(err);
          throw new PartialSourceFetchError(message, await toGigs(allItems, now), { cause: err });
        }
        throw err;
      }

      const cards = splitJobCards(html);
      if (cards.length === 0) break; // real end-of-results signal — see file-level comment

      const items = cards.map(parseCard).filter((x): x is AxialSearchItem => x !== null);
      // This page had card markers but every single one failed to parse —
      // that's a real parsing break (markup drift), not a legitimately
      // empty page (an empty page has zero card markers, handled above).
      if (items.length === 0) {
        const message = `axialsearch: found ${cards.length} job card(s) on page ${page} but could not parse any of them`;
        if (allItems.length > 0) {
          throw new PartialSourceFetchError(message, await toGigs(allItems, now));
        }
        throw new Error(message);
      }
      allItems.push(...items);
    }

    return toGigs(allItems, now);
  },
};

registerSource(axialSearchSource);
