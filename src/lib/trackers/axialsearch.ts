import type { Locator } from "playwright";
import { withBrowserSession } from "../auth/browser-session.js";
import { sessionBackendFrom } from "../auth/session-backend.js";
import { cdpUrlFrom, pageExtractor } from "./extract.js";
import type { StatusTracker, TrackerRow } from "./tracker.js";

const profile = "https://axialsearch.com/profile";

// Standalone for --print-extractor. Synthetic portal markup, pending live verification.
function readApplications(doc: Document): TrackerRow[] {
  if (doc.querySelector('input[type=password], form[action*="login"]') ||
      /sign in to (?:view|continue)|log in to view/i.test(doc.documentElement.textContent ?? "")) {
    throw new Error("Axial Search signed out. Sign in and open Applications.");
  }
  const selected = doc.querySelector('[role=tab][aria-selected=true], [role=tab][data-state=active]');
  const panel = doc.querySelector('[role=tabpanel]:not([hidden]):not([data-state=inactive]), [data-applications]') ?? doc;
  if (selected ? !/^Applications\b/i.test(selected.textContent!.trim()) :
      !doc.querySelector("[data-applications]") &&
      !Array.from(panel.querySelectorAll("h1,h2,h3,caption")).some(h => /^Applications\b/i.test(h.textContent!.trim()))) {
    throw new Error("Axial Search incomplete capture. Select the Applications tab.");
  }
  const text = panel === doc ? doc.documentElement.textContent : panel.textContent;
  const pager = text?.match(/page\s*(\d+)\s*(?:of|\/)\s*(\d+)/i);
  const current = panel.querySelector('[aria-current=page]');
  const pages = Array.from(panel.querySelectorAll('[aria-label*="agination"] a, [aria-label*="agination"] button'))
    .map(el => Number(el.textContent?.trim())).filter(Number.isSafeInteger);
  const pageNumber = Number(pager?.[1] ?? current?.textContent ?? 1);
  const pageCount = Number(pager?.[2] ?? Math.max(1, ...pages));
  if (!Number.isSafeInteger(pageNumber) || pageNumber < 1 || pageNumber > pageCount || pageCount > 100 || (!pager && !current && pageCount > 1) ||
      (pageNumber === pageCount && panel.querySelector('a[rel=next], button[aria-label="Next"]:not([disabled]):not([aria-disabled=true])'))) {
    throw new Error("Axial Search incomplete pagination.");
  }
  const cards = panel.querySelectorAll('tbody tr, article, [data-application-id], .application-row');
  if (!cards.length && pageCount === 1 && /no applications\b|haven.t applied/i.test(text ?? "")) return [];
  if (!cards.length) throw new Error("Axial Search incomplete capture. No readable applications.");
  return Array.from(cards).map(card => {
    const cells = card.querySelectorAll("td");
    const title = (card.querySelector('[data-role], .role, h2, h3, a[href*="/jobs/"]') ?? cells[0])?.textContent?.trim();
    const stageLabel = (card.querySelector("[data-status], .status") ?? cells[2])?.textContent?.trim();
    const date = card.querySelector("time, [data-applied], .applied-date") ?? cells[1];
    const raw = date?.getAttribute("datetime") ?? date?.textContent?.trim().replace(/^Applied(?: on)?:?\s*/i, "");
    // Portal calendar dates mean midnight UTC. Keep explicit timestamps and offsets intact.
    const value = raw?.trim() ?? "";
    const calendarDate = /^(?:[a-z]+\s+\d{1,2},?\s+\d{4}|\d{1,2}\/\d{1,2}\/\d{4})$/i.test(value);
    const appliedAt = Date.parse(calendarDate ? value + " UTC" : value);
    if (!title || !stageLabel || !Number.isFinite(appliedAt)) {
      throw new Error("Axial Search incomplete application row.");
    }
    const row: TrackerRow = { title, company: "", stageLabel, appliedAt: new Date(appliedAt).toISOString(), pageNumber, pageCount };
    for (const anchor of card.querySelectorAll("a[href]")) {
      const url = URL.parse(anchor.getAttribute("href")!, "https://axialsearch.com/profile");
      if (url?.origin !== "https://axialsearch.com") continue;
      const job = /^\/jobs\/([^/]+)\/?$/.exec(url.pathname);
      if (job) {
        row.jobId = job[1];
        row.jobUrl = url.origin + url.pathname;
      }
      if (/^\/(?:profile\/)?applications\/[^/]+\/?$/.test(url.pathname)) row.applicationUrl = url.origin + url.pathname;
    }
    return row;
  });
}

const extractor = pageExtractor(readApplications);

// A similarly named form submit or off-portal link must never be used as navigation.
async function navigate(control: Locator) {
  const safe = await control.evaluate(el => {
    if (el.closest("form") || el.hasAttribute("form")) return false;
    const href = el.getAttribute("href");
    if (!href) return el.tagName === "BUTTON" || el.getAttribute("role") === "tab";
    const target = new URL(href, document.baseURI);
    return target.origin === "https://axialsearch.com" && target.pathname === "/profile";
  }, undefined, { timeout: 5000 });
  if (!safe) throw new Error("Axial Search unexpected navigation control.");
  await control.click({ timeout: 5000 });
}

export const axialTracker: StatusTracker = {
  id: "axialsearch",
  label: "Axial Search",
  auth: "browser-session",
  listUrl: profile,
  humanStep: "Sign into Axial Search, select Applications and import the rows from every page together.",
  labels: {
    applied: { stage: "applied" }, submitted: { stage: "applied" },
    "under review": { stage: "viewed" }, interview: { stage: "interview" },
    rejected: { stage: "rejected" }, withdrawn: { stage: "withdrawn" },
  },
  identityOnly: true,
  parseEmptyList: true,
  parse: extractor.parse,
  extractorScript: extractor.script,
  normalizeRow(row) {
    // JSON imports may carry a listing link without the public feed's slug.
    const job = row.jobUrl && URL.parse(row.jobUrl);
    const jobId = job && job.origin === "https://axialsearch.com"
      ? /^\/jobs\/([^/]+)\/?$/.exec(job.pathname)?.[1] : undefined;
    if (jobId && !row.jobId) return { ...row, jobId };
    return row;
  },
  validateCapture(rows) {
    if (!rows.length) return;
    const total = rows[0]?.pageCount ?? 1;
    const seen = new Set(rows.map(row => row.pageNumber ?? 1));
    if (seen.size !== total || rows.some(row => (row.pageCount ?? 1) !== total || (row.pageNumber ?? 1) > total)) {
      throw new Error("Axial Search incomplete capture. Include every page in one import.");
    }
  },
  isConfigured: cfg => Boolean(cdpUrlFrom(cfg) || cfg.settings?.sessionStatePath || sessionBackendFrom(cfg) !== "local"),
  async fetchApplications(cfg) {
    const path = cfg.settings?.sessionStatePath;
    return withBrowserSession({
      sourceId: "axialsearch", url: profile, allowedOrigins: ["axialsearch.com"],
      storageStatePathSetting: typeof path === "string" ? path : undefined,
      cdpUrl: cdpUrlFrom(cfg), sessionBackend: sessionBackendFrom(cfg), attended: false,
      isAuthenticated: async page => page.url().split(/[?#]/)[0] === profile && !(await page.locator("input[type=password]:visible").count()),
    }, async page => {
      const tab = page.getByRole("tab", { name: /^Applications\b/i });
      await navigate(tab);
      const rows: TrackerRow[] = [];
      for (let n = 1; n <= 100; n++) {
        await page.waitForLoadState("networkidle", { timeout: 5000 }).catch(() => {});
        if (page.url().split(/[?#]/)[0] !== profile) throw new Error("Left Axial Search profile.");
        const batch = extractor.parse(await page.content());
        if (!batch.length && n === 1) return [];
        if (batch[0]?.pageNumber !== n || (rows.length && batch[0].pageCount !== rows[0]?.pageCount)) break;
        rows.push(...batch);
        if (n === batch[0].pageCount) return rows;
        const controls = page.locator('[role=tabpanel]:not([hidden]), [aria-label*="agination"], [data-applications]');
        const name = /^Next(?: page)?$/i;
        const next = controls.getByRole("button", { name }).or(controls.getByRole("link", { name }));
        await navigate(next);
      }
      throw new Error("Axial Search incomplete capture. Pagination changed or skipped a page.");
    });
  },
};
