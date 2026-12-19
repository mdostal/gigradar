// Which job a URL points at, whatever channel it came through (#367).
//
// The same role reaches the applicant as a LinkedIn post (and its
// reposts), a Ladders, TalentHop, Jobgether or Indeed listing, and the
// employer's own careers page; every one of those ends at one job in the
// employer's applicant tracking system (ATS). resolveJobUrl() takes any of
// those URLs and says, where the URL itself tells it:
//
// - the ATS job: a direct ATS link (Greenhouse, Lever, Ashby, Workable,
//   SmartRecruiters, Workday), an employer careers page that carries the
//   ATS job id (`gh_jid`, `ashby_jid`, `lever-via`... see below), or a board
//   out-link that wraps the ATS link in a query parameter (`url=`,
//   `redirect=`, `dest=`, LinkedIn's `/redir/redirect?url=`);
// - the board the URL came through, as a channel name;
// - the identities to match an earlier application on.
//
// It never fetches anything: a board out-link whose target is opaque
// (Indeed's `/rc/clk?jk=`) resolves to the board listing only, and the
// check falls back to the stored gig and to employer + title.
import { listingIdentity } from "../store/listing-identity.js";
import { listPlatforms } from "../accounts/platforms.js";

/** One job in an employer's ATS. */
export interface AtsJob {
  /** The ATS: greenhouse, lever, ashby, workable, smartrecruiters, workday. */
  ats: string;
  /** The ATS's job id, as the ATS spells it. */
  jobId: string;
  /** The employer's board name on the ATS, when the URL says it. */
  board: string | null;
  /** What two URLs for this job share: `greenhouse:4012345`, `lever:<uuid>`, `workday:acme:R-1234`. */
  identity: string;
  /** The URL the job was read from (the unwrapped one, for an out-link). */
  url: string;
}

export interface ResolvedJobUrl {
  /** The URL as given. */
  url: string;
  /** The ATS job, when the URL or a URL wrapped in it names one. */
  ats: AtsJob | null;
  /** The listing URL on the board it came through; null when the URL is the ATS link itself. */
  boardUrl: string | null;
  /** The board as a channel name (linkedin, ladders, talenthop, jobgether, indeed, or the host), or the ATS for a direct link. */
  channel: string;
  /** Every identity an earlier application to this job may be stored under. */
  identities: string[];
}

const http = (url: URL): boolean => url.protocol === "https:" || url.protocol === "http:";

function parse(value: string): URL | undefined {
  try {
    const url = new URL(value.trim());
    return http(url) ? url : undefined;
  } catch {
    return undefined;
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function job(ats: string, jobId: string, board: string | null, url: URL, scope?: string): AtsJob {
  const id = ats === "workable" ? jobId.toUpperCase() : ats === "lever" || ats === "ashby" ? jobId.toLowerCase() : jobId;
  return { ats, jobId: id, board, identity: scope ? `${ats}:${scope.toLowerCase()}:${id}` : `${ats}:${id}`, url: url.href };
}

/**
 * The ATS job a URL names directly, or undefined. Greenhouse, Lever and
 * Ashby job ids are unique across the ATS, so the board name is not part
 * of their identity (an employer careers page with `gh_jid` matches the
 * Greenhouse board link). Workday requisition ids are only unique within a
 * tenant, so the tenant is.
 */
export function atsJobFromUrl(value: string): AtsJob | undefined {
  const url = parse(value);
  if (!url) return undefined;
  const host = url.hostname.toLowerCase().replace(/^www\./, "");
  const path = url.pathname.split("/").filter(Boolean);

  // Greenhouse: boards.greenhouse.io/<board>/jobs/<id>, job-boards(.eu).greenhouse.io, the embed form, or ?gh_jid= on any site.
  if (/(^|\.)greenhouse\.io$/.test(host)) {
    const at = path.indexOf("jobs");
    const id = at >= 0 ? path[at + 1] : undefined;
    if (id && /^\d+$/.test(id)) return job("greenhouse", id, at > 0 ? path[at - 1]!.toLowerCase() : null, url);
    const token = url.searchParams.get("token");
    if (path.includes("embed") && token && /^\d+$/.test(token)) return job("greenhouse", token, url.searchParams.get("for")?.toLowerCase() ?? null, url);
  }
  const ghJid = url.searchParams.get("gh_jid");
  if (ghJid && /^\d+$/.test(ghJid)) return job("greenhouse", ghJid, null, url);

  // Lever: jobs(.eu).lever.co/<board>/<uuid>[/apply].
  if (/^jobs(\.eu)?\.lever\.co$/.test(host) && path[1] && UUID.test(path[1])) return job("lever", path[1], path[0]!.toLowerCase(), url);
  const leverId = url.searchParams.get("lever_jid") ?? url.searchParams.get("lever-jid");
  if (leverId && UUID.test(leverId)) return job("lever", leverId, null, url);

  // Ashby: jobs.ashbyhq.com/<board>/<uuid>[/application], or ?ashby_jid= on an employer page.
  if (host === "jobs.ashbyhq.com" && path[1] && UUID.test(path[1])) return job("ashby", path[1], path[0]!.toLowerCase(), url);
  const ashbyId = url.searchParams.get("ashby_jid");
  if (ashbyId && UUID.test(ashbyId)) return job("ashby", ashbyId, null, url);

  // Workable: apply.workable.com/<board>/j/<shortcode>[/apply], or /j/<shortcode>.
  if (host === "apply.workable.com" || /\.workable\.com$/.test(host)) {
    const at = path.indexOf("j");
    const code = at >= 0 ? path[at + 1] : undefined;
    if (code && /^[0-9a-z]{6,12}$/i.test(code)) return job("workable", code, at > 0 ? path[at - 1]!.toLowerCase() : null, url);
  }

  // SmartRecruiters: jobs.smartrecruiters.com/<Company>/<id>-<slug>.
  if (host === "jobs.smartrecruiters.com" && path[1]) {
    const id = /^(\d{6,})(?:-|$)/.exec(path[1])?.[1];
    if (id) return job("smartrecruiters", id, path[0]!.toLowerCase(), url);
  }

  // Workday: <tenant>.wd<N>.myworkdayjobs.com/.../job/<location>/<slug>_<requisition id>.
  const workday = /^([a-z0-9-]+)\.wd\d+\.myworkdayjobs\.com$/.exec(host);
  if (workday) {
    const last = path[path.length - 1] ?? "";
    const req = /_([A-Za-z0-9-]+)(?:\/apply)?$/.exec(last)?.[1];
    if (path.includes("job") && req) return job("workday", req, workday[1]!, url, workday[1]);
  }
  return undefined;
}

/** Query parameters boards put an out-link's target in. Matched case-insensitively. */
const WRAPPER_PARAMS = new Set([
  "url", "u", "dest", "destination", "redirect", "redirect_url", "redirecturl", "redirect_uri", "target", "to", "goto", "next",
  "apply_url", "applyurl", "job_url", "joburl", "external_url", "externalurl", "link", "href", "out", "r",
]);

/** URLs wrapped in this one's query parameters (decoded), outermost first, up to a few levels deep. */
function wrappedUrls(url: URL, depth = 0): URL[] {
  if (depth >= 3) return [];
  const found: URL[] = [];
  for (const [key, raw] of url.searchParams) {
    if (!WRAPPER_PARAMS.has(key.toLowerCase())) continue;
    let value = raw;
    // A target encoded twice arrives with its own escapes still in it.
    for (let i = 0; i < 2 && /^https?%3A/i.test(value); i += 1) {
      try {
        value = decodeURIComponent(value);
      } catch {
        break;
      }
    }
    const inner = parse(value);
    if (inner && inner.href !== url.href) found.push(inner, ...wrappedUrls(inner, depth + 1));
  }
  return found;
}

/** Board hosts with a channel name of their own. Anything else is named by its host. */
const BOARD_CHANNELS: [RegExp, string][] = [
  [/(^|\.)linkedin\.com$/, "linkedin"],
  [/(^|\.)lnkd\.in$/, "linkedin"],
  [/(^|\.)theladders\.com$/, "ladders"],
  [/(^|\.)ladders\.com$/, "ladders"],
  [/(^|\.)talenthop\.com$/, "talenthop"],
  [/(^|\.)jobgether\.com$/, "jobgether"],
  [/(^|\.)indeed\.[a-z.]+$/, "indeed"],
  [/(^|\.)wellfound\.com$/, "wellfound"],
  [/(^|\.)glassdoor\.[a-z.]+$/, "glassdoor"],
  [/(^|\.)ziprecruiter\.com$/, "ziprecruiter"],
  // PANT-1965: free-tier boards, named as their source ids.
  [/(^|\.)remotive\.(?:com|io)$/, "remotive"],
  [/(^|\.)himalayas\.app$/, "himalayas"],
  [/(^|\.)weworkremotely\.com$/, "weworkremotely"],
  [/(^|\.)lensa\.com$/, "lensa"],
  [/(^|\.)jooble\.org$/, "jooble"],
  [/(^|\.)simplyhired\.com$/, "simplyhired"],
  [/(^|\.)hiring\.cafe$/, "hiringcafe"],
];

/** The channel name for a board URL: a known board's name, or its host without `www.`. */
export function boardChannel(value: string): string {
  const url = parse(value);
  if (!url) return "unknown";
  const host = url.hostname.toLowerCase().replace(/^www\./, "");
  return BOARD_CHANNELS.find(([pattern]) => pattern.test(host))?.[1] ?? host;
}

/**
 * Resolves a job URL from any channel. Undefined for anything that is not
 * an http(s) URL. `identities` holds the ATS job identity (when known),
 * the listing identity of the URL given, and that of every URL wrapped in
 * it, so a check matches an application stored under any of them.
 */
export function resolveJobUrl(value: string): ResolvedJobUrl | undefined {
  const url = parse(value);
  if (!url) return undefined;
  const direct = atsJobFromUrl(url.href);
  const wrapped = direct ? [] : wrappedUrls(url);
  let ats: AtsJob | null = direct ?? null;
  for (const inner of wrapped) {
    if (ats) break;
    ats = atsJobFromUrl(inner.href) ?? null;
  }
  const identities = new Set<string>();
  if (ats) identities.add(ats.identity);
  for (const u of [url, ...wrapped]) {
    const identity = listingIdentity(u.href);
    if (identity) identities.add(identity);
  }
  return {
    url: url.href,
    ats,
    boardUrl: direct ? null : url.href,
    channel: direct ? direct.ats : boardChannel(url.href),
    identities: [...identities],
  };
}

/** Every identity any of these URLs may match on (nulls and non-URLs skipped). */
export function jobIdentities(...urls: (string | null | undefined)[]): Set<string> {
  const all = new Set<string>();
  for (const u of urls) {
    if (!u) continue;
    for (const identity of resolveJobUrl(u)?.identities ?? []) all.add(identity);
  }
  return all;
}

/**
 * Which of the URLs a job was reached and applied through is the ATS job
 * and which is the board listing, for recording with the application: the
 * first URL that is (or wraps) an ATS job gives `atsUrl`; the first that is
 * not itself an ATS link gives `boardUrl`. Nulls and non-URLs are skipped.
 */
export function splitJobUrls(...urls: (string | null | undefined)[]): { atsUrl: string | null; boardUrl: string | null } {
  let atsUrl: string | null = null;
  let boardUrl: string | null = null;
  for (const u of urls) {
    const resolved = u ? resolveJobUrl(u) : undefined;
    if (!resolved) continue;
    atsUrl ??= resolved.ats?.url ?? null;
    boardUrl ??= resolved.boardUrl;
  }
  return { atsUrl, boardUrl };
}

/**
 * The URL to apply to a gig at: the employer ATS job its off-site apply
 * URL names (unwrapped from a board out-link), otherwise the gig's own URL.
 * A listing found on an aggregator board (TalentHop, Jobgether) is applied
 * to through the ATS driver for the employer's page, never on the board
 * (PANT-1961).
 */
export function applyTargetUrl(gig: { url: string; applyUrl?: string | null }): string {
  const ats = gig.applyUrl ? resolveJobUrl(gig.applyUrl)?.ats : undefined;
  return ats?.url ?? gig.url;
}

/** Hosted ATSes whose subdomain is the employer: `acme.bamboohr.com`, `acme.recruitee.com`, `acme.applytojob.com`. */
const HOSTED_ATS = "bamboohr\\.com|recruitee\\.com|breezy\\.hr|applytojob\\.com|teamtailor\\.com|jobs\\.personio\\.(?:de|com)|jobvite\\.com|icims\\.com|freshteam\\.com|zohorecruit\\.com|pinpointhq\\.com|rippling-ats\\.com";
const SUBDOMAIN_ATS = new RegExp(`^([a-z0-9-]+)\\.(?:${HOSTED_ATS})$`);
/** An ATS's own host, never an employer: `bamboohr.com`, `jobs.lever.co`. */
const ATS_HOST = new RegExp(`^(?:[a-z0-9-]+\\.)*(?:${HOSTED_ATS}|greenhouse\\.io|lever\\.co|ashbyhq\\.com|workable\\.com|smartrecruiters\\.com|myworkdayjobs\\.com)$`);

/** Labels that mark a host as an employer's careers site: `careers.acme.com`, `jobs.acme.co.uk`. Never the employer themselves. */
const CAREERS_LABELS = new Set(["careers", "career", "jobs", "job", "apply", "hire", "recruiting", "talent", "join", "work"]);
const SECOND_LEVEL = new Set(["co", "com", "org", "net", "ac", "gov"]);

/** A host's labels split into those before the registrable domain, its label ("acme") and its public suffix. */
function hostParts(host: string): { sub: string[]; label: string; suffix: string } | null {
  const labels = host.split(".");
  if (labels.length < 2 || /^\d+$/.test(labels[labels.length - 1]!)) return null;
  const suffixLength = labels.length > 2 && SECOND_LEVEL.has(labels[labels.length - 2]!) ? 2 : 1;
  const at = labels.length - 1 - suffixLength;
  return { sub: labels.slice(0, at), label: labels[at]!, suffix: labels.slice(at + 1).join(".") };
}

const registrable = (host: string): string | null => {
  const parts = hostParts(host.toLowerCase());
  return parts ? `${parts.label}.${parts.suffix}` : null;
};

/** The registrable domains of every board gigradar has a source or tracker for (gofractional.com, a.team...). */
function platformDomains(): Set<string> {
  const domains = new Set<string>();
  for (const p of listPlatforms()) {
    for (const url of [p.home, p.signInUrl]) {
      const host = url ? parse(url)?.hostname : undefined;
      const domain = host ? registrable(host) : null;
      if (domain) domains.add(domain);
    }
  }
  return domains;
}

/**
 * The employer a job URL names, for a gig that has no company (#475), only
 * when the URL positively names one: the board name on an ATS link
 * (`boards.greenhouse.io/acme`, a Workday tenant), the subdomain on a hosted
 * ATS (`acme.bamboohr.com`), or the domain of a careers-style host
 * (`careers.acme.com`, `jobs.acme.co.uk`). Null for anything else: a job
 * board, a registered source's host, a bare host such as
 * `www.fractionaljobs.io`, or a form on `docs.google.com`. A board's host is
 * the board, not the employer.
 */
export function companyFromJobUrl(value: string | null | undefined): string | null {
  if (!value) return null;
  const resolved = resolveJobUrl(value);
  if (!resolved) return null;
  if (resolved.ats) return resolved.ats.board;
  const url = parse(resolved.url)!;
  const host = url.hostname.toLowerCase().replace(/^www\./, "");
  if (boardChannel(url.href) !== host) return null;
  const domain = registrable(host);
  if (!domain || platformDomains().has(domain)) return null;
  const hosted = SUBDOMAIN_ATS.exec(host);
  if (hosted) return CAREERS_LABELS.has(hosted[1]!) ? null : hosted[1]!;
  if (ATS_HOST.test(host)) return null;
  const parts = hostParts(host)!;
  return parts.sub.some((l) => CAREERS_LABELS.has(l)) && !CAREERS_LABELS.has(parts.label) ? parts.label : null;
}
