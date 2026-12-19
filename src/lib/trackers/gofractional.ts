import { parseHTML } from "linkedom";
import type { Page } from "playwright";
import { TrackerCountGap, TrackerParseFailed } from "./count-gap.js";
import type { SourceConfig } from "../types.js";
import { withBrowserSession } from "../auth/browser-session.js";
import { sessionBackendFrom } from "../auth/session-backend.js";
import { fetchGoFractionalApplicationsViaMcp, openConnectedBoardMcpClient } from "../board-mcp/gofractional.js";
import { SOURCE_ORIGINS } from "../sources/origins.js";
import { isAuthenticatedGoFractional } from "../sources/gofractional.js";
import { cdpUrlFrom } from "./extract.js";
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
 *
 * PAST JOBS (seen live 2026-12-04): `/work` also has "Past jobs (N)",
 * collapsed behind a button. Each past job shows title, company (often
 * anonymised), `Job ID #<8 chars>`, rate, hours, the label `Not selected`
 * or `Job closed`, and `Updated N months ago`. The Job ID is the suffix of
 * the job's public slug, so a past job is matched to the scanned gig by
 * id, which matters because its company name is often not the real one.
 * NOT live-verified: the markup around that text. The reader finds a past
 * job by its "Job ID #" text and takes the fields in the order above.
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
  // Seen live 2026-12-04 on past jobs: the job was closed with nobody
  // told a decision. The listing lapsed; it is not a rejection.
  "job closed": { stage: "expired" },
  declined: { stage: "rejected" },
  withdrawn: { stage: "withdrawn" },
  shortlisted: { stage: "screen" },
  interview: { stage: "interview" },
  interviewing: { stage: "interview" },
};

/**
 * What one read of the `/work` page found: the rows, how many job rows
 * the page visibly holds (whether or not they could be read), where the
 * page was, and the state of "Past jobs (N)".
 */
export interface GoFractionalPage {
  rows: TrackerRow[];
  /** Job rows the page shows, counted by their marks (a table row, a "Job ID #", a link to a job), not by reading them. */
  jobRows: number;
  /** The page's address, when the document knows it. */
  address: string;
  /** "Past jobs (N)": N, whether the toggle says it is open, and how many past jobs are in the DOM. Null when the page has no such toggle. */
  pastJobs: { reported: number; expanded: boolean; inDom: number } | null;
}

/**
 * Reads the `/work` page in either layout.
 *
 * THE LIST LAYOUT (current, seen live 2026-12-05, #347): the table is
 * gone. Every application, current and past, is a card in a list: a title
 * link (`/work/jobs/...` with "View TITLE at COMPANY" spans, or the public
 * `gofractional.com/job/<slug>-<id>` posting), a meta line `COMPANY ·
 * Category · Location · Job ID #<8 chars>`, the rate, the hours, a status
 * badge and "Updated N ago". Past jobs sit after a "Past jobs (N)" toggle,
 * collapsed by default; when collapsed their cards may or may not be in the
 * DOM. A card is found by its "Job ID #" text, or by a job link when it
 * has none; it is the largest element around that holds no other job.
 * Fields are told apart by what they say (a "$" is the rate, "h a week"
 * the hours, "Updated" the updated text, a words-only piece after the
 * Job ID the badge), never by a class name. A card after the toggle (or
 * inside the region its `aria-controls` names) is a past job.
 *
 * THE TABLE LAYOUT (live-verified 2026-08-31, kept for an account still
 * served it): a `<table>` per status section whose `tbody tr` rows have
 * company (an avatar initial then a `.line-clamp-1` name) / job details
 * (title in the first child `<div>`) / compensation / status badge /
 * updated / trailing cells. These rows carry no job id or link and match
 * by company and title.
 *
 * With `checked`, it also throws when the rows cannot be trusted (see
 * `rowsFromGoFractionalPage()` for the same checks on the Node side): a
 * page with job rows and none read is `parse-failed`, and past jobs the
 * page counts but does not hold are reported, collapsed or short. That is
 * the shipped extractor's mode, so an agent or browser tool running it in
 * the page sees why instead of an empty list.
 *
 * Shipped to the page as text: must stand alone (see extract.ts).
 */
export function readGoFractionalPage(doc: Document, checked = false): GoFractionalPage {
  const rows: TrackerRow[] = [];
  const jobIdIn = /Job ID\s*#\s*([A-Za-z0-9]{8})(?![A-Za-z0-9])/;
  const jobLinkSelector = 'a[href*="/work/jobs/"], a[href*="gofractional.com/job/"]';
  let tableRows = 0;

  for (const tr of doc.querySelectorAll("table tbody tr")) {
    const cells = [...tr.querySelectorAll("td")];
    if (cells.length < 5) continue;
    tableRows += 1;
    const company = (cells[0]?.querySelector(".line-clamp-1")?.textContent ?? cells[0]?.textContent ?? "").trim();
    const titleCell = cells[1];
    const title = (titleCell?.querySelector("div")?.textContent ?? titleCell?.textContent ?? "").trim();
    const stageLabel = (cells[3]?.textContent ?? "").trim();
    const updatedText = (cells[4]?.textContent ?? "").trim();
    if (title.length === 0) continue;
    const row: TrackerRow = { company, title, stageLabel, updatedText };
    const deadlineText = cells.slice(5).map((cell) => cell.textContent?.trim()).filter(Boolean).join(" ");
    if (deadlineText) row.deadlineText = deadlineText;
    const assessmentDomains = Array.from(tr.querySelectorAll("a[href]")).flatMap((anchor) => {
      try {
        const url = new URL(anchor.getAttribute("href") ?? "", "https://app.gofractional.com/work");
        return url.protocol === "https:" ? [url.hostname] : [];
      } catch {
        return [];
      }
    });
    if (assessmentDomains.length) row.assessmentDomains = assessmentDomains;
    const id = (tr.textContent ?? "").match(jobIdIn);
    if (id) row.jobId = id[1]!.toLowerCase();
    rows.push(row);
  }

  // The "Past jobs (N)" toggle, and every element in document order so a
  // card can be placed before or after it.
  const all = [...doc.querySelectorAll("*")];
  let toggle: Element | null = null;
  let reported = 0;
  for (const el of all) {
    if (el.closest("table")) continue;
    const label = (el.textContent ?? "").replace(/\s+/g, " ").trim().match(/^Past jobs\s*\((\d+)\)$/i);
    if (!label) continue;
    // The innermost element that says it: the button, or the heading.
    if (!toggle || toggle.contains(el)) {
      toggle = el;
      reported = Number(label[1]);
    }
  }
  if (toggle) {
    const button = toggle.closest("button, [role=button], summary, [aria-expanded]");
    if (button) toggle = button;
  }
  const toggleAt = toggle ? all.indexOf(toggle) : -1;
  const controls = toggle?.getAttribute("aria-controls");
  const pastRegion = controls ? doc.getElementById(controls) : null;
  const detailsHolder = toggle?.closest("details");

  // Where each card starts: a "Job ID #" leaf, else a job link no card holds.
  const anchors: Element[] = [];
  const seenIds: Record<string, boolean> = {};
  for (const el of all) {
    if (el.children.length > 0 || el.closest("table")) continue;
    const id = (el.textContent ?? "").match(jobIdIn);
    if (!id || seenIds[id[1]!.toLowerCase()]) continue;
    seenIds[id[1]!.toLowerCase()] = true;
    anchors.push(el);
  }
  // A card is the largest element around its start that holds no other
  // job (no second Job ID, no link to another job), no table and not the
  // toggle. A job link no card holds starts a card of its own.
  const cards: Element[] = [];
  const starts: Element[] = [...anchors, ...doc.querySelectorAll(jobLinkSelector)];
  anchors.length = 0;
  for (const start of starts) {
    if (start.closest("table")) continue;
    if (start.matches(jobLinkSelector) && cards.some((held) => held.contains(start))) continue;
    let card: Element = start;
    for (let up = start.parentElement; up && up.tagName !== "BODY"; up = up.parentElement) {
      if (up.querySelector("table, h1, h2") || (toggle && (up === toggle || up.contains(toggle)))) break;
      if (/Past jobs\s*\(\d+\)/i.test(up.textContent ?? "")) break;
      // Count the jobs inside: a link and a Job ID naming the same job count once.
      const ids: Record<string, boolean> = {};
      for (const m of (up.textContent ?? "").matchAll(/Job ID\s*#\s*([A-Za-z0-9]{8})(?![A-Za-z0-9])/g)) ids[m[1]!.toLowerCase()] = true;
      const hrefs: Record<string, boolean> = {};
      for (const a of up.querySelectorAll(jobLinkSelector)) {
        const slugId = (a.getAttribute("href") ?? "").match(/[-/]([A-Za-z0-9]{8})\/?(?:[?#].*)?$/);
        if (!slugId || !ids[slugId[1]!.toLowerCase()]) hrefs[a.getAttribute("href") ?? ""] = true;
      }
      const idCount = Object.keys(ids).length;
      const hrefCount = Object.keys(hrefs).length;
      if ((idCount > 0 ? Math.max(idCount, hrefCount) : hrefCount) > 1) break;
      card = up;
    }
    anchors.push(start);
    cards.push(card);
  }

  let pastInDom = 0;
  for (let i = 0; i < cards.length; i += 1) {
    const card = cards[i]!;
    const anchor = anchors[i]!;
    const idMatch = anchor.matches(jobLinkSelector) ? null : (anchor.textContent ?? "").match(jobIdIn);
    const link = card.querySelector(jobLinkSelector) ?? (card.matches(jobLinkSelector) ? card : null);

    // The meta line: the element holding the Job ID with "·" between its parts.
    let metaLine: Element | null = null;
    if (idMatch) metaLine = (anchor.textContent ?? "").replace(/\s+/g, " ").trim().includes(" · ") ? anchor : anchor.parentElement;
    if (metaLine && !(metaLine.textContent ?? "").replace(/\s+/g, " ").trim().includes(" · ")) metaLine = null;

    let title = "";
    let company = "";
    let applicationUrl = "";
    let jobUrl = "";
    let jobId = idMatch ? idMatch[1]!.toLowerCase() : "";
    if (link) {
      for (const node of link.childNodes) {
        if (node.nodeType === 3) title += node.textContent ?? "";
      }
      title = (title ?? "").replace(/\s+/g, " ").trim() || (link.textContent ?? "").replace(/\s+/g, " ").trim().replace(/^View\s+/i, "");
      for (const span of link.querySelectorAll("span")) {
        const at = (span.textContent ?? "").replace(/\s+/g, " ").trim().match(/^at (.+)$/i);
        if (at) company = at[1]!;
      }
      try {
        const target = new URL(link.getAttribute("href") ?? "", "https://app.gofractional.com/work");
        if (target.protocol === "https:" && target.pathname.indexOf("/job/") === 0) {
          jobUrl = target.origin + target.pathname;
          const slugId = target.pathname.match(/^\/job\/(?:[^/]*-)?([A-Za-z0-9]{8})\/?$/);
          if (!jobId && slugId) jobId = slugId[1]!.toLowerCase();
        } else if (target.protocol === "https:") applicationUrl = target.href;
      } catch {
        applicationUrl = "";
      }
    }
    if (metaLine) {
      const first = (metaLine.textContent ?? "").replace(/\s+/g, " ").trim().split(" · ")[0]!.trim();
      if (first && !jobIdIn.test(first)) company = first;
    }

    // Every other piece of text in the card, in order: an element's own
    // text (outside its children), skipping the link and the meta line.
    const pieces: string[] = [];
    let idAt = -1;
    for (const el of [card, ...card.querySelectorAll("*")]) {
      if (link && (el === link || link.contains(el))) continue;
      if (metaLine && (el === metaLine || metaLine.contains(el))) {
        if (el === metaLine && idAt < 0) idAt = pieces.length;
        continue;
      }
      if (el.getAttribute("aria-hidden") === "true" || el.closest('[aria-hidden="true"]')) continue;
      let own = "";
      for (const node of el.childNodes) if (node.nodeType === 3) own += node.textContent ?? "";
      own = (own ?? "").replace(/\s+/g, " ").trim();
      if (!own) continue;
      if (idAt < 0 && jobIdIn.test(own)) {
        idAt = pieces.length;
        continue;
      }
      pieces.push(own);
    }
    let rate = "";
    let hours = "";
    let updatedText = "";
    const words: { text: string; at: number }[] = [];
    pieces.forEach((piece, at) => {
      if (/^Updated\b/i.test(piece)) updatedText ||= piece;
      else if (/\$|€|£|\/(hr|hour|month|mo|year|yr)\b/i.test(piece)) rate ||= piece;
      else if (/\d/.test(piece) && /\b(h|hrs?|hours?)\b/i.test(piece)) hours ||= piece;
      else if (!/\d/.test(piece)) words.push({ text: piece, at });
    });
    // An older block with no link or meta line: title then company, first.
    if (!title && words.length > 0 && (idAt < 0 || words[0]!.at < idAt)) title = words.shift()!.text;
    if (!company && words.length > 0 && (idAt < 0 || words[0]!.at < idAt)) company = words.shift()!.text;
    // The badge: the last words-only piece after the Job ID, else the last one at all.
    const afterId = words.filter((w) => idAt < 0 || w.at >= idAt);
    const stageLabel = (afterId[afterId.length - 1] ?? words[words.length - 1])?.text ?? "";

    const cardAt = all.indexOf(card);
    const past = Boolean(toggle) && (pastRegion ? pastRegion.contains(card) : detailsHolder ? detailsHolder.contains(card) : cardAt > toggleAt);
    if (!title && !jobId) continue;
    const row: TrackerRow = { company, title, stageLabel };
    if (jobId) row.jobId = jobId;
    if (past) {
      row.list = "past";
      pastInDom += 1;
    }
    if (applicationUrl) row.applicationUrl = applicationUrl;
    if (jobUrl) row.jobUrl = jobUrl;
    if (updatedText) row.updatedText = updatedText;
    if (rate) row.rate = rate;
    if (hours) row.hours = hours;
    rows.push(row);
  }

  let expanded = pastInDom > 0;
  if (toggle) {
    const aria = toggle.getAttribute("aria-expanded");
    if (aria !== null) expanded = aria === "true";
    else if (detailsHolder) expanded = detailsHolder.hasAttribute("open");
  }
  const view = (doc as unknown as { location?: { href?: string } }).location;
  const result: GoFractionalPage = {
    rows,
    jobRows: tableRows + cards.length,
    address: typeof view?.href === "string" && /^https?:/.test(view.href) ? view.href : "",
    pastJobs: toggle ? { reported, expanded, inDom: pastInDom } : null,
  };
  if (checked) {
    const where = result.address || "https://app.gofractional.com/work";
    if (result.jobRows > 0 && rows.length === 0) {
      throw new Error(`parse-failed: ${where} shows ${result.jobRows} job rows and none could be read. The page layout changed; nothing was imported.`);
    }
    if (result.pastJobs && result.pastJobs.reported > pastInDom) {
      if (pastInDom === 0 && !expanded) {
        throw new Error(`past-jobs-collapsed: "Past jobs (${reported})" on ${where} is collapsed and its rows are not in the page. Click it, then run the extractor again.`);
      }
      throw new Error(`count-gap: read ${pastInDom} of ${reported} reported past jobs on ${where}.`);
    }
  }
  return result;
}

const READ_PAGE_SCRIPT = `(${readGoFractionalPage.toString()})(document)`;
const EXTRACTOR_SCRIPT = `(${readGoFractionalPage.toString()})(document, true).rows`;

/**
 * The Node side of `readGoFractionalPage(doc, true)`: the same checks, as the
 * errors the reconciler knows. Rows nobody could read are `parse-failed`
 * with the page address; past jobs the page counts and does not hold are a
 * count gap (a partial run), never an empty or short list.
 */
export function rowsFromGoFractionalPage(page: GoFractionalPage): TrackerRow[] {
  const address = page.address || WORK_URL;
  if (page.jobRows > 0 && page.rows.length === 0) {
    throw new TrackerParseFailed(address, page.jobRows, `gofractional tracker: ${address} shows ${page.jobRows} job rows and none could be read.`);
  }
  const past = page.pastJobs;
  if (past && past.reported > past.inDom) {
    const why = past.inDom === 0 && !past.expanded
      ? `read 0 of ${past.reported} reported past jobs: "Past jobs (${past.reported})" is collapsed and its rows are not in the page; expand it and read the page again.`
      : `read ${past.inDom} of ${past.reported} reported past jobs.`;
    throw new TrackerCountGap(page.rows.length, page.rows.length - past.inDom + past.reported, `gofractional tracker: ${why}`);
  }
  return page.rows;
}

/** Rows from a saved copy of `/work`. Throws as `rowsFromGoFractionalPage()` does. */
function parseGoFractional(html: string): TrackerRow[] {
  return rowsFromGoFractionalPage(readGoFractionalPage(parseHTML(html).document as unknown as Document));
}

/** Rows only, no checks: what the reader made of a document. */
export function extractGoFractionalRows(doc: Document): TrackerRow[] {
  return readGoFractionalPage(doc).rows;
}

/**
 * Opens the "Past jobs (N)" section. Only called when the page counts more
 * past jobs than it holds: rows already in the DOM are read without a click.
 *
 * Shipped to the page as text: must stand alone (see extract.ts).
 */
export function openPastJobs(doc: Document): boolean {
  for (const el of doc.querySelectorAll("button, [role=button], summary, [aria-expanded]")) {
    if (!/^Past jobs\s*\(\d+\)/i.test((el.textContent ?? "").replace(/\s+/g, " ").trim())) continue;
    if (el.getAttribute("aria-expanded") === "true") return false;
    (el as unknown as { click(): void }).click();
    return true;
  }
  return false;
}

const OPEN_PAST_JOBS_SCRIPT = `(${openPastJobs.toString()})(document)`;
const PAST_JOBS_SETTLE_MS = 800;
const PAST_JOBS_POLLS = 10;

/**
 * The job id that ends a public job URL's slug
 * ("https://www.gofractional.com/job/fractional-cto-1a2b3c4d" ->
 * "1a2b3c4d"): the same eight characters a past job shows as its "Job ID".
 * A slug with no id suffix gives its last word when that is eight
 * characters long; it only ever matters when a row carries that very id.
 */
export function jobIdFromGoFractionalUrl(url: string): string | undefined {
  try {
    const parsed = new URL(url);
    if (!/(^|\.)gofractional\.com$/.test(parsed.hostname)) return undefined;
    return parsed.pathname.match(/^\/job\/(?:[^/]*-)?([A-Za-z0-9]{8})\/?$/)?.[1]?.toLowerCase();
  } catch {
    return undefined;
  }
}

function normalizeRow(row: TrackerRow): TrackerRow {
  return row.jobId && row.jobId !== row.jobId.toLowerCase() ? { ...row, jobId: row.jobId.toLowerCase() } : row;
}

/**
 * Waits for the list (or the old table) to render and reads it. Past jobs
 * already in the DOM are read as they are; the toggle is clicked only
 * when the page counts more past jobs than it holds.
 */
export async function scrapeApplicationStatuses(page: Page): Promise<TrackerRow[]> {
  await page.waitForLoadState("networkidle", { timeout: 10000 }).catch(() => {});
  // "networkidle" alone is not a reliable signal that the rows have
  // rendered -- live-verified 2026-09-01: on a freshly launched browser the
  // page can report idle network BEFORE the client-rendered rows appear,
  // giving a false-empty read on an account that has applications. Wait
  // for a real row too; a timeout here just means there are none.
  await page.waitForSelector('table tbody tr, a[href*="/work/jobs/"], a[href*="gofractional.com/job/"]', { timeout: 15000 }).catch(() => {});

  let read = await page.evaluate<GoFractionalPage>(READ_PAGE_SCRIPT);
  const short = () => read.pastJobs !== null && read.pastJobs.reported > read.pastJobs.inDom;
  if (short() && (await page.evaluate<boolean>(OPEN_PAST_JOBS_SCRIPT))) {
    for (let poll = 0; poll < PAST_JOBS_POLLS && short(); poll += 1) {
      await page.waitForTimeout(PAST_JOBS_SETTLE_MS);
      read = await page.evaluate<GoFractionalPage>(READ_PAGE_SCRIPT);
    }
  }
  return rowsFromGoFractionalPage(read);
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

  // Prefer GoFractional's official MCP server when OAuth-connected; fall back
  // to the browser-session reader when not connected.
  const mcpClient = await openConnectedBoardMcpClient("gofractional", cfg.id, sessionBackend, cfg);
  if (mcpClient) {
    try {
      return await fetchGoFractionalApplicationsViaMcp(mcpClient);
    } finally {
      await mcpClient.close();
    }
  }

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
  parse: parseGoFractional,
  extractorScript: EXTRACTOR_SCRIPT,
  normalizeRow,
  jobIdFromUrl: jobIdFromGoFractionalUrl,
};
