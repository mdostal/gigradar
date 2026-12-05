import type { Page } from "playwright";
import type { SourceConfig } from "../types.js";
import { withBrowserSession } from "../auth/browser-session.js";
import { sessionBackendFrom, type SessionBackend } from "../auth/session-backend.js";
import { SOURCE_ORIGINS } from "../sources/origins.js";
import { isAuthenticatedWellfound } from "../sources/wellfound.js";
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
 * stored gig by that id before company and title are ever compared. Text
 * after a row's four known fields is kept as `deadlineText`.
 */
const APPLICATIONS_URL = "https://wellfound.com/jobs/applications";
const ARCHIVED_APPLICATIONS_URL = "https://wellfound.com/jobs/applications/archived";
const ALLOWED_ORIGINS = SOURCE_ORIGINS["wellfound"]!;

/** One applications-page anchor, as scraped. */
export interface ApplicationStatusRow {
  company: string;
  title: string;
  statusLabel: string;
  updatedText: string;
  /** Any text the row shows after its four known fields ("Assessment deadline: ..."). */
  deadlineText?: string;
  /** The row's real href, e.g. "/jobs/applications/985900737-4618021" or ".../archived/985900737-4618021". */
  href: string;
}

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

/** A scraped anchor as a tracker row. */
export function toTrackerRow(row: ApplicationStatusRow): TrackerRow {
  const out: TrackerRow = { company: row.company, title: row.title, stageLabel: row.statusLabel, updatedText: row.updatedText };
  if (row.deadlineText) out.deadlineText = row.deadlineText;
  if (row.href.trim().length > 0) {
    out.applicationUrl = `https://wellfound.com${row.href}`;
    out.list = row.href.startsWith("/jobs/applications/archived/") ? "archived" : "ongoing";
    const jobId = jobIdFromApplicationHref(row.href);
    if (jobId) out.jobId = jobId;
  }
  return out;
}

/**
 * Extracts every application-status row from one applications page (either
 * `/jobs/applications` or `/jobs/applications/archived`) via a leaf-text-
 * node walk — same technique as ateam.ts's/gofractional.ts's own
 * scrape functions (no stable CSS-module class name survives a rebuild;
 * reading visible text in document order does). Live-verified real order
 * per row: `[company, title, statusLabel, updatedText]` — the row's own
 * status "badge" `<div>` is empty (no text), so it contributes nothing and
 * never shifts this ordering.
 */
export async function scrapeApplicationStatuses(page: Page): Promise<ApplicationStatusRow[]> {
  await page.waitForLoadState("networkidle", { timeout: 10000 }).catch(() => {});
  // "networkidle" alone is not a reliable signal the rows have actually
  // rendered -- see gofractional.ts's own scrapeApplicationStatuses()
  // for the live-verified false-empty-scrape this guards against (same
  // pattern, same fix). A timeout here just means zero real rows exist.
  await page.waitForSelector('a[href^="/jobs/applications/"]', { timeout: 15000 }).catch(() => {});
  return page.evaluate(() => {
    // The "Ongoing"/"Archived" tab nav links themselves (bare
    // "/jobs/applications" or "/jobs/applications/archived", no trailing
    // "/{id}") also match this prefix — live-observed 2026-09-01 producing
    // an empty-everything row. Excluded here rather than left to fall
    // through to unknownStatusLabel, since it's not a real application row
    // at all.
    const anchors = [...document.querySelectorAll<HTMLAnchorElement>('a[href^="/jobs/applications/"]')].filter((a) => {
      const href = a.getAttribute("href") ?? "";
      return href !== "/jobs/applications" && href !== "/jobs/applications/archived";
    });
    return anchors.map((anchor) => {
      const texts = [...anchor.querySelectorAll("*")]
        .filter((el) => el.children.length === 0 && (el.textContent ?? "").trim().length > 0)
        .map((el) => (el.textContent ?? "").trim());
      const deadlineText = texts.slice(4).join(" ");
      return {
        ...(deadlineText && { deadlineText }),
        company: texts[0] ?? "",
        title: texts[1] ?? "",
        statusLabel: texts[2] ?? "",
        updatedText: texts[3] ?? "",
        href: anchor.getAttribute("href") ?? "",
      };
    });
  });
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

async function fetchApplicationsPage(url: string, sessionStatePath: string | undefined, sessionBackend: SessionBackend): Promise<ApplicationStatusRow[]> {
  return withBrowserSession(
    {
      sourceId: "wellfound",
      storageStatePathSetting: sessionStatePath,
      sessionBackend,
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
  const sessionStatePath = sessionBackend === "local" ? sessionStatePathFrom(cfg) : undefined;

  const [ongoing, archived] = await Promise.all([
    fetchApplicationsPage(APPLICATIONS_URL, sessionStatePath, sessionBackend),
    fetchApplicationsPage(ARCHIVED_APPLICATIONS_URL, sessionStatePath, sessionBackend),
  ]);
  return [...ongoing, ...archived].map(toTrackerRow);
}

export const wellfoundTracker: StatusTracker = {
  id: "wellfound",
  label: "Wellfound",
  auth: "browser-session",
  listUrl: APPLICATIONS_URL,
  labels: LABELS,
  fetchApplications,
  jobIdFromUrl: jobIdFromListingUrl,
};
