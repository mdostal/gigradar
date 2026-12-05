import type { Page } from "playwright";
import type { SourceConfig } from "../types.js";
import { withBrowserSession } from "../auth/browser-session.js";
import { sessionBackendFrom } from "../auth/session-backend.js";
import { SOURCE_ORIGINS } from "../sources/origins.js";
import { isAuthenticatedGoFractional } from "../sources/gofractional.js";
import { cdpUrlFrom, pageExtractor } from "./extract.js";
import type { StatusTracker, TrackerLabel, TrackerRow } from "./tracker.js";

/**
 * Poll timing for isWorkPageHydrated() below — deliberately longer than
 * gofractional.ts's own AUTH_CHECK_POLL_TIMEOUT_MS (5s): live-verified
 * 2026-09-01 (self-healing-persistent-session-fix story) that a
 * Playwright-LAUNCHED Chromium (even with a valid, authenticated session —
 * `isAuthenticatedGoFractional()` returning true) can sit on a degraded,
 * un-hydrated shell (`document.title` stuck at the generic "Go Fractional |
 * Go Fractional" rather than the real, hydrated page's own "Work | Go
 * Fractional") for well past 5 seconds, never rendering the applications
 * table at all — the SAME session navigated via the persistent real-chrome
 * profile (real-chrome.ts) hydrates normally. 12s gives a genuinely slow
 * real hydration a fair chance without hanging indefinitely on a
 * permanently-stuck shell.
 */
const WORK_PAGE_HYDRATION_POLL_TIMEOUT_MS = 12_000;
const WORK_PAGE_HYDRATION_POLL_INTERVAL_MS = 250;

/**
 * "Authenticated" for `/work` specifically means MORE than
 * isAuthenticatedGoFractional()'s own generic "Dashboard nav link present"
 * check (which THIS page shell also satisfies even while stuck un-
 * hydrated — see this file's own WORK_PAGE_HYDRATION_POLL_TIMEOUT_MS doc
 * comment). Requires BOTH: the shared nav check, AND the real, hydrated
 * page's own live-verified title ("Work | Go Fractional" — never the
 * generic "Go Fractional | Go Fractional" shell). A page stuck un-hydrated
 * correctly reports `false` here, which is exactly what triggers
 * browser-session.ts's persistent-real-chrome self-healing retry — the
 * mechanism that actually recovers this case (live-verified).
 */
async function isWorkPageHydrated(page: Page): Promise<boolean> {
  if (!(await isAuthenticatedGoFractional(page))) return false;
  const deadline = Date.now() + WORK_PAGE_HYDRATION_POLL_TIMEOUT_MS;
  for (;;) {
    if ((await page.title()).startsWith("Work")) return true;
    if (Date.now() >= deadline) return false;
    await page.waitForTimeout(WORK_PAGE_HYDRATION_POLL_INTERVAL_MS);
  }
}

/**
 * GoFractional's status tracker (#289; first built as a hand-wired
 * reconciler in the product-review-followups epic, live-verified
 * 2026-08-31). This file reads the board and says what its labels mean;
 * matching rows to stored applications and writing stage history is
 * `reconcileTrackerRows()` (reconcile.ts).
 *
 * LIVE-VERIFIED PAGE SHAPE: `https://app.gofractional.com/work` is the
 * real, logged-in "Work" dashboard (distinct from `app.gofractional.com`'s
 * bare root, which is an EMPLOYER-facing hiring area the owner's talent
 * account gets redirected away from — confirmed live). It renders a
 * `<table>` per status section (observed: "Under Review" containing rows
 * with a "Applied" status badge, and "Archived" containing rows with a
 * "Passed" status badge) — each row is a `role="link"` `<tr>` with NO real
 * `href` (a client-side router click handler, not a real anchor; per-row
 * job IDs are only reachable by actually clicking through, not scraped
 * here). These rows therefore carry no job id or URL, and the shared
 * reconciler matches them by company and normalised title.
 */
const WORK_URL = "https://app.gofractional.com/work";
const ALLOWED_ORIGINS = SOURCE_ORIGINS["gofractional"]!;

/**
 * GoFractional's status-badge text -> what it means. "applied", "under
 * review" and "passed" are LIVE-VERIFIED (the owner's account, 2026-08-31;
 * "Passed" is the board's wording for "the company passed on you"). The
 * rest are reasonable, UNVERIFIED guesses at labels that account did not
 * show. A label missing here is reported in `unknownLabels` and kept
 * verbatim; add it when one turns up.
 */
const LABELS: Readonly<Record<string, TrackerLabel>> = {
  applied: { stage: "applied" },
  "under review": { stage: "applied" },
  passed: { stage: "rejected" },
  rejected: { stage: "rejected" },
  "not selected": { stage: "rejected" },
  declined: { stage: "rejected" },
  withdrawn: { stage: "withdrawn" },
  shortlisted: { stage: "screen" },
  interview: { stage: "interview" },
  interviewing: { stage: "interview" },
};

/**
 * Extracts every application-status row from the `/work` page's DOM.
 * LIVE-VERIFIED table shape: each status section is a `<table>` whose
 * `tbody tr` rows have (in column order) company / job-details (title as
 * the FIRST child `<div>`, category+location as a second) / compensation /
 * status badge / relative-updated-time / a trailing chevron cell. Reads
 * ONLY the first child `<div>` of the job-details cell for `title` —
 * reading the cell's whole `textContent` would concatenate the title with
 * the category/location text right after it (confirmed live).
 *
 * The company cell has the SAME kind of trap: it's not bare text, it's an
 * avatar circle (a `<span>` holding just the company's first initial, e.g.
 * "E") followed by a sibling `<span class="line-clamp-1 ...">` holding the
 * real name — `cells[0].textContent` concatenates both, producing a
 * doubled leading letter ("EEngineering Consulting..."), confirmed live
 * 2026-09-02 (self-healing-persistent-session-fix story's own known
 * follow-up). Reads ONLY that `.line-clamp-1` span, same "target the real
 * text node, don't trust the whole cell" discipline as the title read
 * above — falls back to the full cell's textContent if that class ever
 * disappears, rather than silently returning an empty company name.
 *
 * Shipped to the page as text: must stand alone (see extract.ts).
 */
export function extractGoFractionalRows(doc: Document): TrackerRow[] {
  const rows: TrackerRow[] = [];
  for (const tr of doc.querySelectorAll("table tbody tr")) {
    const cells = [...tr.querySelectorAll("td")];
    if (cells.length < 5) continue;
    const company = (cells[0]?.querySelector(".line-clamp-1")?.textContent ?? cells[0]?.textContent ?? "").trim();
    const titleCell = cells[1];
    const title = (titleCell?.querySelector("div")?.textContent ?? titleCell?.textContent ?? "").trim();
    const stageLabel = (cells[3]?.textContent ?? "").trim();
    const updatedText = (cells[4]?.textContent ?? "").trim();
    const deadlineText = cells.slice(5).map((cell) => cell.textContent?.trim()).filter(Boolean).join(" ");
    const assessmentDomains = Array.from(tr.querySelectorAll("a[href]"), (anchor) => anchor.getAttribute("href") ?? "")
      .filter((href) => href.startsWith("https://")).map((href) => {
        try {
          return new URL(href).hostname;
        } catch {
          return "";
        }
      }).filter(Boolean);
    if (title.length > 0) rows.push({
      company, title, stageLabel, updatedText,
      ...(deadlineText && { deadlineText }),
      ...(assessmentDomains.length > 0 && { assessmentDomains }),
    });
  }
  return rows;
}

const EXTRACTOR = pageExtractor(extractGoFractionalRows);

/** Waits for the table to render, then reads it with the page-side extractor. */
export async function scrapeApplicationStatuses(page: Page): Promise<TrackerRow[]> {
  await page.waitForLoadState("networkidle", { timeout: 10000 }).catch(() => {});
  // "networkidle" alone is not a reliable signal that the table has
  // rendered -- live-verified 2026-09-01: on a freshly launched browser the
  // page can report idle network BEFORE the client-rendered rows appear,
  // giving a false-empty read on an account that has applications. Wait
  // for a real row too; a timeout here just means there are none.
  await page.waitForSelector("table tbody tr", { timeout: 15000 }).catch(() => {});
  return page.evaluate<TrackerRow[]>(EXTRACTOR.script);
}

/** Required only for the "local" (default) session backend -- same convention as every other browser-session adapter's own sessionStatePathFrom(). */
function sessionStatePathFrom(cfg: SourceConfig): string {
  const configured = cfg.settings?.sessionStatePath;
  if (typeof configured !== "string" || configured.length === 0) {
    throw new Error(
      'gofractional tracker: source "gofractional" is missing settings.sessionStatePath. ' +
        "Set it to a storageState file path (or an \"env:VAR_NAME\" reference) — see docs/ARCHITECTURE.md's browser-session section.",
    );
  }
  return configured;
}

/** Reads the `/work` dashboard with the configured GoFractional session. Throws when the session is not signed in. */
async function fetchApplications(cfg: SourceConfig): Promise<TrackerRow[]> {
  const sessionBackend = sessionBackendFrom(cfg);
  // settings.cdpUrl: read the page in a browser that is already running
  // and signed in. No stored session is needed then.
  const cdpUrl = cdpUrlFrom(cfg);
  const sessionStatePath = sessionBackend === "local" && !cdpUrl ? sessionStatePathFrom(cfg) : undefined;

  return withBrowserSession(
    {
      sourceId: "gofractional",
      storageStatePathSetting: sessionStatePath,
      sessionBackend,
      cdpUrl,
      allowedOrigins: [...ALLOWED_ORIGINS],
      url: WORK_URL,
      // isWorkPageHydrated() (this file, above) -- NOT the bare
      // isAuthenticatedGoFractional() -- since the generic nav-link check
      // alone can pass on a degraded, un-hydrated shell (live-verified).
      isAuthenticated: isWorkPageHydrated,
      // false even though a button click can trigger this: a human
      // clicking "Sync" expects a background refresh, not a surprise
      // headed browser window (see withBrowserSession()'s attended doc).
      attended: false,
    },
    (page) => scrapeApplicationStatuses(page),
  );
}

export const gofractionalTracker: StatusTracker = {
  id: "gofractional",
  label: "GoFractional",
  auth: "browser-session",
  listUrl: WORK_URL,
  labels: LABELS,
  fetchApplications,
  parse: EXTRACTOR.parse,
  extractorScript: EXTRACTOR.script,
};
