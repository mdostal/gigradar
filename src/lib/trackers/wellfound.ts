import { TrackerCountGap } from "./count-gap.js";
import { parseHTML } from "linkedom";
import type { Page } from "playwright";
import type { SourceConfig } from "../types.js";
import { withBrowserSession } from "../auth/browser-session.js";
import { sessionBackendFrom, type SessionBackendId } from "../auth/session-backend.js";
import { SOURCE_ORIGINS } from "../sources/origins.js";
import { isAuthenticatedWellfound } from "../sources/wellfound.js";
import { cdpUrlFrom, pageExtractor } from "./extract.js";
import { boardThreadExtractor, readThreadPreviews } from "./thread-extract.js";
import type { StatusTracker, TrackerLabel, TrackerRow, TrackerThreadsPage } from "./tracker.js";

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
 * Wellfound's label -> what it means. Seen live (2026-12-04, and "pending"
 * and "expired" before that on 2026-08-31): `Pending`, `Status Updates
 * Offsite`, `Accepted`, `Not Accepted`, `Expired`.
 * - `Accepted` is the company saying it wants to talk. It is the start of
 *   a conversation, so it is `screen`; it is never an offer.
 * - `Not Accepted` is the rejection.
 * - `Expired` is an application the company never answered before the
 *   listing lapsed.
 * - `Status Updates Offsite` means the company tracks status in its own
 *   system: the stage stays where it is and the fact is recorded.
 * The rest (rejected, declined, withdrawn, interview) are variants not
 * seen live. A label missing here is reported in `unknownLabels` and kept
 * verbatim.
 */
const LABELS: Readonly<Record<string, TrackerLabel>> = {
  pending: { stage: "applied" },
  "status updates offsite": { event: "status tracked offsite" },
  accepted: { stage: "screen" },
  "not accepted": { stage: "rejected" },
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
  const linkedJobId = row.jobUrl ? jobIdFromListingUrl(row.jobUrl) : undefined;
  if (!row.applicationUrl) return linkedJobId ? { ...row, jobId: linkedJobId } : row;
  let href: string;
  try {
    href = new URL(row.applicationUrl).pathname;
  } catch {
    return row;
  }
  const out: TrackerRow = { ...row, list: row.list ?? (href.startsWith("/jobs/applications/archived/") ? "archived" : "ongoing") };
  const jobId = linkedJobId ?? row.jobId ?? jobIdFromApplicationHref(href);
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
  const applicationLinks = 'a[href^="/jobs/applications/"]';
  for (const anchor of doc.querySelectorAll(applicationLinks)) {
    const href = anchor.getAttribute("href") ?? "";
    const applicationUrl = new URL(href, "https://wellfound.com");
    if (!/^\/jobs\/applications\/(?:archived\/)?[^/]+\/?$/.test(applicationUrl.pathname) ||
        /^\/jobs\/applications\/archived\/?$/.test(applicationUrl.pathname)) continue;

    // A separate listing link can sit next to the application anchor. Limit
    // lookup to the row so a link on another application cannot be picked up.
    const parent = anchor.parentElement;
    const row = parent && parent.querySelectorAll(applicationLinks).length === 1 ? parent : anchor;
    let jobUrl: string | undefined;
    for (const link of row.querySelectorAll("a[href]")) {
      const linkHref = link.getAttribute("href") ?? "";
      if (!/^(?:\/jobs\/\d|https:\/\/(?:www\.)?wellfound\.com\/jobs\/\d)/i.test(linkHref)) continue;
      const target = new URL(linkHref, "https://wellfound.com");
      if (/^\/jobs\/\d+(?:-[^/]*)?\/?$/.test(target.pathname)) {
        jobUrl = target.origin + target.pathname;
        break;
      }
    }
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
      ...(deadlineText && { deadlineText }),
      applicationUrl: applicationUrl.origin + applicationUrl.pathname.replace(/\/$/, ""),
      ...(jobUrl && { jobUrl }),
    });
  }
  return rows;
}

const EXTRACTOR = pageExtractor(extractWellfoundRows);

/**
 * The number of applications each list says it holds, read from the
 * "Ongoing" / "Archived" tab links when their text carries a number
 * ("Ongoing 12", "Archived (40)"). NOT live-verified: the tabs were seen
 * live, a count on them was not recorded. A tab with no number gives no
 * count for that list, and the read then rests on the scroll alone.
 *
 * Shipped to the page as text: must stand alone (see extract.ts).
 */
export function reportedWellfoundCounts(doc: Document): { ongoing: number | null; archived: number | null } {
  const counts: { ongoing: number | null; archived: number | null } = { ongoing: null, archived: null };
  for (const anchor of doc.querySelectorAll('a[href="/jobs/applications"], a[href="/jobs/applications/archived"]')) {
    // Only the tab's own name and one number: any other text is not a count.
    const found = (anchor.textContent ?? "").replace(/,/g, "").match(/^\s*(?:ongoing|archived)\s*\(?(\d+)\)?\s*$/i);
    if (!found) continue;
    if (anchor.getAttribute("href") === "/jobs/applications") counts.ongoing = Number(found[1]);
    else counts.archived = Number(found[1]);
  }
  return counts;
}

const COUNTS_SCRIPT = `(${reportedWellfoundCounts.toString()})(document)`;
const SCROLL_SCRIPT = "window.scrollTo(0, document.documentElement.scrollHeight)";

/** The list loads more rows as it is scrolled. Scroll until this many rounds in a row add nothing. */
const STILL_ROUNDS = 3;
/** A ceiling on scrolling, so a page that never settles cannot hold a sync forever. */
const MAX_SCROLL_ROUNDS = 80;
const SCROLL_SETTLE_MS = 800;

function listOf(url: string): "ongoing" | "archived" {
  return url.replace(/[?#].*$/, "").replace(/\/$/, "").endsWith("/archived") ? "archived" : "ongoing";
}

function countMismatch(list: string, read: number, reported: number): Error {
  return new TrackerCountGap(read, reported, `wellfound tracker: read ${read} of the ${reported} applications the ${list} list reports. Nothing was reconciled from it; the list may not have finished loading.`);
}

/**
 * The whole of one applications list: wait for it to render, scroll until
 * it stops growing, and check what was read against the count the page
 * reports. Rows are collected across the rounds by application URL, so a
 * list that drops rows from the page as it scrolls is still read whole. A
 * read that does not match the reported count throws: a partial list is
 * never reconciled as if it were the list.
 */
export async function scrapeApplicationStatuses(page: Page, url: string = APPLICATIONS_URL): Promise<TrackerRow[]> {
  await page.waitForLoadState("networkidle", { timeout: 10000 }).catch(() => {});
  // "networkidle" alone is not a reliable sign the rows have rendered (see
  // gofractional.ts's scrapeApplicationStatuses() for the live-verified
  // false-empty read this guards against). A timeout here just means the
  // list is empty.
  await page.waitForSelector('a[href^="/jobs/applications/"]', { timeout: 15000 }).catch(() => {});

  const seen = new Map<string, TrackerRow>();
  const collect = async (): Promise<boolean> => {
    const before = seen.size;
    for (const row of await page.evaluate<TrackerRow[]>(EXTRACTOR.script)) seen.set(row.applicationUrl ?? `${row.company}|${row.title}`, row);
    return seen.size > before;
  };
  await collect();
  for (let round = 0, still = 0; round < MAX_SCROLL_ROUNDS && still < STILL_ROUNDS; round += 1) {
    await page.evaluate(SCROLL_SCRIPT);
    await page.waitForTimeout(SCROLL_SETTLE_MS);
    still = (await collect()) ? 0 : still + 1;
  }

  const list = listOf(url);
  const reported = (await page.evaluate<{ ongoing: number | null; archived: number | null }>(COUNTS_SCRIPT))[list];
  if (reported !== null && reported > seen.size) throw countMismatch(list, seen.size, reported);
  return [...seen.values()];
}

/**
 * A saved copy of one applications page. Held to the same count as the
 * live read: a page saved before it was scrolled to the end is refused.
 */
function parse(html: string, requestedList?: string): TrackerRow[] {
  const rows = EXTRACTOR.parse(html);
  const list = requestedList === "archived" || (requestedList !== "ongoing" && rows.length > 0 && rows.every((row) => row.applicationUrl?.includes("/jobs/applications/archived/"))) ? "archived" : "ongoing";
  const reported = reportedWellfoundCounts(parseHTML(html).document as unknown as Document)[list];
  if (reported !== null && reported > rows.length) throw countMismatch(list, rows.length, reported);
  return rows;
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

async function fetchApplicationsPage(url: string, sessionStatePath: string | undefined, sessionBackend: SessionBackendId, cdpUrl: string | undefined): Promise<TrackerRow[]> {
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
    (page) => scrapeApplicationStatuses(page, url),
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

const MESSAGES_URL = "https://wellfound.com/jobs/messages";

/** Seen live (PANT-2081, 2026-12-08): with a stale session the inbox address
 * redirects to the public home page, not the sign-in page, so the sign-in
 * check alone passes and the sync reads zero threads. Leaving the inbox path
 * counts as signed out. */
export async function isOnWellfoundMessages(page: Pick<Page, "url" | "title" | "textContent">): Promise<boolean> {
  if (!new URL(page.url()).pathname.startsWith(new URL(MESSAGES_URL).pathname)) return false;
  return isAuthenticatedWellfound(page as Page);
}

// The inbox address is public. The signed-in selectors are covered by invented fixtures.
const THREAD_EXTRACTOR = boardThreadExtractor({
  inbox: MESSAGES_URL,
  thread: '[data-testid="conversation-preview"], [data-testid="conversation"], article',
  link: 'a[href^="/jobs/messages/"]',
  counterpart: '[data-counterpart], [data-testid="conversation-participant"]',
  message: '[data-testid="message"], [data-testid="message-preview"]',
  sender: '[data-sender], [data-testid="message-sender"]',
  excerpt: '[data-message-body], [data-testid="message-text"]',
});

const threads: TrackerThreadsPage = {
  pageUrls: [MESSAGES_URL],
  extractorScript: THREAD_EXTRACTOR.script,
  parse: THREAD_EXTRACTOR.parse,
  fetch: (cfg) => {
    const sessionBackend = sessionBackendFrom(cfg);
    const cdpUrl = cdpUrlFrom(cfg);
    return withBrowserSession({
      sourceId: "wellfound",
      storageStatePathSetting: sessionBackend === "local" && !cdpUrl ? sessionStatePathFrom(cfg) : undefined,
      sessionBackend,
      cdpUrl,
      allowedOrigins: [...ALLOWED_ORIGINS],
      url: MESSAGES_URL,
      isAuthenticated: isOnWellfoundMessages,
      attended: false,
    }, (page) => readThreadPreviews(page, THREAD_EXTRACTOR));
  },
};

export const wellfoundTracker: StatusTracker = {
  id: "wellfound",
  label: "Wellfound",
  auth: "browser-session",
  listUrl: APPLICATIONS_URL,
  pageUrls: [APPLICATIONS_URL, ARCHIVED_APPLICATIONS_URL],
  labels: LABELS,
  threads,
  fetchApplications,
  parse,
  extractorScript: EXTRACTOR.script,
  normalizeRow,
  jobIdFromUrl: jobIdFromListingUrl,
};
