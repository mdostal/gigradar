import { braintrustCompany } from "./braintrust-company.js";
import type { Source } from "./source.js";
import type { Gig, SourceConfig } from "../types.js";
import { registerSource } from "./source.js";

/**
 * Braintrust (app.usebraintrust.com) — a public, no-login talent marketplace.
 * Its job board is a client-rendered SPA (no SSR job data, no __NEXT_DATA__),
 * but the SPA itself is backed by a plain, unauthenticated JSON REST API at
 * `/api/jobs/` that a Node `fetch()` hits directly with no cookies, API key,
 * or special headers — confirmed live against the real site while building
 * this adapter (see the "manual live verification" note in the PR/commit
 * description for the exact run). That's why `auth: "none"` here is accurate
 * rather than aspirational.
 *
 * Deliberately scoped to the LIST endpoint only (no per-job `/api/jobs/{id}/`
 * detail fetch): the list already carries every field this adapter maps —
 * title, employer, budget, hours, role, created — and the only thing the
 * detail endpoint adds is a long HTML `description`. Skipping it keeps one
 * scan at O(pages) requests instead of O(jobs), which matters once several role
 * categories are scanned. `Gig.description` is optional; leaving it unset here
 * is "unknown", not fabricated.
 */

const API_BASE = "https://app.usebraintrust.com/api/jobs/";
const JOB_URL_BASE = "https://app.usebraintrust.com/jobs/";

/*
 * Braintrust's job board is split into role categories (Engineering = 5,
 * Design = 3, Marketing = 8, Data = 12, ...). With no `settings.roleIds`
 * configured, this adapter reads the unfiltered `/api/jobs/` listing, which
 * covers every category (confirmed live: the unfiltered list returns
 * Engineering, Design, Marketing, Finance, HR and more in one paged feed).
 * It used to default to Engineering only, so leadership, product and data
 * roles were never seen. `settings.roleIds` narrows the scan to the listed
 * categories; Braintrust's `/api/roles/` taxonomy endpoint now needs a
 * signed-in session, so the ids are configured rather than discovered.
 */

/**
 * Hard ceiling on pages followed per listing. Purely a runaway-loop guard
 * (a `next` cursor that never terminates would otherwise hang a scan
 * forever) — not expected to ever bind against Braintrust's real page
 * counts (the all-categories listing was 9 pages of 20 when last checked).
 */
const MAX_PAGES_PER_LISTING = 50;

interface BraintrustEmployer {
  name: string;
}

interface BraintrustRole {
  id: number;
  name: string;
}

interface BraintrustJobListItem {
  id: number;
  title: string;
  employer: BraintrustEmployer | null;
  budget_minimum_usd: string | null;
  budget_maximum_usd: string | null;
  payment_type: string; // "hourly" | "annual" | "per_task" observed live
  created: string; // ISO datetime
  expected_hours_per_week: number | null;
  role: BraintrustRole;
  job_type: string; // "freelance" | "direct_hire" observed live
  contract_type: string;
}

interface BraintrustJobsPage {
  count: number;
  next: string | null;
  previous: string | null;
  results: BraintrustJobListItem[];
}

function isBraintrustJobsPage(body: unknown): body is BraintrustJobsPage {
  return (
    typeof body === "object" &&
    body !== null &&
    Array.isArray((body as { results?: unknown }).results)
  );
}

function parseUsd(raw: string | null): number | undefined {
  if (raw == null) return undefined;
  const n = Number(raw);
  return Number.isFinite(n) ? n : undefined;
}

/**
 * Braintrust's `payment_type` is "hourly" | "annual" | "per_task" (observed
 * live). Only the first two map cleanly onto Gig.rate's "hour" | "year" —
 * "per_task" has no honest per-hour/month/year equivalent, so rate is left
 * unknown rather than guessed (ARCHITECTURE.md rule 5: no fabricated data).
 */
function toRate(job: BraintrustJobListItem): Gig["rate"] {
  const min = parseUsd(job.budget_minimum_usd);
  const max = parseUsd(job.budget_maximum_usd);
  if (min === undefined && max === undefined) return undefined;
  if (job.payment_type === "hourly") return { min, max, unit: "hour" };
  if (job.payment_type === "annual") return { min, max, unit: "year" };
  return undefined;
}

function toGig(job: BraintrustJobListItem): Gig {
  return {
    sourceId: "braintrust",
    externalId: String(job.id),
    title: job.title,
    company: braintrustCompany(job),
    // The real per-listing page — confirmed live to 200 and to render the
    // matching job client-side, never a search/listing URL.
    url: `${JOB_URL_BASE}${job.id}/`,
    rate: toRate(job),
    weeklyHours: job.expected_hours_per_week ?? undefined,
    // Braintrust's public API exposes neither a remote flag nor a real
    // contract-to-hire concept: `job_type` is only "freelance" | "direct_hire",
    // and at least one live "direct_hire" listing observed while building this
    // adapter was explicitly hybrid/on-site — so job_type is not a safe proxy
    // for either field. Left unset (unknown) rather than guessed.
    postedAt: job.created.slice(0, 10),
    raw: job,
  };
}

async function fetchJobsPage(url: string): Promise<BraintrustJobsPage> {
  let res: Response;
  try {
    res = await fetch(url, { headers: { accept: "application/json" } });
  } catch (e) {
    throw new Error(
      `braintrust: network error fetching ${url}: ${e instanceof Error ? e.message : String(e)}`,
    );
  }
  if (!res.ok) {
    throw new Error(`braintrust: fetch failed for ${url}: HTTP ${res.status} ${res.statusText}`);
  }
  const body: unknown = await res.json();
  if (!isBraintrustJobsPage(body)) {
    throw new Error(`braintrust: unexpected response shape from ${url} (no results[] array)`);
  }
  return body;
}

/** Every job on one listing (all categories when `roleId` is undefined), following `next` to the end. */
async function fetchListing(roleId: number | undefined): Promise<BraintrustJobListItem[]> {
  const label = roleId === undefined ? "all-categories listing" : `role ${roleId}`;
  const items: BraintrustJobListItem[] = [];
  let url: string | null = roleId === undefined ? API_BASE : `${API_BASE}?role=${roleId}`;
  let pages = 0;
  while (url) {
    pages += 1;
    if (pages > MAX_PAGES_PER_LISTING) {
      throw new Error(
        `braintrust: ${label} exceeded ${MAX_PAGES_PER_LISTING} pages without a null "next" — aborting instead of looping forever`,
      );
    }
    const page: BraintrustJobsPage = await fetchJobsPage(url);
    items.push(...page.results);
    // The API's own `next` link comes back as http:// even though the site
    // is https-only end to end; upgrade it so every hop stays encrypted.
    url = page.next ? page.next.replace(/^http:\/\//, "https://") : null;
  }
  return items;
}

/**
 * The configured role categories, or `undefined` for "every category".
 * Accepts numbers or numeric strings (a hand-edited config may quote them);
 * anything else is ignored, and an empty or unusable list means all.
 */
export function roleIdsFrom(cfg: SourceConfig): number[] | undefined {
  const configured = cfg.settings?.roleIds;
  if (!Array.isArray(configured)) return undefined;
  const ids = configured
    .map((v) => (typeof v === "string" && v.trim() !== "" ? Number(v) : v))
    .filter((v): v is number => typeof v === "number" && Number.isInteger(v) && v > 0);
  return ids.length > 0 ? [...new Set(ids)] : undefined;
}

export const braintrustSource: Source = {
  id: "braintrust",
  label: "Braintrust",
  auth: "none",
  // application-format-coverage-per-source story — REAL research against
  // Braintrust's own public support article ("Guide: Getting a Job on
  // Braintrust"): applying is described as "click Apply, set your hourly
  // rate and availability, answer any questions the employer has, and
  // attach any files you would like to" — a bid made of discrete fields
  // (rate, availability, screening-question answers, attachments), not a
  // free-text pitch or letter. Matches this codebase's "form-fields" shape
  // (see linkedin.ts), not "proposal" or "cover-letter".
  applicationFormat: "form-fields",
  async fetch(cfg: SourceConfig): Promise<Gig[]> {
    const roleIds = roleIdsFrom(cfg);
    const listings: (number | undefined)[] = roleIds ?? [undefined];
    // Dedup by Braintrust's own numeric job id, keeping the last-fetched
    // copy: a job can show up under more than one configured role, and a
    // paged listing can repeat a row when new jobs shift the pages mid-scan.
    const byId = new Map<number, BraintrustJobListItem>();
    for (const roleId of listings) {
      const items = await fetchListing(roleId);
      for (const item of items) byId.set(item.id, item);
    }
    return [...byId.values()].map(toGig);
  },
};

registerSource(braintrustSource);
