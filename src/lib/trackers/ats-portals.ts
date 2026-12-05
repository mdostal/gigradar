// ATS candidate portals as status trackers (PANT-1962, #365). An applicant
// tracking system's candidate account lists every application sent through
// it, across employers: MyGreenhouse for every Greenhouse employer, and one
// Workday account per employer tenant. Each portal is a `StatusTracker` of
// kind "ats-portal": its rows go through the shared reconciler, which
// matches them to stored applications by job URL or by employer and title
// and stores the rest under source `ats-portal`.
//
// Both portals are read from a signed-in browser (the extractor script, or a
// saved page), never by gigradar's own browser: neither has a configured
// source of its own. They join the daily sync when the accounts list names
// the platform, as a human step with the page to read and the import command.
//
// SIGN-IN. MyGreenhouse signs in with a one-time code it emails each time.
// The person types the code into their own browser. gigradar never asks for
// it, never receives it and never stores it: a saved sign-in or code page is
// refused with `PortalSignInRequired`, which says what to do. The daily sync
// lists each portal with an account as a human step (the page to read and
// the import command), the same path as any import-only tracker.
//
// NOT LIVE-VERIFIED. Checked live (2026-12-05): my.greenhouse.io/ sends a
// signed-out visitor to /users/sign_in, and <tenant>.wd5.myworkdayjobs.com/
// <site>/userHome sends one to /<site>/login. The signed-in lists were not
// seen: the extractors read the anonymised fixture layouts in
// __tests__/fixtures/ (cards or table rows with a title, an employer, a
// status and a date) and lean on text and links, not class names, so a
// first live read is the check.
import { parseHTML } from "linkedom";
import { pageExtractor } from "./extract.js";
import type { StatusTracker, TrackerLabel, TrackerRow } from "./tracker.js";

/**
 * A saved portal page that is a sign-in step, not the applications list.
 * With `emailedCode`, the portal is waiting for the code it emailed: the
 * person types it into the browser. Nothing is imported.
 */
export class PortalSignInRequired extends Error {
  constructor(readonly trackerId: string, label: string, readonly emailedCode: boolean) {
    super(emailedCode
      ? `${label} is waiting for the one-time code it emailed. Type the code into that browser yourself, then read the applications page again. gigradar never asks for the code and never keeps it.`
      : `${label} showed its sign-in page, not the applications list. Sign in in that browser, then read the applications page again.`);
    this.name = "PortalSignInRequired";
  }
}

const EMAILED_CODE_TEXT = /\b(?:security|verification|one[- ]time|sign[- ]in|login|6[- ]digit)\s+code\b|\benter (?:the|your) code\b|\bwe(?:'ve| have)? (?:just )?(?:sent|emailed) (?:a|you a|your) code\b/i;
const SIGN_IN_TEXT = /\b(?:sign in|log in|signin|login)\b/i;

/** Whether a saved page is a sign-in step, and whether it waits for an emailed code. */
export function portalSignInState(html: string): "emailed-code" | "sign-in" | undefined {
  const { document } = parseHTML(html);
  const text = (document.body?.textContent ?? "").replace(/\s+/g, " ");
  const codeInput = document.querySelector('input[autocomplete="one-time-code"], input[name*="code" i], input[id*="code" i]');
  if (codeInput || EMAILED_CODE_TEXT.test(text)) return "emailed-code";
  if (document.querySelector('input[type="password"], form[action*="sign_in"], form[action*="login"]') || SIGN_IN_TEXT.test(document.title ?? "")) return "sign-in";
  return undefined;
}

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

/**
 * The day an application was sent, from a portal's date text ("Applied on
 * Nov 3, 2026", "Date Submitted 11/03/2026", "2026-11-03"). Noon UTC, so the
 * day survives any time zone. A relative or unreadable date gives undefined.
 */
export function appliedDateFrom(text: string | undefined): string | undefined {
  if (!text) return undefined;
  const value = text.replace(/^\s*(?:application\s+)?(?:applied|submitted|date submitted|date applied)(?:\s+on)?\s*:?\s*/i, "").trim();
  let year: number | undefined;
  let month: number | undefined;
  let day: number | undefined;
  let m: RegExpMatchArray | null;
  if ((m = value.match(/^(\d{4})-(\d{1,2})-(\d{1,2})\b/))) [year, month, day] = [Number(m[1]), Number(m[2]), Number(m[3])];
  else if ((m = value.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})\b/))) [month, day, year] = [Number(m[1]), Number(m[2]), Number(m[3])];
  else if ((m = value.match(/^([A-Za-z]{3,})\.?\s+(\d{1,2}),?\s+(\d{4})\b/))) [month, day, year] = [MONTHS.indexOf(m[1]!.slice(0, 3).toLowerCase()) + 1, Number(m[2]), Number(m[3])];
  else if ((m = value.match(/^(\d{1,2})\s+([A-Za-z]{3,})\.?,?\s+(\d{4})\b/))) [day, month, year] = [Number(m[1]), MONTHS.indexOf(m[2]!.slice(0, 3).toLowerCase()) + 1, Number(m[3])];
  if (!year || !month || !day || month < 1 || month > 12 || day < 1 || day > 31) return undefined;
  const at = new Date(Date.UTC(year, month - 1, day, 12));
  return at.getUTCDate() === day ? at.toISOString() : undefined;
}

/**
 * Greenhouse's job id from a job address: a job board page
 * ("boards.greenhouse.io/acme/jobs/4012345", "job-boards.eu.greenhouse.io/
 * acme/jobs/4012345"), an embedded form ("…/embed/job_app?token=4012345"),
 * or an employer's own careers page carrying `gh_jid=4012345`.
 */
export function greenhouseJobIdFromUrl(value: string): string | undefined {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return undefined;
  }
  const ghJid = url.searchParams.get("gh_jid");
  if (ghJid && /^\d+$/.test(ghJid)) return ghJid;
  if (!/^(?:job-)?boards(?:\.eu)?\.greenhouse\.io$/i.test(url.hostname)) return undefined;
  const token = url.searchParams.get("token");
  if (/\/embed\/job_app\/?$/.test(url.pathname) && token && /^\d+$/.test(token)) return token;
  return url.pathname.match(/^\/[^/]+\/jobs\/(\d+)\/?$/)?.[1];
}

/**
 * Every application on a MyGreenhouse applications page. A row is the
 * innermost card, list item or table row that links to a Greenhouse job
 * (or an employer page with `gh_jid`) or to an application on
 * my.greenhouse.io, or that shows an employer and a status.
 *
 * Shipped to the page as text: must stand alone (see extract.ts).
 */
export function extractMyGreenhouseRows(doc: Document): TrackerRow[] {
  const rows: TrackerRow[] = [];
  const base = "https://my.greenhouse.io/";
  const items = 'article, li, tbody tr, [role=row], [data-testid*="application"], [data-role=application]';
  // Field selectors, read in one loop below: a named helper function would
  // be wrapped by the runtime's keepNames build in a helper the page lacks.
  const fields = {
    title: '[data-role=title], [data-testid*="title"], [class*="title"], [class*="Title"], h2, h3, h4',
    company: '[data-role=company], [data-testid*="company"], [class*="company"], [class*="Company"], [class*="employer"]',
    status: '[data-role=status], [data-testid*="status"], [class*="status"], [class*="Status"], [role=status]',
    applied: '[data-role=applied], [class*="applied"], [class*="date"]',
  };
  for (const item of doc.querySelectorAll(items)) {
    if (item.closest("[hidden], [aria-hidden=true], nav, header, footer")) continue;
    if (item.querySelector(items)) continue;
    if (item.querySelector("th")) continue;

    let jobUrl: string | undefined;
    let applicationUrl: string | undefined;
    let linkText = "";
    for (const link of item.querySelectorAll("a[href]")) {
      let url: URL;
      try {
        url = new URL(link.getAttribute("href") ?? "", base);
      } catch {
        continue;
      }
      if (url.protocol !== "https:" || url.username || url.password) continue;
      const jobBoard = /^(?:job-)?boards(?:\.eu)?\.greenhouse\.io$/i.test(url.hostname);
      if (!jobUrl && (jobBoard || url.searchParams.has("gh_jid"))) {
        jobUrl = url.href;
        linkText = link.textContent?.replace(/\s+/g, " ").trim() ?? "";
      } else if (!applicationUrl && url.hostname === "my.greenhouse.io" && /\/applications?\/[^/]+/.test(url.pathname)) {
        applicationUrl = url.origin + url.pathname;
        if (!linkText) linkText = link.textContent?.replace(/\s+/g, " ").trim() ?? "";
      }
    }
    const text: Record<string, string> = {};
    for (const [field, selector] of Object.entries(fields)) {
      text[field] = item.querySelector(selector)?.textContent?.replace(/\s+/g, " ").trim() ?? "";
    }
    const title = text.title || linkText;
    const company = text.company ?? "";
    const stageLabel = text.status ?? "";
    if (!title || (!jobUrl && !applicationUrl && !(company && stageLabel))) continue;

    const row: TrackerRow = { company, title, stageLabel };
    const time = item.querySelector("time");
    const dateText = (time?.textContent ?? text.applied ?? "").replace(/\s+/g, " ").trim();
    const stamp = time?.getAttribute("datetime");
    if (dateText) row.updatedText = dateText;
    if (stamp && /^\d{4}-\d{2}-\d{2}/.test(stamp) && !Number.isNaN(new Date(stamp).getTime())) row.appliedAt = new Date(stamp).toISOString();
    if (jobUrl) row.jobUrl = jobUrl;
    if (applicationUrl) row.applicationUrl = applicationUrl;
    rows.push(row);
  }
  return rows;
}

/**
 * Every application on a Workday tenant's "My Applications" page (the
 * candidate home), from its table: columns found by their header text
 * (job title, req id, status, date submitted), so their order does not
 * matter. The tenant comes from the page's own address (or, in a saved
 * page, its canonical link); the employer from the page's site name, else
 * the tenant.
 *
 * Shipped to the page as text: must stand alone (see extract.ts).
 */
export function extractWorkdayRows(doc: Document): TrackerRow[] {
  const rows: TrackerRow[] = [];
  const tenantHost = /^([a-z0-9-]+)\.wd\d+\.myworkdayjobs\.com$/i;
  const candidates = [
    typeof location === "undefined" ? "" : location.href,
    doc.querySelector('link[rel="canonical"]')?.getAttribute("href") ?? "",
    doc.querySelector('meta[property="og:url"]')?.getAttribute("content") ?? "",
    doc.querySelector("base[href]")?.getAttribute("href") ?? "",
  ];
  let base: URL | undefined;
  for (const candidate of candidates) {
    try {
      const url = new URL(candidate);
      if (tenantHost.test(url.hostname)) {
        base = url;
        break;
      }
    } catch {
      // not an address
    }
  }
  if (!base) return rows;
  const tenant = tenantHost.exec(base.hostname)![1]!.toLowerCase();
  const siteName = (doc.querySelector('meta[property="og:site_name"]')?.getAttribute("content") ?? "").trim();
  const company = siteName || tenant;
  // No named helpers here: the runtime's keepNames build would wrap them in
  // a helper the page does not have. Cell text is cleaned inline.
  for (const table of doc.querySelectorAll("table")) {
    if (table.closest("[hidden], [aria-hidden=true]")) continue;
    const headers = [...table.querySelectorAll("thead th, tr:first-child th")].map((th) => (th.textContent ?? "").replace(/\s+/g, " ").trim().toLowerCase());
    const titleAt = headers.findIndex((header) => /job title|position|^title$|^job$/.test(header));
    const statusAt = headers.findIndex((header) => /status/.test(header));
    if (titleAt < 0 || statusAt < 0) continue;
    const reqAt = headers.findIndex((header) => /req|requisition|job id/.test(header));
    const dateAt = headers.findIndex((header) => /submitted|applied|date/.test(header));
    for (const tr of table.querySelectorAll("tbody tr")) {
      const cells = [...tr.querySelectorAll("td, th")].map((cell) => (cell.textContent ?? "").replace(/\s+/g, " ").trim());
      const title = cells[titleAt] ?? "";
      if (!title) continue;
      const row: TrackerRow = { company, title, stageLabel: cells[statusAt] ?? "" };
      const date = dateAt >= 0 ? (cells[dateAt] ?? "") : "";
      if (date) row.updatedText = date;
      const req = reqAt >= 0 ? (cells[reqAt] ?? "") : "";
      const link = tr.querySelector("a[href]");
      if (link) {
        try {
          const url = new URL(link.getAttribute("href") ?? "", base);
          if (url.hostname === base.hostname && !url.username && !url.password) {
            if (/\/job\//.test(url.pathname)) row.jobUrl = url.origin + url.pathname;
            else row.applicationUrl = url.origin + url.pathname;
          }
        } catch {
          // not an address
        }
      }
      const reqFromUrl = row.jobUrl?.match(/_([A-Za-z0-9-]+)$/)?.[1];
      const reqId = /^[A-Za-z0-9-]{2,40}$/.test(req) ? req : reqFromUrl;
      if (reqId) row.jobId = `${tenant}:${reqId}`;
      rows.push(row);
    }
  }
  return rows;
}

/**
 * MyGreenhouse status labels. Not seen live: these are the wordings
 * Greenhouse uses for a candidate's application. A label not here is
 * reported in `unknownLabels` and kept verbatim, never guessed at.
 */
const MYGREENHOUSE_LABELS: Readonly<Record<string, TrackerLabel>> = {
  applied: { stage: "applied" },
  submitted: { stage: "applied" },
  "application submitted": { stage: "applied" },
  "application received": { stage: "applied" },
  "in review": { stage: "applied" },
  "under review": { stage: "applied" },
  active: { stage: "applied" },
  viewed: { stage: "viewed" },
  "application viewed": { stage: "viewed" },
  interviewing: { stage: "interview" },
  interview: { stage: "interview" },
  offer: { stage: "offer" },
  hired: { stage: "offer" },
  rejected: { stage: "rejected" },
  "not selected": { stage: "rejected" },
  "not moving forward": { stage: "rejected" },
  "no longer under consideration": { stage: "rejected" },
  withdrawn: { stage: "withdrawn" },
  "job closed": { event: "job closed" },
  closed: { event: "job closed" },
};

/** Workday candidate statuses. Not seen live; same rule as above. */
const WORKDAY_LABELS: Readonly<Record<string, TrackerLabel>> = {
  "under consideration": { stage: "applied" },
  "application received": { stage: "applied" },
  submitted: { stage: "applied" },
  "in review": { stage: "applied" },
  "in progress": { stage: "applied" },
  screen: { stage: "screen" },
  interview: { stage: "interview" },
  interviewing: { stage: "interview" },
  offer: { stage: "offer" },
  "offer extended": { stage: "offer" },
  hired: { stage: "offer" },
  "not selected": { stage: "rejected" },
  "no longer under consideration": { stage: "rejected" },
  rejected: { stage: "rejected" },
  declined: { stage: "rejected" },
  withdrawn: { stage: "withdrawn" },
  "candidate withdrew": { stage: "withdrawn" },
  "job closed": { event: "job closed" },
  "position filled": { event: "position filled" },
};

const MYGREENHOUSE = pageExtractor(extractMyGreenhouseRows);
const WORKDAY = pageExtractor(extractWorkdayRows);

/** A saved page with no rows that is a sign-in step is refused with what to do, never imported as empty. */
function refusingSignIn(trackerId: string, label: string, parse: (html: string) => TrackerRow[]) {
  return (html: string): TrackerRow[] => {
    const rows = parse(html);
    if (rows.length > 0) return rows;
    const state = portalSignInState(html);
    if (state) throw new PortalSignInRequired(trackerId, label, state === "emailed-code");
    return rows;
  };
}

function withAppliedDate(row: TrackerRow): TrackerRow {
  if (row.appliedAt !== undefined) return row;
  const appliedAt = appliedDateFrom(row.updatedText);
  return appliedAt ? { ...row, appliedAt } : row;
}

/** Workday's job id for a listing on a tenant: "<tenant>:<req id>" ("acme.wd5.myworkdayjobs.com/…/Engineer_R12345" -> "acme:R12345"). */
export function workdayJobIdFromUrl(value: string): string | undefined {
  try {
    const url = new URL(value);
    const tenant = url.hostname.toLowerCase().match(/^([a-z0-9-]+)\.wd\d+\.myworkdayjobs\.com$/)?.[1];
    const req = url.pathname.match(/\/job\/.*_([A-Za-z0-9-]+)\/?$/)?.[1];
    return tenant && req ? `${tenant}:${req}` : undefined;
  } catch {
    return undefined;
  }
}

export const myGreenhouseTracker: StatusTracker = {
  id: "mygreenhouse",
  label: "MyGreenhouse",
  kind: "ats-portal",
  platform: "mygreenhouse",
  auth: "browser-session",
  listUrl: "https://my.greenhouse.io/",
  labels: MYGREENHOUSE_LABELS,
  humanStep: "MyGreenhouse signs in with a one-time code it emails you: type it into your browser yourself. gigradar never asks for the code and never keeps it.",
  parse: refusingSignIn("mygreenhouse", "MyGreenhouse", MYGREENHOUSE.parse),
  extractorScript: MYGREENHOUSE.script,
  jobIdFromUrl: greenhouseJobIdFromUrl,
  normalizeRow(row) {
    const dated = withAppliedDate(row);
    if (dated.jobId !== undefined) return dated;
    const jobId = dated.jobUrl ? greenhouseJobIdFromUrl(dated.jobUrl) : undefined;
    return jobId ? { ...dated, jobId } : dated;
  },
};

export const workdayTracker: StatusTracker = {
  id: "workday",
  label: "Workday",
  kind: "ats-portal",
  platform: "workday",
  auth: "browser-session",
  // One account per employer tenant: the list is each tenant's candidate home.
  listUrl: "https://www.workday.com/",
  labels: WORKDAY_LABELS,
  humanStep: "Workday keeps one candidate account per employer: open each tenant's candidate home (<tenant>.wdN.myworkdayjobs.com/<site>/userHome), sign in, and read its My Applications list.",
  parse: refusingSignIn("workday", "Workday", WORKDAY.parse),
  extractorScript: WORKDAY.script,
  jobIdFromUrl: workdayJobIdFromUrl,
  normalizeRow(row) {
    const dated = withAppliedDate(row);
    if (dated.jobId !== undefined) return dated;
    const jobId = dated.jobUrl ? workdayJobIdFromUrl(dated.jobUrl) : undefined;
    return jobId ? { ...dated, jobId } : dated;
  },
};
