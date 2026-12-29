// Workday career sites (<tenant>.wdN.myworkdayjobs.com/<site>, or
// wdN.myworkdaysite.com/recruiting/<tenant>/<site>) as a source (#463). The page is a JavaScript app with nothing to read in its HTML, but
// it loads its openings from a public JSON endpoint ("CXS") on the same host
// that needs no sign-in: POST /wday/cxs/<tenant>/<site>/jobs. customLlmSource
// uses this for any custom source whose url is a Workday site, so such a
// board needs no browser, no LLM credential and no recipe.
import { z } from "zod";
import type { Gig } from "../types.js";
import { PartialSourceFetchError } from "./source.js";
import { VerificationChallengeError } from "./verification-challenge.js";

const MODULE_PREFIX = "gigradar workday-cxs";
const WORKDAY_HOST = /^([a-z0-9-]+)\.wd\d+\.myworkdayjobs\.com$/;
/** The shared-host form; its openings come from the same CXS endpoint (checked live 2026-12-18 on hpe/Jobsathpe: 1667 openings, paged). */
const WORKDAY_SITE_HOST = /^wd\d+\.myworkdaysite\.com$/;
const LOCALE = /^[a-z]{2}(?:-[a-z]{2})?$/i;
/** The endpoint refuses a larger page. */
const PAGE_SIZE = 20;
/** A site with more openings than this must be narrowed with the site's own filters. */
const MAX_OPENINGS = 1000;
const REQUEST_TIMEOUT_MS = 15_000;
/** Below runner.ts's SOURCE_FETCH_TIMEOUT_MS, so a slow board still hands over the pages it read. */
const BOARD_TIMEOUT_MS = 50_000;

export interface WorkdayBoard {
  origin: string;
  tenant: string;
  site: string;
  /** The site's own search box (`?q=`). */
  searchText: string;
  /** The site's own filters, as its URL carries them (`?timeType=<id>&locations=<id>`). */
  appliedFacets: Record<string, string[]>;
  /** What an opening's `externalPath` is appended to for its page; defaults to `<origin>/<site>`. */
  pageBase?: string;
}

/** The Workday career site a URL points at, or undefined for any other page. */
export function workdayBoardFromUrl(value: string): WorkdayBoard | undefined {
  const url = URL.parse(value);
  if (url?.protocol !== "https:") return undefined;
  const path = url.pathname.split("/").filter(Boolean);
  let tenant = WORKDAY_HOST.exec(url.hostname)?.[1];
  let site: string | undefined;
  let pageBase: string | undefined;
  if (tenant) {
    site = path[0] === "wday" ? (path[1] === "cxs" ? path[3] : undefined) : path.find((part, index) => index > 0 || !LOCALE.test(part));
  } else if (WORKDAY_SITE_HOST.test(url.hostname)) {
    // /[<locale>/]recruiting/<tenant>/<site>[/...] or /wday/cxs/<tenant>/<site>/...
    const rest = path[0] === "wday" && path[1] === "cxs" ? path.slice(1) : LOCALE.test(path[0] ?? "") ? path.slice(1) : path;
    if (rest[0] !== "recruiting" && rest[0] !== "cxs") return undefined;
    tenant = rest[1];
    site = rest[2];
    pageBase = `${url.origin}/recruiting/${tenant}/${site}`;
  }
  if (!tenant || !/^[\w-]+$/.test(tenant) || !site || !/^[\w-]+$/.test(site)) return undefined;
  const appliedFacets: Record<string, string[]> = {};
  for (const [name, id] of url.searchParams) {
    // A facet value is a Workday id (32 hex digits); anything else, such as utm_source, is not a filter.
    if (/^[0-9a-f]{32}$/i.test(id)) (appliedFacets[name] ??= []).push(id);
  }
  return { origin: url.origin, tenant, site, searchText: url.searchParams.get("q") ?? "", appliedFacets, ...(pageBase && { pageBase }) };
}

/** One opening as the endpoint lists it, and as the page extractor reads it from a signed-in browser (workday-source.ts). */
export const PostingSchema = z.object({
  title: z.string().nullish(),
  externalPath: z.string().nullish(),
  locationsText: z.string().nullish(),
  postedOn: z.string().nullish(),
  timeType: z.string().nullish(),
  remoteType: z.string().nullish(),
});
export type WorkdayPosting = z.infer<typeof PostingSchema>;
const PageSchema = z.object({
  total: z.number().int().min(0),
  jobPostings: z.array(PostingSchema),
});
type Posting = WorkdayPosting;

/** "Posted Today", "Posted Yesterday" and "Posted 3 Days Ago" as a date. "Posted 30+ Days Ago" names no day. */
function postedDate(postedOn: string, now: number): string | undefined {
  const days = /\btoday\b/i.test(postedOn) ? 0 : /\byesterday\b/i.test(postedOn) ? 1 : Number(/\b(\d+) days? ago\b/i.exec(postedOn)?.[1] ?? NaN);
  return Number.isNaN(days) ? undefined : new Date(now - days * 86_400_000).toISOString().slice(0, 10);
}

/** One opening, or undefined for a row with no title or page (Workday lists a few such placeholders). */
export function toGig(sourceId: string, board: WorkdayBoard, posting: Posting, now: number): Gig | undefined {
  const title = posting.title?.trim();
  const path = posting.externalPath;
  if (!title || !path || !/^\/[^/]/.test(path)) return undefined;
  const facts = [posting.timeType, posting.locationsText, posting.remoteType].map((fact) => fact?.trim()).filter(Boolean);
  const postedAt = posting.postedOn ? postedDate(posting.postedOn, now) : undefined;
  const location = posting.locationsText?.trim();
  return {
    sourceId,
    // The requisition id the page's address ends in: it stays the same when the title or location is edited.
    externalId: /_([A-Za-z0-9-]+)$/.exec(path)?.[1] ?? path,
    title,
    url: `${workdayListUrl(board)}${path}`,
    ...(facts.length > 0 && { description: facts.join(" · ") }),
    ...(/^full[- ]time$/i.test(posting.timeType?.trim() ?? "") && { employmentType: "full-time" as const }),
    ...(/\bremote\b/i.test(`${posting.remoteType ?? ""} ${posting.locationsText ?? ""}`) && { remote: true }),
    ...(postedAt && { postedAt }),
    // "2 Locations" when there are several: still the board's own words; the location gate reads it as naming no place.
    ...(location && { location }),
  };
}

function parseJson(body: string): unknown {
  try {
    return JSON.parse(body);
  } catch {
    return undefined;
  }
}

/** The board's list page, where a signed-in or visible browser reads what the endpoint refused. */
export function workdayListUrl(board: WorkdayBoard): string {
  return board.pageBase ?? `${board.origin}/${board.site}`;
}

function needsBrowser(sourceId: string, board: WorkdayBoard, answer: string): VerificationChallengeError {
  const error = new VerificationChallengeError(sourceId, workdayListUrl(board));
  error.message = `${MODULE_PREFIX}: ${board.tenant}/${board.site} answered its job list with ${answer}. ` +
    `Open ${workdayListUrl(board)} in a signed-in or visible browser and import what it lists.`;
  return error;
}

async function fetchPage(sourceId: string, board: WorkdayBoard, offset: number, signal: AbortSignal): Promise<z.infer<typeof PageSchema>> {
  const res = await fetch(`${board.origin}/wday/cxs/${board.tenant}/${board.site}/jobs`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify({ appliedFacets: board.appliedFacets, limit: PAGE_SIZE, offset, searchText: board.searchText }),
    signal: AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]),
  });
  // A refusal or a page instead of JSON (a verification or sign-in page) says nothing about the
  // board's openings: it needs a browser, and is never read as an empty board.
  if (res.status === 401 || res.status === 403 || res.status === 429) throw needsBrowser(sourceId, board, `HTTP ${res.status}`);
  if (!res.ok) throw new Error(`${MODULE_PREFIX}: ${board.tenant}/${board.site} answered HTTP ${res.status}.`);
  const body = await res.text();
  if (/^\s*</.test(body) || /\btext\/html\b/i.test(res.headers.get("content-type") ?? "")) throw needsBrowser(sourceId, board, "a web page");
  const page = PageSchema.safeParse(parseJson(body));
  if (!page.success) throw new Error(`${MODULE_PREFIX}: ${board.tenant}/${board.site} did not answer with a list of openings.`);
  return page.data;
}

/**
 * Every opening on a Workday career site, with the search and filters its
 * URL carries. Throws when the first page cannot be read, and a
 * PartialSourceFetchError carrying what was read when a later one cannot or
 * the site has more than 1000 openings, so that unread openings are never
 * taken for closed ones.
 */
export async function fetchWorkdayOpenings(sourceId: string, board: WorkdayBoard, now: number = Date.now()): Promise<Gig[]> {
  const signal = AbortSignal.timeout(BOARD_TIMEOUT_MS);
  const gigs: Gig[] = [];
  const partial = (why: string, cause?: unknown) => new PartialSourceFetchError(`${MODULE_PREFIX}: ${why}`, gigs, { cause });

  const first = await fetchPage(sourceId, board, 0, signal);
  // Some tenants give the total on the first page only.
  const { total } = first;
  let read = 0;
  for (let page = first; ; ) {
    read += page.jobPostings.length;
    gigs.push(...page.jobPostings.flatMap((posting) => toGig(sourceId, board, posting, now) ?? []));
    if (read >= total) break;
    if (page.jobPostings.length === 0) throw partial(`${board.tenant}/${board.site} listed ${read} of its ${total} openings.`);
    if (read >= MAX_OPENINGS) {
      throw partial(`read the first ${read} of ${total} openings. Filter the list on the site and use that address as the source's url.`);
    }
    try {
      page = await fetchPage(sourceId, board, read, signal);
    } catch (e) {
      throw partial(`read ${read} of ${total} openings, then stopped: ${e instanceof Error ? e.message : String(e)}`, e);
    }
  }
  if (total > 0 && gigs.length === 0) throw new Error(`${MODULE_PREFIX}: none of the ${total} openings had a title and a page.`);
  return gigs;
}
