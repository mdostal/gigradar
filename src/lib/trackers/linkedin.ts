import { parseHTML } from "linkedom";
import { TrackerCountGap } from "./count-gap.js";
import type { Page } from "playwright";
import type { SourceConfig } from "../types.js";
import { withBrowserSession } from "../auth/browser-session.js";
import { sessionBackendFrom } from "../auth/session-backend.js";
import { VerificationChallengeError } from "../sources/verification-challenge.js";
import { cdpUrlFrom } from "./extract.js";
import type { StatusTracker, TrackerLabel, TrackerRow } from "./tracker.js";

/**
 * LinkedIn's job tracker (#291). Seen live 2026-12-04:
 * `/jobs-tracker/?stage=applied`, with tabs for saved, in progress and
 * interview. Ten cards per page and a "Next" pager button. A card links
 * `/jobs/view/<jobId>` and shows the title (sometimes missing), `Company ·
 * Location (Remote|Hybrid|On-site)`, `Applied 16h ago` / `Applied 3mo
 * ago`, `(Posted 1w ago)` / `(Reposted 2d ago)` / `(No longer accepting
 * applications)`, the optional signals `Application viewed` and `Resume
 * downloaded`, and a "Did you hear back? Yes/No" control.
 *
 * Applied, interview, saved and archived addresses were observed signed in
 * (PR #309). The unfinished list's address is `?stage=draft` (read signed
 * in by the owner, 2026-12-05, #327): its tab reads "Draft" on its own page
 * and "In Progress" on the others, and it stays the `in_progress` list
 * here. `?stage=in_progress` (and `in-progress`, `inprogress`) answers with
 * the tabs over an empty body: no card, no "No matches", no error. That
 * shape is a wrong address, never an empty list (`EMPTY_SHELL`). The tabs
 * are checkbox labels that ignore a scripted click, so each list is opened
 * by its address. The selected tab is checked as well as the URL so a
 * fallback page is never attributed to the list that was asked for.
 *
 * LinkedIn is an `auth: "none"` source in this repo (its public job
 * search needs no sign-in); the tracker needs a signed-in browser. Give
 * the `linkedin` source `settings.cdpUrl` (a running, signed-in browser)
 * or `settings.sessionStatePath`, or read the pages in any signed-in
 * browser and import them (`import_tracker_rows`, with `list` naming the
 * tab when a saved page is imported).
 */
const TRACKER_URL = "https://www.linkedin.com/jobs-tracker/";
const ALLOWED_ORIGINS = ["linkedin.com"];

/** List -> its `stage` query value. The unfinished list (`in_progress`) lives at `draft`. */
const TABS = { applied: "applied", interview: "interview", in_progress: "draft", saved: "saved", archived: "archived" } as const;
type Tab = keyof typeof TABS;
const tabUrl = (tab: Tab) => `${TRACKER_URL}?stage=${TABS[tab]}`;

/**
 * The stage label a row gets is its tab's name; the rest are the card's
 * own signals. Viewed, downloaded and closed are things that happened to
 * the application: they are recorded and move no stage.
 */
const LABELS: Readonly<Record<string, TrackerLabel>> = {
  applied: { stage: "applied" },
  interview: { stage: "interview" },
  "application viewed": { event: "application viewed" },
  "resume downloaded": { event: "resume downloaded" },
  "no longer accepting applications": { event: "posting closed" },
};

/** The job id in a LinkedIn job URL ("https://www.linkedin.com/jobs/view/4100200300/" -> "4100200300"). */
export function jobIdFromLinkedInUrl(url: string): string | undefined {
  try {
    const parsed = new URL(url);
    if (!/(^|\.)linkedin\.com$/.test(parsed.hostname)) return undefined;
    return parsed.pathname.match(/^\/jobs\/view\/(?:[^/]*-)?(\d+)\/?$/)?.[1] ?? parsed.searchParams.get("currentJobId")?.match(/^\d+$/)?.[0];
  } catch {
    return undefined;
  }
}

/**
 * Every job card in one page of the tracker. A card is found from its
 * `/jobs/view/<id>` link: the largest element around the link that holds
 * no other job's link. Its text gives the rest:
 * - title: the link's own text (empty when the card shows none);
 * - company: what comes before " · " on the "Company · Location" line;
 * - `updatedText`: "Applied 16h ago", verbatim;
 * - signals: "Application viewed", "Resume downloaded", "No longer
 *   accepting applications", when shown.
 * `list` is the page's tab when the page's address says it.
 *
 * Shipped to the page as text: must stand alone (see extract.ts).
 */
export function extractLinkedInRows(doc: Document, selected?: string): TrackerRow[] {
  // No helper function in here: a named one would not survive being
  // shipped to a page as text (see extract.ts).
  const jobIdIn = /\/jobs\/view\/(?:[^/?#]*-)?(\d+)/;
  let list = selected;
  const address = (doc as unknown as { location?: { search?: string } }).location?.search ?? "";
  const stage = address.match(/[?&]stage=([a-z_-]+)/i);
  if (!list && stage) list = stage[1]!.toLowerCase().replace(/-/g, "_");
  if (list === "draft") list = "in_progress";

  const rows: TrackerRow[] = [];
  const seen: Record<string, boolean> = {};
  for (const link of doc.querySelectorAll('a[href*="/jobs/view/"]')) {
    const jobId = ((link.getAttribute("href") ?? "").match(jobIdIn) ?? [])[1];
    if (!jobId || seen[jobId]) continue;
    seen[jobId] = true;

    let card: Element = link;
    for (let up = link.parentElement; up; up = up.parentElement) {
      let others = false;
      for (const other of up.querySelectorAll('a[href*="/jobs/view/"]')) {
        if (((other.getAttribute("href") ?? "").match(jobIdIn) ?? [])[1] !== jobId) others = true;
      }
      if (others || up.tagName === "BODY") break;
      card = up;
    }

    // The live card (read signed in, 2026-12-04) is one link around the whole
    // card: <a><div><figure/><div><p>title</p><p>company · place</p>...</div></div></a>.
    // The title is the link's first paragraph. A verified job repeats it:
    // <p><span>Title (Verified job)</span><span aria-hidden="true">Title</span></p>.
    let title = "";
    for (const sameJob of card.querySelectorAll('a[href*="/jobs/view/"]')) {
      const heading = sameJob.querySelector("p");
      if (!heading) continue;
      const plain = heading.querySelector('span[aria-hidden="true"]') ?? heading;
      title = (plain.textContent ?? "").replace(/\s+/g, " ").replace(/\s*\(Verified job\)\s*$/i, "").trim();
      if (title) break;
    }
    // An older card: the title is a link of its own, the longest one to the job.
    if (!title) {
      for (const sameJob of card.querySelectorAll('a[href*="/jobs/view/"]')) {
        const text = (sameJob.textContent ?? "").replace(/\s+/g, " ").trim();
        if (text.length > title.length) title = text;
      }
    }
    let company = "";
    for (const el of card.querySelectorAll("*")) {
      if (el.children.length > 0) continue;
      const text = (el.textContent ?? "").replace(/\s+/g, " ").trim();
      if (!company && text.includes(" · ") && text !== title) company = text.split(" · ")[0]!.trim();
    }
    const all = (card.textContent ?? "").replace(/\s+/g, " ");
    const applied = all.match(/Applied\s+(?:\d+\s*(?:mo|[smhdwy])|a\s+\w+|an\s+\w+|just now)[a-z]*(?:\s+ago)?/i);
    const signals: string[] = [];
    if (/Application viewed/i.test(all)) signals.push("Application viewed");
    if (/Resume downloaded/i.test(all)) signals.push("Resume downloaded");
    if (/No longer accepting applications/i.test(all)) signals.push("No longer accepting applications");

    const row: TrackerRow = { company, title, stageLabel: "", jobId, jobUrl: "https://www.linkedin.com/jobs/view/" + jobId + "/" };
    if (applied) row.updatedText = applied[0].trim();
    if (signals.length > 0) row.signals = signals;
    if (list) row.list = list;
    rows.push(row);
  }
  return rows;
}

/** Reads the count from the tab label, and the selected tab from its control. */
export function readLinkedInTabs(doc: Document): { selected?: string; counts: Record<string, number>; tabs: string[] } {
  const counts: Record<string, number> = {};
  const tabs: string[] = [];
  let selected: string | undefined;
  for (const element of doc.querySelectorAll('label, [role="radio"], [role="tab"], a[aria-current]')) {
    const text = (element.textContent ?? "").replace(/\s+/g, " ").trim();
    const match = /^(saved|in progress|draft|applied|interview|archived)(?: *[·(] *([\d,]+)\)?)?$/i.exec(text);
    if (!match) continue;
    // The unfinished list's tab reads "Draft" on its own page and "In Progress" on the others.
    const tab = match[1]!.toLowerCase().replace(" ", "_").replace("draft", "in_progress");
    if (tabs.indexOf(tab) < 0) tabs.push(tab);
    if (match[2]) counts[tab] = Number(match[2].replace(/,/g, ""));
    const id = element.getAttribute("for");
    const control = id ? doc.getElementById(id) : element.querySelector("input");
    if (element.getAttribute("aria-selected") === "true" ||
        element.getAttribute("aria-checked") === "true" ||
        ["true", "page"].includes(element.getAttribute("aria-current") ?? "") ||
        control?.hasAttribute("checked") || (control as HTMLInputElement | null)?.checked) selected = tab;
  }
  return { selected, counts, tabs };
}

// The composed extractor ships two expressions. An anonymous browser-side
// helper avoids esbuild injecting a keepNames helper into the expression.
const TAB_DETAILS_SCRIPT = `(${readLinkedInTabs.toString().replace(/^function readLinkedInTabs\s*\(/, "function(")})(document)`;

function assertTab(requested: string, actual: string | undefined): void {
  if (actual && requested !== actual) {
    throw new Error(`linkedin tracker: requested the ${requested} list but LinkedIn showed the ${actual} list.`);
  }
}

function verifyCount(tab: string, read: number, reported: number | undefined): void {
  if (reported !== undefined && read < reported) {
    throw new TrackerCountGap(read, reported, `linkedin tracker: read ${read} of ${reported} rows reported by the ${tab} list.`);
  }
}

/** The tabs over an empty body: what LinkedIn answers a list address it does not know with. */
function emptyShell(list: string | undefined): Error {
  return new Error(
    `linkedin tracker: the ${list ?? "requested"} list's page shows the tabs and nothing under them (no card and no "No matches"). ` +
      "LinkedIn answers an address it does not know that way, so this is a wrong list address, not an empty list. Nothing was reconciled from it.",
  );
}

function parseSavedPage(html: string, list?: string): TrackerRow[] {
  const doc = parseHTML(html).document as unknown as Document;
  const { selected, counts, tabs } = readLinkedInTabs(doc);
  if (list) assertTab(list, selected);
  const rows = extractLinkedInRows(doc, selected);
  if (rows.length === 0 && tabs.length > 0 && !isPastTheEnd(doc)) throw emptyShell(selected ?? list);
  const actual = selected ?? list;
  if (actual) verifyCount(actual, rows.length, counts[actual]);
  return rows;
}

const EXTRACTOR_SCRIPT = `(${extractLinkedInRows.toString()})(document, ${TAB_DETAILS_SCRIPT}.selected)`;

const AGE_MS: Record<string, number> = { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000, w: 604_800_000, mo: 2_592_000_000, y: 31_536_000_000 };

/** "Applied 16h ago" read at `readAt` -> when that was, to the precision the card gives (a month is 30 days). */
export function appliedAtFrom(text: string, readAt: string): string | undefined {
  const age = text.match(/Applied\s+(\d+)\s*(mo|[smhdwy])/i);
  if (!age) return undefined;
  const at = new Date(readAt).getTime() - Number(age[1]) * AGE_MS[age[2]!.toLowerCase()]!;
  return Number.isFinite(at) ? new Date(at).toISOString() : undefined;
}

const TAB_LABEL: Record<string, string> = { applied: "Applied", interview: "Interview" };

/**
 * Names the row's list when the page did not (a saved page has no
 * address): a card that says "Applied ... ago" is an application; one
 * that does not is not known to be, and is left out. Then the tab's name
 * becomes the stage label, and the applied age becomes a date.
 */
function normalizeRow(row: TrackerRow, ctx: { readAt: string }): TrackerRow {
  const out: TrackerRow = { ...row };
  if (out.list === undefined) out.list = out.updatedText && /^applied/i.test(out.updatedText) ? "applied" : "unknown";
  if (out.stageLabel.trim().length === 0) out.stageLabel = TAB_LABEL[out.list] ?? "";
  if (out.appliedAt === undefined && out.updatedText) {
    const appliedAt = appliedAtFrom(out.updatedText, ctx.readAt);
    if (appliedAt) out.appliedAt = appliedAt;
  }
  if (out.jobId === undefined && out.jobUrl) {
    const jobId = jobIdFromLinkedInUrl(out.jobUrl);
    if (jobId) out.jobId = jobId;
  }
  return out;
}

/** Where LinkedIn sends a browser it wants to check, and where it sends one that is signed out. */
const CHECKPOINT_PATH = /\/checkpoint\/|\/uas\/consumer-captcha|\/challenge\//i;
const SIGN_IN_PATH = /\/login|\/authwall|\/uas\/login|\/signup|\/m\/login/i;

/** Throws on a checkpoint (a person has to clear it); false on a sign-in page. */
function checkAddress(page: Page, asked: string): boolean {
  const at = page.url();
  if (CHECKPOINT_PATH.test(at)) throw new VerificationChallengeError("linkedin", asked);
  return !SIGN_IN_PATH.test(at);
}

/**
 * Presses the pager's "Next" when there is one and it is enabled. Returns
 * whether it was pressed.
 *
 * Shipped to the page as text: must stand alone (see extract.ts).
 */
export function pressNext(doc: Document): boolean {
  for (const button of doc.querySelectorAll("button")) {
    const label = (button.getAttribute("aria-label") ?? "").trim() || (button.textContent ?? "").replace(/\s+/g, " ").trim();
    if (!/^next\b/i.test(label)) continue;
    if (button.hasAttribute("disabled") || button.getAttribute("aria-disabled") === "true") return false;
    (button as unknown as { click(): void }).click();
    return true;
  }
  return false;
}

const NEXT_SCRIPT = `(${pressNext.toString()})(document)`;

/**
 * Whether the page is the tracker's own empty list. On the live site
 * (read signed in, 2026-12-04) "Next" stays enabled on the last page and
 * leads here: the tabs, the words "No matches" and no card.
 *
 * Shipped to the page as text: must stand alone (see extract.ts).
 */
export function isPastTheEnd(doc: Document): boolean {
  if (doc.querySelector('a[href*="/jobs/view/"]')) return false;
  // textContent runs neighbouring elements together, so no word boundaries.
  return /No matches/i.test(doc.body?.textContent ?? "");
}

const PAST_END_SCRIPT = `(${isPastTheEnd.toString()})(document)`;

/** One page turn at a time, at a reader's pace: the wait after each "Next", plus up to as much again. */
const PAGE_PACE_MS = 2500;
/** How long a pressed "Next" may take to show the next page's cards. */
const PAGE_TURN_POLLS = 20;
const PAGE_TURN_POLL_MS = 500;
/** A ceiling on pages per tab (ten cards each). */
const MAX_PAGES = 200;

export interface LinkedInPace {
  /** Milliseconds to wait before reading the page after a turn. */
  pageWaitMs(): number;
}

const HUMAN_PACE: LinkedInPace = { pageWaitMs: () => PAGE_PACE_MS + Math.floor(Math.random() * PAGE_PACE_MS) };

/**
 * Every card of one tab: read the page, press "Next", wait, read again,
 * until there is no enabled "Next" or a turn lands on the empty "No matches"
 * page. Stops with an error, keeping nothing,
 * when a turn lands on a checkpoint or a sign-in page, or when "Next" was
 * pressed and the cards never changed: a partial tab is never returned as
 * the tab.
 */
export async function readTrackerTab(page: Page, tab: string, url: string, pace: LinkedInPace = HUMAN_PACE): Promise<TrackerRow[]> {
  await page.waitForLoadState("networkidle", { timeout: 10000 }).catch(() => {});
  await page.waitForSelector('a[href*="/jobs/view/"]', { timeout: 15000 }).catch(() => {});

  const inspectTab = async () => {
    if (!checkAddress(page, url)) throw new Error(`linkedin tracker: session expired/invalid: LinkedIn asked to sign in while reading the ${tab} tab. Nothing was reconciled from it.`);
    const at = new URL(page.url());
    const route = at.searchParams.get("stage")?.toLowerCase().replace(/-/g, "_").replace(/^draft$/, "in_progress");
    const { selected, counts } = await page.evaluate<ReturnType<typeof readLinkedInTabs>>(TAB_DETAILS_SCRIPT);
    assertTab(tab, route ?? selected ?? "default");
    assertTab(tab, selected);
    return counts[tab];
  };
  let reported = await inspectTab();
  const rows = new Map<string, TrackerRow>();
  let pageRows = await page.evaluate<TrackerRow[]>(EXTRACTOR_SCRIPT);
  // A list with nothing in it says "No matches". Tabs over an empty body is an address LinkedIn does not know.
  if (pageRows.length === 0 && !(await page.evaluate<boolean>(PAST_END_SCRIPT))) {
    const { tabs } = await page.evaluate<ReturnType<typeof readLinkedInTabs>>(TAB_DETAILS_SCRIPT);
    if (tabs.length > 0) throw emptyShell(tab);
  }
  for (let turn = 0; ; turn += 1) {
    for (const row of pageRows) if (row.jobId && !rows.has(row.jobId)) rows.set(row.jobId, { ...row, list: tab });
    if (turn >= MAX_PAGES || !(await page.evaluate<boolean>(NEXT_SCRIPT))) break;

    await page.waitForTimeout(pace.pageWaitMs());
    const before = pageRows.map((r) => r.jobId).join(",");
    let turned = false;
    for (let poll = 0; poll < PAGE_TURN_POLLS && !turned; poll += 1) {
      reported = (await inspectTab()) ?? reported;
      pageRows = await page.evaluate<TrackerRow[]>(EXTRACTOR_SCRIPT);
      turned = pageRows.length > 0 && pageRows.map((r) => r.jobId).join(",") !== before;
      // The page after the last one: the tab was read whole.
      if (!turned && pageRows.length === 0 && (await page.evaluate<boolean>(PAST_END_SCRIPT))) {
        verifyCount(tab, rows.size, reported);
        return [...rows.values()];
      }
      if (!turned) await page.waitForTimeout(PAGE_TURN_POLL_MS);
    }
    if (!turned) verifyCount(tab, rows.size, reported);
    if (!turned) throw new Error(`linkedin tracker: the ${tab} tab did not show its next page after ${rows.size} cards. Nothing was reconciled from it.`);
  }
  verifyCount(tab, rows.size, reported);
  return [...rows.values()];
}

function sessionStatePathFrom(cfg: SourceConfig): string {
  const configured = cfg.settings?.sessionStatePath;
  if (typeof configured !== "string" || configured.length === 0) {
    throw new Error(
      'linkedin tracker: source "linkedin" is missing settings.sessionStatePath (a signed-in storageState file) and settings.cdpUrl (a running, signed-in browser). ' +
        "Set one, or read the tracker pages in a signed-in browser and import them (import_tracker_rows).",
    );
  }
  return configured;
}

/**
 * The `linkedin` source needs no sign-in for its job search, so most
 * installs have it enabled with no session at all. The daily sync runs
 * this tracker only once the owner has given it a way to sign in.
 */
function isConfigured(cfg: SourceConfig): boolean {
  const path = cfg.settings?.sessionStatePath;
  return cdpUrlFrom(cfg) !== undefined || (typeof path === "string" && path.length > 0) || sessionBackendFrom(cfg) === "portunus";
}

/** Reads the tabs one after another, never side by side. */
async function fetchApplications(cfg: SourceConfig): Promise<TrackerRow[]> {
  const sessionBackend = sessionBackendFrom(cfg);
  const cdpUrl = cdpUrlFrom(cfg);
  const sessionStatePath = sessionBackend === "local" && !cdpUrl ? sessionStatePathFrom(cfg) : undefined;

  const rows: TrackerRow[] = [];
  for (const tab of Object.keys(TABS) as Tab[]) {
    const url = tabUrl(tab);
    rows.push(
      ...(await withBrowserSession(
        {
          sourceId: "linkedin",
          storageStatePathSetting: sessionStatePath,
          sessionBackend,
          cdpUrl,
          allowedOrigins: [...ALLOWED_ORIGINS],
          url,
          isAuthenticated: async (page) => checkAddress(page, url),
          attended: false,
        },
        (page) => readTrackerTab(page, tab, url),
      )),
    );
  }
  return rows;
}

export const linkedinTracker: StatusTracker = {
  id: "linkedin",
  label: "LinkedIn",
  auth: "browser-session",
  listUrl: tabUrl("applied"),
  pageUrls: (Object.keys(TABS) as Tab[]).map(tabUrl),
  labels: LABELS,
  // "archived" (a fifth tab on the live page, 2026-12-04) holds closed postings; the page does not say
  // which of them were applied to, so a row from it never records an application.
  lists: { in_progress: "unfinished", saved: "not-applied", archived: "not-applied", unknown: "not-applied" },
  fetchApplications,
  isConfigured,
  parse: parseSavedPage,
  extractorScript: EXTRACTOR_SCRIPT,
  normalizeRow,
  jobIdFromUrl: jobIdFromLinkedInUrl,
};
