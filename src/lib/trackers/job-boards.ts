import { withBrowserSession } from "../auth/browser-session.js";
import { sessionBackendFrom } from "../auth/session-backend.js";
import { SOURCE_ORIGINS } from "../sources/origins.js";
import { checkedBoardExtractor } from "../sources/page-extractor.js";
import { talenthopPages } from "../sources/talenthop-pages.js";
import { boardListingId, jobBoardListing, type JobBoard } from "../store/listing-identity.js";
import type { SourceConfig } from "../types.js";
import { cdpUrlFrom, pageExtractor } from "./extract.js";
import type { StatusTracker, TrackerLabel, TrackerRow } from "./tracker.js";

/**
 * Applied-list trackers for the major job boards (PANT-1963): Indeed,
 * ZipRecruiter, Dice, Glassdoor and Built In. (Wellfound's tracker is
 * trackers/wellfound.ts, live-verified.) Each reads the board's own
 * "applied jobs" page into `TrackerRow`s; matching and stage history are the
 * shared reconciler's job.
 *
 * NOT LIVE-VERIFIED. The list URLs, card markup and status wording are
 * assumptions written against invented fixtures. The reader keys on what
 * is most stable on any board: a link to one of the board's own listings
 * (`jobBoardListing()`), which also gives the row its job id, so a row is
 * matched to a stored gig by id before company and title are compared. A
 * label not in `labels` is reported verbatim by the reconciler, never
 * guessed.
 */

interface BoardList {
  listUrl: string;
  /** The board's registrable domain; job links on any of its hosts count. */
  domain: string;
  /** Matches a listing link's path + query on the board. */
  jobPattern: string;
  requireStatus?: boolean;
}

/**
 * One row per board listing link: the link's card (the largest ancestor
 * that holds no other listing) gives title, employer, status and date.
 * Standalone, shipped to the page as text (see extract.ts).
 */
function extractBoardApplied(doc: Document, list: BoardList): TrackerRow[] {
  // No helper is bound to a name in here: under tsx (esbuild keepNames) a
  // named inner function is wrapped in a helper the page does not have.
  const base = new URL(list.listUrl);
  const jobPattern = new RegExp(list.jobPattern);
  // Every listing link on the page, with its job key, in document order.
  const listings: { anchor: Element; url: URL; key: string; visible: boolean }[] = [];
  for (const anchor of doc.querySelectorAll("a[href]")) {
    let url: URL;
    try {
      url = new URL(anchor.getAttribute("href") ?? "", base);
    } catch {
      continue;
    }
    const host = url.hostname.toLowerCase();
    if (url.protocol !== "https:" || url.username || url.password) continue;
    if (host !== list.domain && !host.endsWith(`.${list.domain}`)) continue;
    const match = `${url.pathname}${url.search}`.match(jobPattern);
    if (!match) continue;
    const key = match.slice(1).find((g) => g !== undefined) ?? url.href;
    listings.push({ anchor, url, key, visible: !anchor.closest("nav, header, footer, [hidden], [aria-hidden=true]") });
  }

  const rows: TrackerRow[] = [];
  const seen = new Set<string>();
  for (const { anchor, url, key, visible } of listings) {
    if (!visible || seen.has(key)) continue;
    let card: Element = anchor;
    while (card.parentElement && card.parentElement !== doc.body) {
      const parent: Element = card.parentElement;
      if (listings.some((other) => other.key !== key && parent.contains(other.anchor))) break;
      card = parent;
      if (card.matches("article, li, tr, [role=row], [data-role=application]")) break;
    }
    const [title, company, stageLabel, updated] = [
      [card.querySelector("[data-role=title]"), anchor, card.querySelector("h2, h3, h4")],
      [card.querySelector("[data-role=company], [class*='company'], [class*='Company'], [class*='employer'], [data-testid*='company']")],
      [card.querySelector("[data-role=status], [role=status], [class*='status'], [class*='Status'], [data-testid*='status']")],
      [card.querySelector("[data-role=updated], time, [class*='date'], [class*='Date'], [class*='updated']")],
    ].map((nodes) => nodes.map((node) => (node?.textContent ?? "").replace(/\s+/g, " ").trim()).find((value) => value.length > 0) ?? "");
    if (!title || (list.requireStatus && !stageLabel)) continue;
    const row: TrackerRow = { company: company!, title, stageLabel: stageLabel!, jobUrl: url.href };
    if (updated) row.updatedText = updated;
    seen.add(key);
    rows.push(row);
  }
  if (list.requireStatus && !rows.length) {
    const content = (doc.querySelector("main") ?? doc.body).cloneNode(true) as Element;
    for (const el of content.querySelectorAll("script,style,nav,[hidden],[aria-hidden=true]")) el.remove();
    if (listings.some((item) => item.visible) || !/\b(?:no (?:tracked jobs|applications|applied jobs|jobs tracked|jobs yet)|you (?:haven[’']t|have not) applied)\b/i.test((content as HTMLElement).innerText.replace(/\s+/g, " "))) {
      throw new Error("Tracker unavailable: no application statuses or explicit empty list");
    }
  }
  return rows;
}

/** Status wording common to the boards' applied lists; each board adds its own. */
const COMMON_LABELS: Readonly<Record<string, TrackerLabel>> = {
  applied: { stage: "applied" },
  "application submitted": { stage: "applied" },
  submitted: { stage: "applied" },
  "application sent": { stage: "applied" },
  viewed: { stage: "viewed" },
  "application viewed": { stage: "viewed" },
  "viewed by employer": { stage: "viewed" },
  "in review": { stage: "viewed" },
  "under review": { stage: "viewed" },
  interviewing: { stage: "interview" },
  interview: { stage: "interview" },
  offer: { stage: "offer" },
  hired: { stage: "offer" },
  "not selected": { stage: "rejected" },
  rejected: { stage: "rejected" },
  "not moving forward": { stage: "rejected" },
  "no longer under consideration": { stage: "rejected" },
  withdrawn: { stage: "withdrawn" },
  expired: { stage: "expired" },
  "job closed": { stage: "expired" },
  closed: { stage: "expired" },
};

/** Text on an applied page that says the list is empty, rather than missing. */
const EMPTY_LIST_TEXT = /\b(?:no applied jobs|no applications(?: yet)?|you haven[’']t applied|you have not applied)\b/i;

interface BoardTrackerSpec {
  id: string;
  /** The configured source whose session this tracker reads. Defaults to `id`. */
  sourceId?: string;
  label: string;
  board: JobBoard | "talenthop";
  domain: string;
  listUrl: string;
  jobPattern: string;
  labels?: Readonly<Record<string, TrackerLabel>>;
}

export function jobBoardTracker(spec: BoardTrackerSpec): StatusTracker {
  const list: BoardList = { listUrl: spec.listUrl, domain: spec.domain, jobPattern: spec.jobPattern, requireStatus: spec.board === "talenthop" };
  const extractor = (list.requireStatus ? checkedBoardExtractor : pageExtractor)(extractBoardApplied, list);
  const sourceId = spec.sourceId ?? spec.id;
  const jobIdFromUrl = (url: string) => {
    if (spec.board === "talenthop") {
      const key = boardListingId(url);
      return key?.startsWith("talenthop:") ? key.slice("talenthop:".length) : undefined;
    }
    const listing = jobBoardListing(url);
    return listing?.board === spec.board ? listing.id : undefined;
  };
  const listPage = new URL(spec.listUrl);
  const onList = (current: string) => {
    const url = URL.parse(current);
    return !!url && url.origin === listPage.origin && url.pathname.replace(/\/$/, "") === listPage.pathname.replace(/\/$/, "");
  };
  return {
    id: spec.id,
    ...(spec.sourceId && { sourceId: spec.sourceId }),
    label: spec.label,
    auth: "browser-session",
    listUrl: spec.listUrl,
    labels: { ...COMMON_LABELS, ...spec.labels },
    parse: extractor.parse,
    extractorScript: extractor.script,
    jobIdFromUrl,
    normalizeRow(row) {
      if (row.jobId) return row;
      const jobId = [row.jobUrl, row.applicationUrl].map((u) => (u ? jobIdFromUrl(u) : undefined)).find(Boolean);
      return jobId ? { ...row, jobId } : row;
    },
    async fetchApplications(cfg: SourceConfig) {
      const sessionBackend = sessionBackendFrom(cfg);
      const configured = cfg.settings?.sessionStatePath;
      const sessionStatePath = typeof configured === "string" && configured.length > 0 ? configured : undefined;
      const cdpUrl = cdpUrlFrom(cfg);
      if (sessionBackend === "local" && !sessionStatePath && !cdpUrl) {
        throw new Error(`${spec.id} tracker: source "${sourceId}" needs settings.sessionStatePath, settings.cdpUrl or a portunus session backend.`);
      }
      const html = await withBrowserSession(
        {
          sourceId,
          storageStatePathSetting: sessionStatePath,
          sessionBackend,
          cdpUrl,
          allowedOrigins: [...(SOURCE_ORIGINS[sourceId] ?? [spec.domain])],
          url: spec.listUrl,
          isAuthenticated: async (page) => onList(page.url()) && !(await page.locator('input[type="password"]:visible').count()),
          attended: false,
        },
        async (page) => {
          await page.waitForLoadState("networkidle", { timeout: 10_000 }).catch(() => {});
          if (!onList(page.url())) throw new Error(`${spec.id} tracker: the board navigated away from its applied list`);
          return page.content();
        },
      );
      const rows = extractor.parse(html);
      if (!list.requireStatus && rows.length === 0 && !EMPTY_LIST_TEXT.test(html.replace(/<[^>]*>/g, " ").replace(/&#39;|&apos;|&rsquo;/g, "'"))) {
        throw new Error(`${spec.id} tracker: found no applications and no empty-list message at ${spec.listUrl} — the page markup this tracker expects may have changed`);
      }
      return rows;
    },
  };
}

// Every list URL below is NOT LIVE-VERIFIED; each matches the platform's
// program page in accounts/platforms.ts.

export const indeedTracker = jobBoardTracker({
  id: "indeed",
  label: "Indeed",
  board: "indeed",
  domain: "indeed.com",
  listUrl: "https://myjobs.indeed.com/applied",
  jobPattern: "[?&](?:jk|vjk)=([0-9a-f]{16})(?:&|$)",
  labels: { "application viewed by employer": { stage: "viewed" }, "employer viewed": { stage: "viewed" } },
});

export const zipRecruiterTracker = jobBoardTracker({
  id: "ziprecruiter",
  label: "ZipRecruiter",
  board: "ziprecruiter",
  domain: "ziprecruiter.com",
  listUrl: "https://www.ziprecruiter.com/candidate/my-jobs/applied",
  jobPattern: "(?:[?&]jid=([A-Za-z0-9_-]{6,64})(?:&|$)|^/(?:ek|k)/l/([A-Za-z0-9_-]{6,64})/?(?:\\?|$))",
  labels: { "great match": { event: "rated a great match" } },
});

export const diceTracker = jobBoardTracker({
  id: "dice",
  label: "Dice",
  board: "dice",
  domain: "dice.com",
  listUrl: "https://www.dice.com/dashboard/jobs/applied",
  jobPattern: "^/(?:job-detail|jobs/detail/[^/]+)/([0-9a-fA-F-]{32,36})/?(?:\\?|$)",
});

export const glassdoorTracker = jobBoardTracker({
  id: "glassdoor",
  label: "Glassdoor",
  board: "glassdoor",
  domain: "glassdoor.com",
  listUrl: "https://www.glassdoor.com/member/jobs/applied",
  jobPattern: "[?&](?:jl|jobListingId)=(\\d{5,})(?:&|$)",
});

export const builtinTracker = jobBoardTracker({
  id: "builtin",
  // The signed-in source holds the session; gigs from the public Built In
  // source share the same numeric job id and are matched by it.
  sourceId: "builtin-signed-in",
  label: "Built In",
  board: "builtin",
  domain: "builtin.com",
  listUrl: "https://builtin.com/my-jobs/applied",
  jobPattern: "^/job/[^/]+/(\\d{3,})/?(?:\\?|$)",
});


export const talenthopTracker = jobBoardTracker({
  id: "talenthop",
  board: "talenthop",
  label: "TalentHop",
  domain: "talenthop.com",
  listUrl: talenthopPages.tracker,
  jobPattern: "^/apply-with-ai/([a-zA-Z0-9_-]+)/?(?:[?]|$)",
});
