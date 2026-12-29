// One application per job, whatever channel it came through (#367).
//
// checkPriorApplication() answers "have I applied to this already?" for a
// job URL from any channel (a LinkedIn post or repost, a Ladders,
// TalentHop or Jobgether listing, a board out-link, the employer's ATS
// page), a stored gig, or both. It reads every recorded application,
// whoever recorded it: gigradar's own submits, record_application from a
// browser agent, tracker imports and imported legacy logs. Two kinds of
// match count:
//
// - same job: the application's gig URL, ATS URL or board URL names the
//   same job as the URL checked (the same ATS job id, the same listing),
//   or it is for the very gig checked. At any age.
// - same employer and title: another listing of the same employer and
//   normalised title (sameCompanyRole(), so "Acme Inc" and "Acme", and
//   "Staff Engineer (Remote)" and "Staff Engineer" are one), submitted
//   within the window (90 days by default; a re-post after that is taken
//   as a new opening).
// - similar title (#475): the same employer and a reworded title
//   (similarCompanyRole(): "Senior Platform Engineer" and "Senior Software
//   Engineer, Platform"; "Acme Technologies" and "Acme"), within the window.
//
// A job URL also matches through the cross-board aliases stored with
// linkJobUrls() (a recruiter's repost and the marketplace page it reposts).
// A gig with no company is matched under the employer its apply or ATS URL
// names (companyFromJobUrl()).
//
// The check is advisory: it reserves nothing, and recording an
// application afterwards is never refused.
import { getDb } from "../store/db.js";
import type { DbOption } from "../store/gigs.js";
import { linkedJobIdentities } from "../store/job-links.js";
import { findDuplicateApplication, sameCompanyRole, similarCompanyRole } from "./dedupe.js";
import { companyFromJobUrl, jobIdentities, resolveJobUrl, type ResolvedJobUrl } from "./job-url.js";

/** How many days an application to the same employer and title under another listing still counts. */
export const PRIOR_APPLICATION_WINDOW_DAYS = 90;

export interface PriorApplication {
  gigKey: string;
  /**
   * `same-job`: the same ATS job or listing, directly or through a stored alias (any age).
   * `same-employer-title`: another listing of the same employer and title within the window.
   * `similar-title`: the same employer and a reworded title within the window (#475).
   */
  match: "same-job" | "same-employer-title" | "similar-title";
  /** What matched: an identity such as `greenhouse:4012345` or `linkedin:3900000001`, `gig` for the gig checked, `company+title` or `company+similar-title`. */
  matchedOn: string;
  channel: string;
  title: string;
  company: string | null;
  /** When it was sent; null for one still in flight in the apply queue. */
  submittedAt: string | null;
  stage: string | null;
  atsUrl: string | null;
  boardUrl: string | null;
  /** The listing URL of the gig it was recorded against. */
  gigUrl: string | null;
  /** True for an apply-queue item another lane is running or has filled, not a known submission. */
  inFlight: boolean;
}

export interface ApplicationCheckInput {
  /** A job URL from any channel. */
  url?: string | null;
  /** A stored gig. */
  gigKey?: string | null;
  /** The employer, when the caller knows it (else the stored gig's). */
  company?: string | null;
  /** The job title, when the caller knows it (else the stored gig's). */
  title?: string | null;
}

export interface ApplicationCheck {
  /** True when any earlier application matched. */
  alreadyApplied: boolean;
  /** Same-job matches first, then same employer and title, then similar title; earliest first within each. */
  priorApplications: PriorApplication[];
  /** What the URL resolved to; null when no URL was given. */
  resolved: ResolvedJobUrl | null;
  /** The stored gig checked: the one given, or the one the URL names. Null when gigradar has none. */
  gigKey: string | null;
  /** The employer given or stored on the gig; never one read from a URL. */
  company: string | null;
  title: string | null;
}

export interface ApplicationCheckOptions extends DbOption {
  /** The moment the check is made at. Default: now. */
  now?: string;
  /** Days an application to the same employer and title still counts. Default 90. */
  windowDays?: number;
}

interface Row {
  gig_key: string;
  channel: string;
  submitted_at: string;
  stage: string | null;
  ats_url: string | null;
  board_url: string | null;
  title: string;
  company: string | null;
  url: string;
  apply_url: string | null;
}

const blank = (value: string | null | undefined): string | null => (value?.trim() ? value.trim() : null);

/**
 * Looks for an earlier application to the job a URL or gig names. Throws
 * when `url` is given and is not an http(s) URL, or when neither a URL, a
 * gig key nor a company and title is given.
 */
export function checkPriorApplication(input: ApplicationCheckInput, opts: ApplicationCheckOptions = {}): ApplicationCheck {
  const db = opts.db ?? getDb();
  const windowDays = opts.windowDays ?? PRIOR_APPLICATION_WINDOW_DAYS;
  const nowMs = opts.now === undefined ? Date.now() : Date.parse(opts.now);
  const cutoff = new Date(nowMs - windowDays * 86_400_000).toISOString();

  const url = blank(input.url);
  const resolved = url ? resolveJobUrl(url) ?? null : null;
  if (url && !resolved) throw new Error(`"url" must be an http(s) URL`);
  let gigKey = blank(input.gigKey);
  if (!url && !gigKey && !(blank(input.company) && blank(input.title))) {
    throw new Error("give a job url, a gig key, or a company and title to check");
  }

  const gigs = db.prepare("SELECT key, url, apply_url, title, company FROM gigs ORDER BY key").all() as unknown as {
    key: string; url: string; apply_url: string | null; title: string; company: string | null;
  }[];
  let wanted = linkedJobIdentities(resolved?.identities ?? [], { db });
  let gig = gigKey ? gigs.find((g) => g.key === gigKey) : undefined;
  if (gigKey && !gig) throw new Error(`no gig with key "${gigKey}"`);
  if (!gig && wanted.size > 0) {
    // The stored gig the URL names (by the same ATS job or listing), so a repost found by URL alone still gets its employer and title.
    gig = gigs.find((g) => [...jobIdentities(g.url)].some((id) => wanted.has(id)));
    gigKey = gig?.key ?? null;
  }
  if (gig) wanted = linkedJobIdentities([...wanted, ...jobIdentities(gig.url, gig.apply_url)], { db });
  const company = blank(input.company) ?? blank(gig?.company) ?? null;
  // A gig with no company is matched under the employer its URLs name. That
  // name stays inside the match: it is never returned, stored or capped on.
  const matchCompany = company ?? companyFromJobUrl(gig?.apply_url) ?? companyFromJobUrl(gig?.url) ??
    companyFromJobUrl(resolved?.ats?.url ?? resolved?.url);
  const title = blank(input.title) ?? gig?.title ?? null;

  const rows = db
    .prepare(
      `SELECT applications.gig_key, applications.channel, applications.submitted_at, applications.stage,
              applications.ats_url, applications.board_url, gigs.title, gigs.company, gigs.url, gigs.apply_url
       FROM applications JOIN gigs ON gigs.key = applications.gig_key
       ORDER BY applications.submitted_at, applications.gig_key`,
    )
    .all() as unknown as Row[];

  const sameJob: PriorApplication[] = [];
  const sameTitle: PriorApplication[] = [];
  const similarTitle: PriorApplication[] = [];
  const found = (row: Row, match: PriorApplication["match"], matchedOn: string): PriorApplication => ({
    gigKey: row.gig_key,
    match,
    matchedOn,
    channel: row.channel,
    title: row.title,
    company: row.company,
    submittedAt: row.submitted_at,
    stage: row.stage,
    atsUrl: row.ats_url,
    boardUrl: row.board_url,
    gigUrl: row.url,
    inFlight: false,
  });
  for (const row of rows) {
    if (gigKey && row.gig_key === gigKey) {
      sameJob.push(found(row, "same-job", "gig"));
      continue;
    }
    const shared = [...jobIdentities(row.url, row.ats_url, row.board_url)].find((id) => wanted.has(id));
    if (shared) {
      sameJob.push(found(row, "same-job", shared));
      continue;
    }
    // An unreadable date is treated as recent: the application still counts.
    const submitted = Number.isNaN(Date.parse(row.submitted_at)) ? new Date(nowMs).toISOString() : new Date(row.submitted_at).toISOString();
    if (!title || submitted <= cutoff) continue;
    const other = { company: blank(row.company) ?? companyFromJobUrl(row.ats_url) ?? companyFromJobUrl(row.apply_url) ?? companyFromJobUrl(row.url), role: row.title };
    if (sameCompanyRole({ company: matchCompany, role: title }, other)) {
      sameTitle.push(found(row, "same-employer-title", "company+title"));
    } else if (similarCompanyRole({ company: matchCompany, role: title }, other)) {
      similarTitle.push(found(row, "similar-title", "company+similar-title"));
    }
  }

  // No gig named by URL, but an application recorded with this ATS or board URL: that application's gig is this job.
  if (!gigKey && sameJob.length > 0) gigKey = sameJob[0]!.gigKey;
  const prior = [...sameJob, ...sameTitle, ...similarTitle];
  // The result log and the apply queue: a submitted attempt on this gig, or a copy another lane is sending right now.
  if (gigKey && title) {
    const dup = findDuplicateApplication({ gigKey, company, role: title }, { db, now: opts.now, windowDays });
    if (dup && !prior.some((p) => p.gigKey === dup.gigKey)) {
      prior.push({
        gigKey: dup.gigKey,
        match: dup.gigKey === gigKey ? "same-job" : "same-employer-title",
        matchedOn: dup.gigKey === gigKey ? "gig" : "company+title",
        channel: dup.channel,
        title: dup.title,
        company: dup.company,
        submittedAt: dup.submittedAt,
        stage: null,
        atsUrl: null,
        boardUrl: null,
        gigUrl: gigs.find((g) => g.key === dup.gigKey)?.url ?? null,
        inFlight: dup.inFlight,
      });
    }
  }
  return { alreadyApplied: prior.length > 0, priorApplications: prior, resolved, gigKey, company, title };
}

/** One line per earlier application, for a CLI or a tool reason. */
export function describePriorApplication(p: PriorApplication): string {
  const what = `${p.title}${p.company ? ` at ${p.company}` : ""}`;
  const when = p.inFlight ? "in flight" : p.submittedAt ? `on ${p.submittedAt.slice(0, 10)}` : "earlier";
  const why = p.match === "same-job" ? `same job (${p.matchedOn})` : p.match === "similar-title" ? "same employer, similar title" : "same employer and title";
  return `already applied: ${what} via ${p.channel} ${when} [${why}, gig ${p.gigKey}]`;
}
