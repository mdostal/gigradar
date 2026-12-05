import { parseHTML } from "linkedom";
import { z } from "zod";
import { withBrowserSession } from "../auth/browser-session.js";
import { sessionBackendFrom } from "../auth/session-backend.js";
import { resolveAllowedOrigins } from "../sources/origins.js";
import { APPLICATION_STAGES } from "../store/application-stages.js";
import type { SourceConfig } from "../types.js";
import type { StatusTracker, TrackerRow } from "./tracker.js";

import { cdpUrlFrom, pageExtractor } from "./extract.js";
import { trackerIdPattern } from "./id.js";
const tags = "body|main|section|article|aside|div|ul|ol|li|table|thead|tbody|tr|td|th|a|span|p|h[1-6]|strong|small|time|label|button|header|footer|nav|dl|dt|dd";
const selectorPart = `(?:${tags})(?::nth-of-type\\([1-9][0-9]{0,3}\\))?`;
const selector = z.string().max(240).regex(new RegExp(`^${selectorPart}(?:(?: > | )${selectorPart})*$`));
const observedLabels = [
  "applied", "pending", "submitted", "received", "viewed", "under review",
  "assessment", "screen", "interview", "interviewing", "offer", "rejected", "not selected",
  "withdrawn", "expired", "closed", "archived", "accepted", "declined", "in progress",
] as const;

export const trackerSelectors = z.strictObject({
  row: selector,
  company: selector,
  title: selector,
  stageLabel: selector,
  updatedText: selector.nullable(),
  applicationUrl: selector.nullable(),
  jobUrl: selector.nullable(),
  empty: selector.nullable(),
});

export const trackerDesign = z.strictObject({
  selectors: trackerSelectors,
  labels: z.array(z.strictObject({ label: z.enum(observedLabels), stage: z.enum(APPLICATION_STAGES) })).max(observedLabels.length),
});

export const trackerRecipe = trackerDesign.extend({
  id: z.string().regex(trackerIdPattern),
  listUrl: z.url(),
});

export type TrackerRecipe = z.infer<typeof trackerRecipe>;
export type TrackerSelectors = z.infer<typeof trackerSelectors>;

// Rebuild a small, inert DOM shape out of fixed HTML tags. No attribute,
// text, custom element name, comment, URL or script goes to the model.
export function pageShape(html: string, markStatusCandidates = false): string {
  const { document } = parseHTML(html);
  const known = new RegExp(`^(?:${tags})$`);
  const labels = new Set<string>(observedLabels);
  let remaining = 90_000;
  function shape(element: Element, depth: number): string {
    const tag = element.localName;
    if (!known.test(tag) || depth > 24 || remaining < 12) return "";
    remaining -= tag.length * 2 + 5;
    const children: string[] = [];
    for (const child of element.children) {
      if (remaining < 12) break;
      children.push(shape(child, depth + 1));
    }
    const statusHint = markStatusCandidates && element.children.length === 0 &&
      labels.has(element.textContent?.trim().toLowerCase() ?? "") ? " data-status-candidate" : "";
    return `<${tag}${statusHint}>${children.join("")}</${tag}>`;
  }
  return shape(document.body, 0);
}

function readRecipeDocument(document: Document, fields: TrackerSelectors, url: string): TrackerRow[] {
  const rows = [...document.querySelectorAll(fields.row)];
  if (rows.length === 0 && !(fields.empty && document.querySelector(fields.empty))) {
    throw new Error("Tracker could not find the applications list or its empty state. Check sign-in and page layout.");
  }

  const listUrl = new URL(url);
  return rows.map((row) => {
    const columns = [fields.company, fields.title, fields.stageLabel].map((field) => row.querySelector(field));
    const [company, title, stageLabel] = columns.map((node) => node?.textContent?.trim());
    if (!company || !title || !stageLabel || new Set(columns).size !== 3) {
      throw new Error("Tracker found an application row without distinct company, title and status fields.");
    }
    const updatedText = fields.updatedText && row.querySelector(fields.updatedText)?.textContent?.trim();
    const [applicationUrl, jobUrl] = [fields.applicationUrl, fields.jobUrl].map((field) => {
      const href = field && row.querySelector(field)?.getAttribute("href");
      if (!href) return undefined;
      try {
        const link = new URL(href, listUrl);
        return link.origin === listUrl.origin && !link.username && !link.password ? link.href : undefined;
      } catch {
        return undefined;
      }
    });
    return { company, title, stageLabel, ...(updatedText && { updatedText }), ...(applicationUrl && { applicationUrl }), ...(jobUrl && { jobUrl }) };
  });
}

export function readRecipeRows(html: string, recipe: TrackerRecipe): TrackerRow[] {
  return pageExtractor(readRecipeDocument, recipe.selectors, recipe.listUrl).parse(html);
}

export function appliedPageUrl(value: string, allowedOrigins: string[]): URL {
  const url = new URL(value);
  if (url.protocol !== "https:" || url.port || url.username || url.password || url.search || url.hash ||
    !allowedOrigins.some((host) => url.hostname === host)) {
    throw new Error("Use the board's HTTPS applications URL on a configured host, without credentials, query or fragment.");
  }
  return url;
}

export async function captureAppliedPage(cfg: SourceConfig, listUrl: string, rowSelector?: string): Promise<string> {
  const allowedOrigins = resolveAllowedOrigins(cfg.id, cfg);
  if (!allowedOrigins) throw new Error("Configure settings.allowedOrigins for this source first.");
  const url = appliedPageUrl(listUrl, allowedOrigins);
  const onList = (currentUrl: string) => {
    const current = new URL(currentUrl);
    return current.origin === url.origin && current.pathname.replace(/\/$/, "") === url.pathname.replace(/\/$/, "");
  };
  return withBrowserSession({
    sourceId: cfg.id,
    storageStatePathSetting: typeof cfg.settings?.sessionStatePath === "string" ? cfg.settings.sessionStatePath : undefined,
    sessionBackend: sessionBackendFrom(cfg),
    cdpUrl: cdpUrlFrom(cfg),
    allowedOrigins,
    url: url.href,
    isAuthenticated: async (page) => onList(page.url()) && !(await page.locator('input[type="password"]:visible').count()),
    attended: false,
  }, async (page) => {
    if (rowSelector) await page.locator(rowSelector).first().waitFor({ timeout: 15_000 });
    else await page.waitForLoadState("networkidle", { timeout: 10_000 }).catch(() => {});
    if (!onList(page.url())) throw new Error("The board navigated away from its applications list.");
    return page.content();
  });
}

export function trackerFromRecipe(recipe: TrackerRecipe): StatusTracker {
  const extractor = pageExtractor(readRecipeDocument, recipe.selectors, recipe.listUrl);
  return {
    id: recipe.id,
    label: recipe.id,
    auth: "browser-session",
    listUrl: recipe.listUrl,
    labels: Object.fromEntries(recipe.labels.map(({ label, stage }) => [label, { stage }])),
    parse: extractor.parse,
    extractorScript: extractor.script,
    async fetchApplications(cfg) {
      const ready = recipe.selectors.empty ? `${recipe.selectors.row}, ${recipe.selectors.empty}` : recipe.selectors.row;
      return extractor.parse(await captureAppliedPage(cfg, recipe.listUrl, ready));
    },
  };
}
