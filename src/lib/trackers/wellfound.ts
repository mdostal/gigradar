import type { Page } from "playwright";
import type { SourceConfig } from "../types.js";
import { withBrowserSession } from "../auth/browser-session.js";
import { sessionBackendFrom, type SessionBackend } from "../auth/session-backend.js";
import { SOURCE_ORIGINS } from "../sources/origins.js";
import { isAuthenticatedWellfound } from "../sources/wellfound.js";
import { cdpUrlFrom, pageExtractor } from "./extract.js";
import type { StatusTracker, TrackerLabel, TrackerRow } from "./tracker.js";

/**
 * Wellfound's status tracker (#289; first built as a hand-wired reconciler,
 * live-verified 2026-08-31). This file reads the board and says what its
 * labels mean; matching and writing is `reconcileTrackerRows()`.
 *
 * REAL PAGE SHAPE. Two pages: `/jobs/applications` ("Ongoing") and
 * `/jobs/applications/archived` ("Archived"). Each row is a real
 * `<a href="/jobs/applications/<applicationId>-<jobListingId>">` (archived:
 * `/jobs/applications/archived/<applicationId>-<jobListingId>`). The number
 * after the dash is the job listing's id, the same number that leads the
 * listing's own `/jobs/<jobListingId>-<slug>` URL, so a row is matched to a
 * stored gig by that id before company and title are ever compared.
 */
const APPLICATIONS_URL = "https://wellfound.com/jobs/applications";
const ARCHIVED_APPLICATIONS_URL = "https://wellfound.com/jobs/applications/archived";
const ALLOWED_ORIGINS = SOURCE_ORIGINS["wellfound"]!;

/**
 * Wellfound's label -> what it means. "pending" and "expired" are
 * LIVE-VERIFIED (2026-08-31): "Expired" is an application the company never
 * answered before the listing lapsed. The rest are reasonable, UNVERIFIED
 * guesses. A label missing here is reported in `unknownLabels` and kept
 * verbatim.
 */
const LABELS: Readonly<Record<string, TrackerLabel>> = {
  pending: { stage: "applied" },
  expired: { stage: "expired" },
  rejected: { stage: "rejected" },
  declined: { stage: "rejected" },
  withdrawn: { stage: "withdrawn" },
  interview: { stage: "interview" },
  interviewing: { stage: "interview" },
};

/** The job listing id that ends an application href ("/jobs/applications/985900737-4618021" -> "4618021"). */
export function jobIdFromApplicationHref(href: string): string | undefined {
  return href.match(/^\/jobs\/applications\/(?:archived\/)?\d+-(\d+)\/?$/)?.[1];
}

/** The job listing id that leads a listing URL ("https://wellfound.com/jobs/4618021-founding-cto" -> "4618021"). */
export function jobIdFromListingUrl(url: string): string | undefined {
  try {
    const parsed = new URL(url);
    if (!/^(?:www\.)?wellfound\.com$/.test(parsed.hostname)) return undefined;
    return parsed.pathname.match(/^\/jobs\/(\d+)(?:-[^/]*)?\/?$/)?.[1];
  } catch {
    return undefined;
  }
}

/** Fills in what an application URL implies: which list the row is on and the job listing's id. */
function normalizeRow(row: TrackerRow): TrackerRow {
  if (!row.applicationUrl) return row;
  let href: string;
  try {
    href = new URL(row.applicationUrl).pathname;
  } catch {
    return row;
  }
  const out: TrackerRow = { ...row, list: row.list ?? (href.startsWith("/jobs/applications/archived/") ? "archived" : "ongoing") };
  const jobId = row.jobId ?? jobIdFromApplicationHref(href);
  if (jobId) out.jobId = jobId;
  return out;
}

/**
 * Every application row in one applications page (either
 * `/jobs/applications` or `/jobs/applications/archived`), by a leaf-text
 * walk: no CSS-module class name survives a rebuild, visible text in
 * document order does. Live-verified order per row: `[company, title,
 * statusLabel, updatedText]`; the row's status "badge" `<div>` is empty, so
 * it never shifts that order.
 *
 * The "Ongoing"/"Archived" tab links (bare `/jobs/applications` and
 * `/jobs/applications/archived`, no trailing id) match the same prefix and
 * are not rows (live-observed 2026-09-01 producing an empty row).
 *
 * Shipped to the page as text: must stand alone (see extract.ts).
 */
export function extractWellfoundRows(doc: Document): TrackerRow[] {
  const rows: TrackerRow[] = [];
  for (const anchor of doc.querySelectorAll('a[href^="/jobs/applications/"]')) {
    const href = anchor.getAttribute("href") ?? "";
    if (href === "/jobs/applications/archived" || href === "/jobs/applications/") continue;
    const texts: string[] = [];
    for (const el of anchor.querySelectorAll("*")) {
      const text = (el.textContent ?? "").trim();
      if (el.children.length === 0 && text.length > 0) texts.push(text);
    }
    const deadlineText = texts.slice(4).join(" ");
    rows.push({
      ...(deadlineText && { deadlineText }),
      company: texts[0] ?? "",
      title: texts[1] ?? "",
      stageLabel: texts[2] ?? "",
      updatedText: texts[3] ?? "",
      applicationUrl: "https://wellfound.com" + href,
    });
  }
  return rows;
}

const EXTRACTOR = pageExtractor(extractWellfoundRows);

/** Waits for the list to render, then reads it with the page-side extractor. */
export async function scrapeApplicationStatuses(page: Page): Promise<TrackerRow[]> {
  await page.waitForLoadState("networkidle", { timeout: 10000 }).catch(() => {});
  // "networkidle" alone is not a reliable sign the rows have rendered (see
  // gofractional.ts's scrapeApplicationStatuses() for the live-verified
  // false-empty read this guards against). A timeout here just means the
  // list is empty.
  await page.waitForSelector('a[href^="/jobs/applications/"]', { timeout: 15000 }).catch(() => {});
  return page.evaluate<TrackerRow[]>(EXTRACTOR.script);
}

/** Required only for the "local" (default) session backend -- same convention as every other browser-session adapter's own sessionStatePathFrom(). */
function sessionStatePathFrom(cfg: SourceConfig): string {
  const configured = cfg.settings?.sessionStatePath;
  if (typeof configured !== "string" || configured.length === 0) {
    throw new Error(
      'wellfound tracker: source "wellfound" is missing settings.sessionStatePath. ' +
        "Set it to a storageState file path (or an \"env:VAR_NAME\" reference) — see docs/ARCHITECTURE.md's browser-session section.",
    );
  }
  return configured;
}

async function fetchApplicationsPage(url: string, sessionStatePath: string | undefined, sessionBackend: SessionBackend, cdpUrl: string | undefined): Promise<TrackerRow[]> {
  return withBrowserSession(
    {
      sourceId: "wellfound",
      storageStatePathSetting: sessionStatePath,
      sessionBackend,
      cdpUrl,
      allowedOrigins: [...ALLOWED_ORIGINS],
      url,
      isAuthenticated: isAuthenticatedWellfound,
      // true-embedded-browser epic: false even though this CAN be
      // triggered by a real button click (SyncStatusButton) -- a human
      // clicking "Sync" expects a background data refresh, not a surprise
      // headed browser window. See withBrowserSession()'s own attended
      // doc comment and design-discussion.md's own framing (status
      // reconciliation is unattended-style regardless of trigger source).
      attended: false,
    },
    (page) => scrapeApplicationStatuses(page),
  );
}

/** Reads both applications pages with the configured Wellfound session. Throws when the session is not signed in. */
async function fetchApplications(cfg: SourceConfig): Promise<TrackerRow[]> {
  const sessionBackend = sessionBackendFrom(cfg);
  // settings.cdpUrl: read the page in a browser that is already running
  // and signed in. No stored session is needed then.
  const cdpUrl = cdpUrlFrom(cfg);
  const sessionStatePath = sessionBackend === "local" && !cdpUrl ? sessionStatePathFrom(cfg) : undefined;

  const [ongoing, archived] = await Promise.all([
    fetchApplicationsPage(APPLICATIONS_URL, sessionStatePath, sessionBackend, cdpUrl),
    fetchApplicationsPage(ARCHIVED_APPLICATIONS_URL, sessionStatePath, sessionBackend, cdpUrl),
  ]);
  return [...ongoing, ...archived];
}

export const wellfoundTracker: StatusTracker = {
  id: "wellfound",
  label: "Wellfound",
  auth: "browser-session",
  listUrl: APPLICATIONS_URL,
  pageUrls: [APPLICATIONS_URL, ARCHIVED_APPLICATIONS_URL],
  labels: LABELS,
  fetchApplications,
  parse: EXTRACTOR.parse,
  extractorScript: EXTRACTOR.script,
  normalizeRow,
  jobIdFromUrl: jobIdFromListingUrl,
};
