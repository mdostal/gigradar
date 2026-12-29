// `local-openings`: openings from local employers' own careers pages
// (PANT-3982, universal-work-modes epic). The Local / in-person focus preset
// turns it on; its gigs sit in the normal gig list.
//
// Settings (on the source's config entry; the owner's list, never core's):
//
//   { "pages": [ { "url": "https://<employer>/careers",
//                  "category": "hospitality" | "retail" | "trades" | "clinic" | "school" | "small-business",
//                  "askFor": "the kitchen manager" } ] }
//
// or, as the config UI's settings editor saves it, a string with one page
// per line: `https://<employer>/careers | hospitality | the kitchen manager`.
//
// For each page the `employer-page` adapter reads robots.txt first and
// fetches the page only when it allows gigradar; then it reads the
// schema.org JobPosting data the page publishes (local-openings/job-posting.ts).
// Postings with a page of their own become gigs; the rest, pages without
// posting data and pages robots.txt closes go to the "check this" list
// (store/local-leads.ts), never into gigs.
//
// Distance: the source keeps every opening a page states. The gate's
// `distance` rule (matching/gate.ts) compares each gig's stated coordinates
// with the owner's home base and `Needs.radiusMiles`, and gives the reason
// ("12 mi from <town> (<place>), limit 25 mi").
//
// NOT LIVE-VERIFIED against any real employer: the tests use invented pages.
import type { Source } from "./source.js";
import { PartialSourceFetchError, registerSource } from "./source.js";
import type { Gig, SourceConfig } from "../types.js";
import { localAdapter } from "../local-openings/adapters.js";
import { isLocalCategory, type LocalCategory } from "../local-openings/how-to-apply.js";
import { leadKey, parseLocalJobPage, LOCAL_OPENINGS_SOURCE_ID, type LocalLead } from "../local-openings/job-posting.js";
import { LOCAL_OPENINGS_USER_AGENT, robotsAllows } from "../local-openings/robots.js";
import { recordLocalLeads } from "../store/local-leads.js";

const TIMEOUT_MS = 15_000;
const MAX_PAGES = 50;
const MAX_BYTES = 3_000_000;

export interface LocalOpeningsPage {
  url: string;
  category?: LocalCategory;
  askFor?: string;
}

/**
 * `settings.pages` as the config UI saves it, a string: a JSON array, or one
 * page per line as `url | category | ask for` (category and ask-for optional).
 */
function pagesFromText(text: string): unknown[] {
  try {
    const parsed: unknown = JSON.parse(text);
    if (Array.isArray(parsed)) return parsed;
  } catch { /* not JSON: one page per line */ }
  return text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean).map((line) => {
    const [url, category, askFor] = line.split("|").map((part) => part.trim());
    return { url, category, askFor };
  });
}

/** The owner's page list from the source settings. Entries without an http(s) URL are dropped. */
export function localOpeningsPages(cfg: SourceConfig): LocalOpeningsPage[] {
  const setting = cfg.settings?.pages;
  const raw = typeof setting === "string" ? pagesFromText(setting) : setting;
  if (!Array.isArray(raw)) return [];
  const pages: LocalOpeningsPage[] = [];
  for (const entry of raw) {
    const e = typeof entry === "string" ? { url: entry } : entry && typeof entry === "object" ? entry as Record<string, unknown> : null;
    if (!e || typeof e.url !== "string") continue;
    let url: URL;
    try {
      url = new URL(e.url.trim());
    } catch {
      continue;
    }
    if (url.protocol !== "https:" && url.protocol !== "http:") continue;
    pages.push({
      url: url.href,
      ...(isLocalCategory(e.category) && { category: e.category }),
      ...(typeof e.askFor === "string" && e.askFor.trim() && { askFor: e.askFor.trim() }),
    });
  }
  return pages.slice(0, MAX_PAGES);
}

export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

async function readText(fetchImpl: FetchLike, url: string, accept: string): Promise<{ status: number; text: string }> {
  const res = await fetchImpl(url, {
    headers: { accept, "user-agent": `${LOCAL_OPENINGS_USER_AGENT} (open-source job tracker)` },
    redirect: "follow",
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const text = (await res.text()).slice(0, MAX_BYTES);
  return { status: res.status, text };
}

export interface PageOutcome {
  openings: Gig[];
  leads: LocalLead[];
}

/** Reads one owner-listed employer page: robots.txt, then the page. Throws when the page cannot be read. */
export async function readEmployerPage(page: LocalOpeningsPage, fetchImpl: FetchLike, now = new Date()): Promise<PageOutcome> {
  const adapter = localAdapter("employer-page");
  const robotsUrl = new URL("/robots.txt", page.url).href;
  const robots = await readText(fetchImpl, robotsUrl, "text/plain");
  // RFC 9309: 4xx means no rules; 5xx or no answer means treat the site as closed.
  if (robots.status >= 500) throw new Error(`${robotsUrl} answered ${robots.status}; not reading ${page.url} until robots.txt can be read`);
  const rules = robots.status >= 400 ? "" : robots.text;
  const day = now.toISOString().slice(0, 10);
  if (!robotsAllows(rules, page.url)) {
    const host = new URL(page.url).host;
    return {
      openings: [],
      leads: [{
        key: leadKey(page.url, "robots"),
        title: `Careers page at ${host}`,
        company: null,
        pageUrl: page.url,
        reason: `robots.txt (read ${day}) does not let gigradar read this page. Open it in your own tab and hand it over with read_local_openings_page.`,
        adapter: adapter.id,
        category: page.category ?? null,
        address: null,
      }],
    };
  }
  const terms = robots.status >= 400
    ? `${robotsUrl} answered ${robots.status} (no rules) on ${day}; page read once`
    : `${robotsUrl} allows ${new URL(page.url).pathname} for ${LOCAL_OPENINGS_USER_AGENT} (read ${day})`;
  const res = await readText(fetchImpl, page.url, "text/html");
  if (res.status >= 400) throw new Error(`${page.url} answered ${res.status}`);
  const parsed = parseLocalJobPage(res.text, page.url, { category: page.category, askFor: page.askFor, adapter: adapter.id, terms, now });
  if (!parsed.openings.length && !parsed.leads.length) {
    parsed.leads.push({
      key: leadKey(page.url, "no-posting-data"),
      title: `Careers page at ${new URL(page.url).host}`,
      company: null,
      pageUrl: page.url,
      reason: "The page publishes no job posting data gigradar can read. Open it and check for openings by hand.",
      adapter: adapter.id,
      category: page.category ?? null,
      address: null,
    });
  }
  return parsed;
}

export function createLocalOpeningsSource(deps: { fetch?: FetchLike; recordLeads?: (leads: LocalLead[]) => void } = {}): Source {
  return {
    id: LOCAL_OPENINGS_SOURCE_ID,
    label: "Local openings",
    auth: "none",
    async fetch(cfg) {
      const pages = localOpeningsPages(cfg);
      if (!pages.length) {
        throw new Error("local-openings has no employer pages: add settings.pages ([{ url, category }]) for the local employers you want read");
      }
      const fetchImpl = deps.fetch ?? ((url, init) => fetch(url, init));
      const recordLeads = deps.recordLeads ?? ((leads) => { recordLocalLeads(leads); });
      const gigs: Gig[] = [];
      const leads: LocalLead[] = [];
      const failures: string[] = [];
      for (const page of pages) {
        try {
          const outcome = await readEmployerPage(page, fetchImpl);
          gigs.push(...outcome.openings);
          leads.push(...outcome.leads);
        } catch (err) {
          failures.push(`${page.url}: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
      if (leads.length) recordLeads(leads);
      if (failures.length === pages.length) throw new Error(`local-openings read no page: ${failures.join("; ")}`);
      if (failures.length) throw new PartialSourceFetchError(`local-openings read ${pages.length - failures.length} of ${pages.length} pages: ${failures.join("; ")}`, gigs);
      return gigs;
    },
  };
}

export const localOpeningsSource = createLocalOpeningsSource();
registerSource(localOpeningsSource);
