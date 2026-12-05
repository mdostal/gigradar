// PANT-1939 (#347): GoFractional's /work page as a list of cards, with
// past jobs after a collapsed "Past jobs (N)" toggle. Invented data; the
// "page" is a saved fixture run through linkedom.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseHTML } from "linkedom";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Page } from "playwright";
import type { SourceConfig } from "../../types.js";

const withBrowserSessionMock = vi.fn();
vi.mock("../../auth/browser-session.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../auth/browser-session.js")>(),
  withBrowserSession: (...args: unknown[]) => withBrowserSessionMock(...args),
}));

import { latestTrackerRuns } from "../../store/tracker-runs.js";
import { TrackerCountGap, TrackerParseFailed } from "../count-gap.js";
import { gofractionalTracker, readGoFractionalPage, scrapeApplicationStatuses } from "../gofractional.js";
import { importTrackerRows } from "../import.js";
import { runTrackerImport } from "../import-cli.js";
import { reconcileTrackerRows, syncTracker } from "../reconcile.js";
import { registerAllTrackers } from "../register-all.js";
import { seedApplication, seedGig, stageOf, useTrackerDb } from "./tracker-test-helpers.js";

useTrackerDb();

const FIXTURES = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures");
const LIST = fs.readFileSync(path.join(FIXTURES, "gofractional-list.html"), "utf8");
const TABLE = fs.readFileSync(path.join(FIXTURES, "gofractional-work.html"), "utf8");

/** The fixture with the past jobs' cards taken out of the DOM, as a collapsed section that renders on click. */
const COLLAPSED = LIST.replace(/(<section id="past-jobs">\s*<ul>)[\s\S]*?(<\/ul>)/, "$1$2");

/** Same cards, laid out in a way the reader does not know: icon-only links, no "Job ID #" text. */
const UNREADABLE = `<html><body><main><ul>${["a1", "b2", "c3"].map((id) =>
  `<li><div><a href="/work/jobs/cm${id}x" aria-label="Open"><svg></svg></a></div><div>Ref ${id}</div></li>`).join("")}</ul></main></body></html>`;

/** A Playwright page over linkedom: evaluate runs the script text against the document, as a browser would. */
function pageOf(html: string, opts: { opens?: boolean; href?: string } = {}) {
  const hidden = LIST.match(/<section id="past-jobs">\s*<ul>([\s\S]*?)<\/ul>/)![1]!;
  const { document } = parseHTML(html);
  if (opts.href) Object.defineProperty(document, "location", { value: { href: opts.href } });
  let pressed = 0;
  const button = document.querySelector("button");
  if (button) {
    (button as unknown as { click(): void }).click = () => {
      pressed += 1;
      if (!opts.opens) return;
      button.setAttribute("aria-expanded", "true");
      document.querySelector("#past-jobs ul")!.innerHTML = hidden;
    };
  }
  const page = {
    waitForLoadState: async () => undefined,
    waitForSelector: async () => undefined,
    waitForTimeout: async () => undefined,
    evaluate: async (script: string) => (new Function("document", "window", `return ${script};`) as (d: unknown, w: unknown) => unknown)(document, {}),
  } as unknown as Page;
  return { page, document, pressed: () => pressed };
}

const EXPECTED = [
  { company: "Brightwater Logistics", title: "Fractional CTO", stageLabel: "Applied", jobId: "qp4m7r2a", jobUrl: "https://www.gofractional.com/job/fractional-cto-qp4m7r2a", updatedText: "Updated 2 days ago", rate: "$160-$190/hr", hours: "10–15 h a week" },
  { company: "Orchard Metrics", title: "Head of Platform", stageLabel: "Under review", jobId: "zt83kd1x", applicationUrl: "https://app.gofractional.com/work/jobs/cmzt83kd10000000000000000000", updatedText: "Updated 1 week ago", rate: "$9,000/month", hours: "20 h a week" },
  { company: "Cinder Health", title: "Fractional Data Lead", stageLabel: "On hold", jobId: "hw5n2c8e", jobUrl: "https://www.gofractional.com/job/fractional-data-lead-hw5n2c8e", updatedText: "Updated 3 weeks ago", rate: "$140/hr", hours: "8 h a week" },
  { company: "Granite Payments", title: "Fractional VP Engineering", stageLabel: "Not selected", jobId: "gk2v9t4w", list: "past", jobUrl: "https://www.gofractional.com/job/fractional-vp-engineering-gk2v9t4w", updatedText: "Updated 2 months ago", rate: "$200/hr", hours: "5–10 h a week" },
  { company: "Pinecrest Studio", title: "Fractional Head of Product", stageLabel: "Job closed", jobId: "yr6ab2s5", list: "past", applicationUrl: "https://app.gofractional.com/work/jobs/cmyr6ab2s0000000000000000000", updatedText: "Updated 4 months ago", rate: "$7,500/month", hours: "15 h a week" },
];

beforeEach(() => {
  withBrowserSessionMock.mockReset();
});

describe("the list layout", () => {
  it("reads title, company, Job ID, rate, hours, badge and updated text from every card", () => {
    expect(gofractionalTracker.parse!(LIST)).toEqual(EXPECTED);
  });

  it("returns the same rows from the page-side extractor", () => {
    const { document } = pageOf(LIST);
    const run = new Function("document", "window", `return ${gofractionalTracker.extractorScript};`) as (d: unknown, w: unknown) => unknown;
    expect(JSON.parse(JSON.stringify(run(document, {})))).toEqual(EXPECTED);
  });

  it("reads past jobs already in the DOM without clicking the collapsed toggle", async () => {
    const { page, pressed } = pageOf(LIST);
    const rows = await scrapeApplicationStatuses(page);
    expect(pressed()).toBe(0);
    expect(rows.filter((r) => r.list === "past").map((r) => r.jobId)).toEqual(["gk2v9t4w", "yr6ab2s5"]);
    expect(readGoFractionalPage(parseHTML(LIST).document as unknown as Document).pastJobs).toEqual({ reported: 2, expanded: false, inDom: 2 });
  });

  it("reports a collapsed, empty past-jobs section so a caller can expand it", async () => {
    const read = readGoFractionalPage(parseHTML(COLLAPSED).document as unknown as Document);
    expect(read.pastJobs).toEqual({ reported: 2, expanded: false, inDom: 0 });
    expect(read.rows).toHaveLength(3);
    // The saved page: a count gap (a partial run), never a short list.
    expect(() => gofractionalTracker.parse!(COLLAPSED)).toThrow(TrackerCountGap);
    expect(() => gofractionalTracker.parse!(COLLAPSED)).toThrow(/"Past jobs \(2\)" is collapsed and its rows are not in the page; expand it/);
    // The page-side extractor says so too.
    const { document } = pageOf(COLLAPSED);
    const run = new Function("document", "window", `return ${gofractionalTracker.extractorScript};`) as (d: unknown, w: unknown) => unknown;
    expect(() => run(document, {})).toThrow(/^past-jobs-collapsed: "Past jobs \(2\)" on https:\/\/app\.gofractional\.com\/work is collapsed/);
  });

  it("expands a collapsed, empty section in the browser and reads it", async () => {
    const { page, pressed } = pageOf(COLLAPSED, { opens: true });
    expect(await scrapeApplicationStatuses(page)).toEqual(EXPECTED);
    expect(pressed()).toBe(1);
  });

  it("still parses the old table layout", () => {
    expect(gofractionalTracker.parse!(TABLE).map((r) => [r.company, r.title, r.stageLabel])).toEqual([
      ["Northwind Robotics", "Fractional CTO", "Applied"],
      ["Lakeshore Analytics", "Head of Data", "Passed"],
    ]);
  });
});

describe("rows from the list", () => {
  it("match the stored gig by Job ID before company and title, map the past labels and report an unknown label", () => {
    // The scanned listing names the company and the role differently.
    const cto = seedGig({ sourceId: "gofractional", externalId: "cto-qp4m7r2a", title: "Chief Technology Officer (Fractional)", company: "Brightwater Co", url: "https://www.gofractional.com/job/fractional-cto-QP4M7R2A" });
    const vp = seedGig({ sourceId: "mail-digest", externalId: "m-1", title: "VP of Engineering", company: "Granite", url: "https://www.gofractional.com/job/vp-engineering-gk2v9t4w?ref=mail" });
    const product = seedGig({ sourceId: "gofractional", externalId: "yr6ab2s5", title: "Head of Product", company: "Somebody Else" });
    for (const key of [cto, vp, product]) seedApplication(key);

    const result = importTrackerRows("gofractional", { html: LIST });

    expect(result.moved.map((m) => [m.gigKey, m.to, m.label])).toEqual([[vp, "rejected", "Not selected"], [product, "expired", "Job closed"]]);
    expect(result.current.map((c) => c.gigKey)).toContain(cto);
    expect([stageOf(cto), stageOf(vp), stageOf(product)]).toEqual(["applied", "rejected", "expired"]);
    expect(result.unknownLabels.map((u) => [u.label, u.title])).toEqual([["On hold", "Fractional Data Lead"]]);
  });
});

describe("a page with job rows and none read", () => {
  it("is parse-failed with the page address in the page-side extractor", () => {
    const { document } = pageOf(UNREADABLE, { href: "https://app.gofractional.com/work?tab=all" });
    const run = new Function("document", "window", `return ${gofractionalTracker.extractorScript};`) as (d: unknown, w: unknown) => unknown;
    expect(() => run(document, {})).toThrow("parse-failed: https://app.gofractional.com/work?tab=all shows 3 job rows and none could be read.");
  });

  it("is a parse-failed run on import, never an empty list", () => {
    const result = importTrackerRows("gofractional", { html: UNREADABLE });
    expect(result).toMatchObject({ outcome: "parse-failed", rows: 0, pageUrl: "https://app.gofractional.com/work", jobRows: 3, moved: [], found: [] });
    expect(latestTrackerRuns()).toMatchObject([{ trackerId: "gofractional", lastOk: null, last: { outcome: "parse-failed", error: expect.stringContaining("https://app.gofractional.com/work shows 3 job rows") } }]);
  });

  it("says so on the import command line", () => {
    const lines: string[] = [];
    runTrackerImport({ mode: "import", tracker: "gofractional", html: "page.html" }, { readFile: () => UNREADABLE, print: (line) => lines.push(line) });
    expect(lines).toEqual(["gofractional: parse failed. https://app.gofractional.com/work shows 3 job rows and none could be read; nothing was imported."]);
  });

  it("is a parse-failed run from the browser fetch, with the page address", async () => {
    const { page } = pageOf(UNREADABLE, { href: "https://app.gofractional.com/work" });
    await expect(scrapeApplicationStatuses(page)).rejects.toThrow(TrackerParseFailed);

    registerAllTrackers();
    withBrowserSessionMock.mockImplementation(async () => scrapeApplicationStatuses(pageOf(UNREADABLE, { href: "https://app.gofractional.com/work" }).page));
    const cfg: SourceConfig = { id: "gofractional", enabled: true, settings: { sessionStatePath: "/fake/gf.json" } };
    const result = await syncTracker("gofractional", { sources: [cfg] } as never);
    expect(result).toMatchObject({ outcome: "parse-failed", pageUrl: "https://app.gofractional.com/work", jobRows: 3 });
    expect(latestTrackerRuns()[0]?.last.outcome).toBe("parse-failed");
  });

  it("an empty page (no job rows at all) is still an empty list, not a parse failure", async () => {
    withBrowserSessionMock.mockImplementation(async () => scrapeApplicationStatuses(pageOf("<html><body><main><h1>Your applications</h1><p>No applications yet.</p></main></body></html>").page));
    const cfg: SourceConfig = { id: "gofractional", enabled: true, settings: { sessionStatePath: "/fake/gf.json" } };
    const result = reconcileTrackerRows(gofractionalTracker, await gofractionalTracker.fetchApplications!(cfg));
    expect(result.rows).toBe(0);
    expect(result.outcome).not.toBe("parse-failed");
  });
});
