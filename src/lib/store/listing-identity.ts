import { talenthopListing } from "../sources/talenthop-pages.js";

/**
 * What makes two URLs the same listing: a LinkedIn job id, otherwise the
 * URL without its fragment and `utm_*` parameters. Undefined for anything
 * that is not an http(s) URL.
 */
export function listingIdentity(value: string): string | undefined {
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" && url.protocol !== "http:") return undefined;
    const linkedinJob = /^(?:www\.)?linkedin\.com$/.test(url.hostname)
      ? url.pathname.match(/^\/jobs\/view\/(?:[^/]*-)?(\d+)\/?$/)?.[1]
      : undefined;
    if (linkedinJob) return `linkedin:${linkedinJob}`;
    url.hash = "";
    for (const key of [...url.searchParams.keys()]) {
      if (key.toLowerCase().startsWith("utm_")) url.searchParams.delete(key);
    }
    url.searchParams.sort();
    return url.href;
  } catch {
    return undefined;
  }
}

/** Match board IDs only on known listing routes, scoped by board. */
export function boardListingId(value: string): string | undefined {
  const identity = listingIdentity(value);
  if (identity?.startsWith("linkedin:")) return identity;
  if (!identity) return undefined;
  const url = new URL(identity);
  if (/^(?:www\.)?gofractional\.com$/.test(url.hostname)) {
    const id = url.pathname.match(/^\/job\/(?:[^/]*-)?([a-z0-9]{8})\/?$/i)?.[1];
    if (id) return `gofractional:${id.toLowerCase()}`;
  }
  // Ladders, PANT-1960: `/job/<slug>_<digits>` (optionally `/apply` after
  // it) or a `jobId` query parameter. Assumed from Ladders' public job
  // pages, not live-verified; see sources/ladders.ts.
  if (/^(?:www\.)?theladders\.com$/.test(url.hostname)) {
    const id = url.pathname.match(/^\/job\/(?:[^/]*_)?(\d{4,})(?:\/|$)/)?.[1]
      ?? url.searchParams.get("jobId") ?? url.searchParams.get("job_id");
    if (id && /^\d{4,}$/.test(id)) return `ladders:${id}`;
  }
  // Aggregator match boards, PANT-1961 (sources/talenthop.ts, jobgether.ts;
  // not live-verified). An `/apply` or redirect route after the id is the
  // same listing's out-link. A listing id holds a digit, so menu
  // routes like /jobs/saved or /offer/remote are never read as listings.
  if (/^(?:www\.)?jobgether\.com$/.test(url.hostname)) {
    const id = url.pathname.match(/^\/offer\/((?=[a-z0-9]*\d)[a-z0-9]{6,})(?:-[^/]*)?(?:\/|$)/i)?.[1];
    if (id) return `jobgether:${id.toLowerCase()}`;
  }
  if (/^(?:www\.)?talenthop\.com$/.test(url.hostname)) {
    const id = url.pathname.replace(/^(\/jobs?\/[^/]+)\/.*$/i, "$1").match(talenthopListing)?.[1];
    if (id) return `talenthop:${id.toLowerCase()}`;
  }
  return jobBoardListing(url.href)?.key ?? atsListingId(url.href);
}

/** Every board listing id a gig carries: its own URL's and its off-site apply URL's. */
export function listingIdsOf(url: string, applyUrl?: string | null): string[] {
  return [...new Set([boardListingId(url), applyUrl ? boardListingId(applyUrl) : undefined].filter((id): id is string => id !== undefined))];
}

/**
 * Long-tail and aggregator boards read on free tiers only (PANT-1965). They
 * repost other employers' roles, so they cross-post like the major boards.
 */
export type FreeBoard = "lensa" | "jooble" | "simplyhired" | "himalayas" | "remotive" | "weworkremotely" | "hiringcafe";

export const FREE_BOARDS: readonly FreeBoard[] = ["lensa", "jooble", "simplyhired", "himalayas", "remotive", "weworkremotely", "hiringcafe"];

/** Job boards that cross-post the same employers' roles (PANT-1963, PANT-1965). */
export type JobBoard = "indeed" | "ziprecruiter" | "dice" | "glassdoor" | "builtin" | "wellfound" | "monster" | FreeBoard;

export const JOB_BOARDS: readonly JobBoard[] = ["indeed", "ziprecruiter", "dice", "glassdoor", "builtin", "wellfound", "monster", ...FREE_BOARDS];

/** Source ids that scan one of the JOB_BOARDS: each board's own id, plus Built In's signed-in source. */
export const JOB_BOARD_SOURCE_IDS: readonly string[] = [...JOB_BOARDS, "builtin-signed-in"];

const hostIs = (hostname: string, domain: string) => hostname === domain || hostname.endsWith(`.${domain}`);

/**
 * The board and its own job id for a listing URL on one of the major job
 * boards (PANT-1963), plus the listing's canonical URL on that board.
 * Undefined for any other URL, and for a board URL that is not one
 * listing (a search page, a company page).
 *
 * NOT LIVE-VERIFIED: the URL shapes below are assumptions from the boards'
 * public job pages, written against invented fixtures. Each is scoped to
 * its board's own host and a listing route, so an unknown shape is no id
 * (no merge), never a wrong one.
 * - Indeed: a 16-hex-digit `jk` (or `vjk`) parameter on any `*.indeed.com`
 *   route (`/viewjob`, `/rc/clk`, `/pagead/clk`, `/jobs`).
 * - ZipRecruiter: a `jid` parameter, or `/ek/l/<id>` / `/k/l/<id>`.
 * - Dice: `/job-detail/<uuid>` or `/jobs/detail/<slug>/<uuid>`.
 * - Glassdoor: a numeric `jl` or `jobListingId` parameter.
 * - Built In: `/job/<slug>/<digits>` on builtin.com or a city site
 *   (builtinnyc.com and the like).
 * - Wellfound: `/jobs/<digits>-<slug>`, optionally under `/company/<slug>`.
 * - Monster (PANT-3981): `/job-openings/<slug>--<uuid>`; the uuid is the id.
 *
 * The free-tier boards (PANT-1965). Remotive, Himalayas and We Work
 * Remotely were checked against their public feeds on 2026-12-05; Jooble's
 * `/desc/` route is named in its robots.txt; Lensa, SimplyHired and Hiring
 * Cafe sat behind bot walls and are NOT LIVE-VERIFIED.
 * - Remotive: `/remote-jobs/<category>/<slug>-<digits>`.
 * - Himalayas: `/companies/<company>/jobs/<slug>`; the id is `<company>/<slug>`.
 * - We Work Remotely: `/remote-jobs/<company>-<title-slug>`; the slug is the id.
 * - Jooble: `/desc/<digits>` (the id may be negative) on any `*.jooble.org`.
 * - SimplyHired: `/job/<id>`.
 * - Lensa: `/job-v<n>/.../<id>` or `/job/<id>`, the id last.
 * - Hiring Cafe: `/viewjob/<id>`.
 */
export function jobBoardListing(value: string): { board: JobBoard; id: string; key: string; url: string } | undefined {
  const url = URL.parse(value.trim());
  if (!url || (url.protocol !== "https:" && url.protocol !== "http:")) return undefined;
  const host = url.hostname.toLowerCase();
  const param = (...names: string[]) => names.map((name) => url.searchParams.get(name)).find((v) => v !== null && v !== "") ?? undefined;
  const out = (board: JobBoard, id: string, canonical: string) => ({ board, id, key: `${board}:${id}`, url: canonical });
  if (hostIs(host, "indeed.com")) {
    const jk = param("jk", "vjk");
    if (jk && /^[0-9a-f]{16}$/i.test(jk)) return out("indeed", jk.toLowerCase(), `https://${host}/viewjob?jk=${jk.toLowerCase()}`);
    return undefined;
  }
  if (hostIs(host, "ziprecruiter.com")) {
    const id = param("jid") ?? url.pathname.match(/^\/(?:ek|k)\/l\/([A-Za-z0-9_-]{6,})\/?$/)?.[1];
    if (id && /^[A-Za-z0-9_-]{6,64}$/.test(id)) {
      const path = /^\/(?:ek|k)\/l\//.test(url.pathname) ? url.pathname.replace(/\/$/, "") : `${url.pathname.replace(/\/$/, "")}?jid=${id}`;
      return out("ziprecruiter", id, `https://www.ziprecruiter.com${path}`);
    }
    return undefined;
  }
  if (hostIs(host, "dice.com")) {
    const id = url.pathname.match(/^\/(?:job-detail|jobs\/detail\/[^/]+)\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[0-9a-f]{32})\/?$/i)?.[1];
    return id ? out("dice", id.toLowerCase(), `https://www.dice.com/job-detail/${id.toLowerCase()}`) : undefined;
  }
  if (hostIs(host, "monster.com")) {
    const m = url.pathname.match(/^\/job-openings\/([a-z0-9-]*?)--([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/?$/i);
    return m ? out("monster", m[2]!.toLowerCase(), `https://www.monster.com/job-openings/${m[1]!.toLowerCase()}--${m[2]!.toLowerCase()}`) : undefined;
  }
  if (hostIs(host, "glassdoor.com")) {
    const id = param("jl", "jobListingId");
    if (id && /^\d{5,}$/.test(id)) return out("glassdoor", id, `https://www.glassdoor.com/job-listing/index.htm?jl=${id}`);
    return undefined;
  }
  if (/^(?:www\.)?builtin[a-z]*\.com$/.test(host)) {
    const m = url.pathname.match(/^\/job\/[^/]+\/(\d{3,})\/?$/);
    return m ? out("builtin", m[1]!, `https://${host.replace(/^www\./, "")}${url.pathname.replace(/\/$/, "")}`) : undefined;
  }
  if (hostIs(host, "wellfound.com") || hostIs(host, "angel.co")) {
    const m = url.pathname.match(/^(?:\/company\/[^/]+)?\/jobs\/((\d+)(?:-[a-z0-9-]*)?)\/?$/i);
    return m ? out("wellfound", m[2]!, `https://wellfound.com/jobs/${m[1]}`) : undefined;
  }
  return freeBoardListing(url, host, out);
}

/** We Work Remotely paths under /remote-jobs/ that are not one listing. */
const WWR_NOT_LISTINGS = new Set(["new", "search", "find-your-plan", "ai_auto_apply_count", "bundles"]);

function freeBoardListing(
  url: URL,
  host: string,
  out: (board: JobBoard, id: string, canonical: string) => { board: JobBoard; id: string; key: string; url: string },
): { board: JobBoard; id: string; key: string; url: string } | undefined {
  const path = url.pathname.replace(/\/$/, "");
  if (hostIs(host, "remotive.com") || hostIs(host, "remotive.io")) {
    const m = path.match(/^\/remote-jobs\/([a-z0-9-]+)\/([a-z0-9-]*-)?(\d{4,})$/i);
    return m ? out("remotive", m[3]!, `https://remotive.com/remote-jobs/${m[1]!.toLowerCase()}/${(m[2] ?? "").toLowerCase()}${m[3]}`) : undefined;
  }
  if (hostIs(host, "himalayas.app")) {
    const m = path.match(/^\/companies\/([a-z0-9-]+)\/jobs\/([a-z0-9-]+)$/i);
    if (!m) return undefined;
    const id = `${m[1]!.toLowerCase()}/${m[2]!.toLowerCase()}`;
    return out("himalayas", id, `https://himalayas.app/companies/${id.replace("/", "/jobs/")}`);
  }
  if (hostIs(host, "weworkremotely.com")) {
    const slug = path.match(/^\/remote-jobs\/([a-z0-9]+(?:-[a-z0-9]+)+)$/i)?.[1]?.toLowerCase();
    return slug && !WWR_NOT_LISTINGS.has(slug) ? out("weworkremotely", slug, `https://weworkremotely.com/remote-jobs/${slug}`) : undefined;
  }
  if (hostIs(host, "jooble.org")) {
    const id = path.match(/^\/desc\/(-?\d{5,})$/)?.[1];
    return id ? out("jooble", id, `https://${host}/desc/${id}`) : undefined;
  }
  if (hostIs(host, "simplyhired.com")) {
    const id = path.match(/^\/job\/([A-Za-z0-9_-]{8,})$/)?.[1];
    return id ? out("simplyhired", id, `https://www.simplyhired.com/job/${id}`) : undefined;
  }
  if (hostIs(host, "lensa.com")) {
    const id = path.match(/^\/(?:job-v\d+(?:\/[^/]+)*|job)\/([A-Za-z0-9_-]{10,})$/)?.[1];
    return id ? out("lensa", id, `https://lensa.com${path}`) : undefined;
  }
  if (hostIs(host, "hiring.cafe")) {
    const id = path.match(/^\/viewjob\/([A-Za-z0-9_-]{6,})$/)?.[1];
    return id ? out("hiringcafe", id, `https://hiring.cafe/viewjob/${id}`) : undefined;
  }
  return undefined;
}

/**
 * The employer's own ATS posting a URL names, as `<ats>:<id>` (PANT-1963):
 * the same job reached from Indeed, Dice and a direct careers page is one
 * ATS posting, whichever board linked to it. Only ATSes whose posting URL
 * carries a stable id are read; any other URL is undefined.
 */
export function atsListingId(value: string): string | undefined {
  const url = URL.parse(value.trim());
  if (!url || (url.protocol !== "https:" && url.protocol !== "http:")) return undefined;
  const host = url.hostname.toLowerCase();
  const path = url.pathname;
  if (hostIs(host, "greenhouse.io")) {
    const id = path.match(/^\/[^/]+\/jobs\/(\d{4,})(?:\/|$)/)?.[1]
      ?? (/\/embed\/job_app\/?$/.test(path) ? url.searchParams.get("token") ?? undefined : undefined)
      ?? url.searchParams.get("gh_jid") ?? undefined;
    return id && /^\d{4,}$/.test(id) ? `greenhouse:${id}` : undefined;
  }
  const uuid = String.raw`[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}`;
  if (host === "jobs.lever.co" || host === "jobs.eu.lever.co") {
    const id = path.match(new RegExp(`^/[^/]+/(${uuid})(?:/|$)`, "i"))?.[1];
    return id ? `lever:${id.toLowerCase()}` : undefined;
  }
  if (host === "jobs.ashbyhq.com") {
    const id = path.match(new RegExp(`^/[^/]+/(${uuid})(?:/|$)`, "i"))?.[1];
    return id ? `ashby:${id.toLowerCase()}` : undefined;
  }
  if (host === "apply.workable.com") {
    const m = path.match(/^\/([^/]+)\/j\/([A-Z0-9]{6,})(?:\/|$)/i);
    return m ? `workable:${m[1]!.toLowerCase()}/${m[2]!.toUpperCase()}` : undefined;
  }
  if (host === "jobs.smartrecruiters.com") {
    const id = path.match(/^\/[^/]+\/(\d{6,})(?:-|\/|$)/)?.[1];
    return id ? `smartrecruiters:${id}` : undefined;
  }
  return undefined;
}
