// #290: Wellfound's real labels, a list that loads as it is scrolled, and
// the count the page reports. The "page" is a saved fixture (invented
// data) that reveals its rows a batch at a time, the way the live list
// does; no browser, no network.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseHTML } from "linkedom";
import { describe, expect, it, vi } from "vitest";
import type { Page } from "playwright";

vi.mock("../../auth/browser-session.js", () => ({ withBrowserSession: vi.fn() }));

import { listApplicationLedger } from "../../store/index.js";
import { importTrackerRows } from "../import.js";
import { reconcileTrackerRows } from "../reconcile.js";
import type { TrackerRow } from "../tracker.js";
import { reportedWellfoundCounts, scrapeApplicationStatuses, wellfoundTracker } from "../wellfound.js";
import { historyOf, seedApplication, seedGig, stageOf, useTrackerDb } from "./tracker-test-helpers.js";

useTrackerDb();

const FIXTURES = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures");
const fixture = (name: string) => fs.readFileSync(path.join(FIXTURES, name), "utf8");

const rowHtml = (n: number, archived = false) =>
  `<a href="/jobs/applications/${archived ? "archived/" : ""}${800000 + n}-${5000 + n}"><div><span>Company ${n}</span><h4>Role ${n}</h4></div><div><span>Pending</span></div><div><span>Nov ${1 + (n % 28)}</span></div></a>`;

/**
 * A page whose list holds `total` rows and shows `batch` more each time it
 * is scrolled. `windowed` keeps only the latest batch in the page, like a
 * list that drops rows as they leave the screen. `tabCount` is what the
 * "Ongoing" tab says.
 */
function lazyPage(opts: { total: number; batch: number; tabCount?: number | null; windowed?: boolean; archived?: boolean }) {
  const { document } = parseHTML(`<!doctype html><html><body><nav><a href="/jobs/applications">Ongoing${opts.archived || opts.tabCount == null ? "" : ` (${opts.tabCount})`}</a><a href="/jobs/applications/archived">Archived${!opts.archived || opts.tabCount == null ? "" : ` (${opts.tabCount})`}</a></nav><main></main></body></html>`);
  const main = document.querySelector("main")!;
  let shown = 0;
  const reveal = () => {
    const next = Math.min(opts.total, shown + opts.batch);
    if (opts.windowed) main.innerHTML = "";
    for (let n = shown; n < next; n += 1) main.insertAdjacentHTML("beforeend", rowHtml(n, opts.archived));
    shown = next;
  };
  reveal();
  const scrolls = { count: 0 };
  const win = { scrollTo: () => { scrolls.count += 1; reveal(); } };
  const page = {
    waitForLoadState: async () => undefined,
    waitForSelector: async () => undefined,
    waitForTimeout: async () => undefined,
    evaluate: async (script: string) => (new Function("document", "window", `return ${script};`) as (d: unknown, w: unknown) => unknown)(document, win),
  } as unknown as Page;
  return { page, scrolls };
}

describe("a lazily loaded list", () => {
  it("is scrolled until it stops growing, and the rows read equal the count the page reports", async () => {
    const { page, scrolls } = lazyPage({ total: 47, batch: 10, tabCount: 47 });
    const rows = await scrapeApplicationStatuses(page);
    expect(rows).toHaveLength(47);
    expect(new Set(rows.map((r) => r.applicationUrl)).size).toBe(47);
    expect(rows.at(-1)).toMatchObject({ company: "Company 46", title: "Role 46", applicationUrl: "https://wellfound.com/jobs/applications/800046-5046" });
    // Four scrolls to load the rest, then three that add nothing.
    expect(scrolls.count).toBe(7);
  });

  it("is read whole even when the page drops rows that have scrolled away", async () => {
    const { page } = lazyPage({ total: 25, batch: 10, tabCount: 25, windowed: true });
    expect(await scrapeApplicationStatuses(page)).toHaveLength(25);
  });

  it("checks the archived tab when reading a lazy archived list", async () => {
    const url = "https://wellfound.com/jobs/applications/archived";
    const complete = lazyPage({ total: 21, batch: 8, tabCount: 21, archived: true });
    expect(await scrapeApplicationStatuses(complete.page, url)).toHaveLength(21);

    const partial = lazyPage({ total: 21, batch: 8, tabCount: 22, archived: true });
    await expect(scrapeApplicationStatuses(partial.page, url)).rejects.toThrow(/read 21 of the 22 applications the archived list reports/);
  });

  it("throws, and returns no partial list, when fewer rows were read than the page reports", async () => {
    const { page } = lazyPage({ total: 20, batch: 10, tabCount: 31 });
    await expect(scrapeApplicationStatuses(page)).rejects.toThrow(/read 20 of the 31 applications the ongoing list reports/);
  });

  it("rests on the scroll alone when the page reports no count", async () => {
    const { page } = lazyPage({ total: 12, batch: 5, tabCount: null });
    expect(await scrapeApplicationStatuses(page)).toHaveLength(12);
  });

  it("reads a tab's count only from the tab's own name and a number", () => {
    const counts = (nav: string) => reportedWellfoundCounts(parseHTML(`<html><body>${nav}</body></html>`).document as unknown as Document);
    expect(counts('<a href="/jobs/applications">Ongoing 1,204</a><a href="/jobs/applications/archived"><span>Archived</span><span>(40)</span></a>')).toEqual({ ongoing: 1204, archived: 40 });
    expect(counts('<a href="/jobs/applications">Ongoing</a><a href="/jobs/applications/archived">Archived</a>')).toEqual({ ongoing: null, archived: null });
    expect(counts('<a href="/jobs/applications">Ongoing · 2 new messages</a>')).toEqual({ ongoing: null, archived: null });
  });

  it("refuses a saved page that holds fewer rows than it reports", () => {
    const partial = fixture("wellfound-labels.html").replace("<span>3</span>", "<span>9</span>");
    expect(() => wellfoundTracker.parse!(partial)).toThrow(/read 3 of the 9 applications the ongoing list reports/);
    expect(importTrackerRows("wellfound", { html: partial })).toMatchObject({ outcome: "partial", rows: 3, reportedRows: 9 });
    expect(listApplicationLedger()).toEqual([]);
  });
});

describe("the labels seen live", () => {
  const seedApplied = (jobId: string, title: string) => {
    const key = seedGig({ sourceId: "wellfound", externalId: `${jobId}-x`, title, url: `https://wellfound.com/jobs/${jobId}-x` });
    seedApplication(key);
    return key;
  };

  it("each mean what the board means by them", () => {
    const pending = seedApplied("4200100", "Founding CTO");
    const offsite = seedApplied("4200101", "Head of Platform");
    const accepted = seedApplied("4200102", "VP Engineering");
    const notAccepted = seedApplied("4200103", "Staff Engineer");
    const expired = seedApplied("4200104", "Data Lead");

    const ongoing = importTrackerRows("wellfound", { html: fixture("wellfound-labels.html") });
    const archived = importTrackerRows("wellfound", { html: fixture("wellfound-labels-archived.html") });

    expect([ongoing.unknownLabels, archived.unknownLabels]).toEqual([[], []]);
    expect(stageOf(pending)).toBe("applied");
    // The company tracks status elsewhere: the stage stays, the fact is kept.
    expect(stageOf(offsite)).toBe("applied");
    expect(historyOf(offsite).at(-1)).toEqual(["event", "status tracked offsite"]);
    expect(ongoing.events).toEqual([{ gigKey: offsite, event: "status tracked offsite" }]);
    // "Accepted" is the company wanting to talk. Never an offer.
    expect(stageOf(accepted)).toBe("screen");
    expect(stageOf(notAccepted)).toBe("rejected");
    expect(stageOf(expired)).toBe("expired");
  });

  it.each([
    ["Rejected", "rejected"],
    ["Declined", "rejected"],
    ["Withdrawn", "withdrawn"],
    ["Interview", "interview"],
    ["Interviewing", "interview"],
  ])("maps %s from the archived fixture to %s", (label, stage) => {
    const key = seedApplied("4200103", "Staff Engineer");
    const html = fixture("wellfound-labels-archived.html").replace("Not Accepted", label);
    expect(importTrackerRows("wellfound", { html }).unknownLabels).toEqual([]);
    expect(stageOf(key)).toBe(stage);
  });

  it("never reads Accepted as an offer, and does not pull an interview back to screen", () => {
    expect(Object.values(wellfoundTracker.labels).some((l) => "stage" in l && l.stage === "offer")).toBe(false);
    const key = seedApplied("4200102", "VP Engineering");
    const row: TrackerRow = { company: "Northwind Robotics", title: "VP Engineering", stageLabel: "Accepted", applicationUrl: "https://wellfound.com/jobs/applications/700200102-4200102" };
    reconcileTrackerRows(wellfoundTracker, [{ ...row, stageLabel: "Interview" }]);
    reconcileTrackerRows(wellfoundTracker, [row]);
    expect(stageOf(key)).toBe("interview");
  });
});

describe("application and listing links", () => {
  it("keeps the application href and matches by the explicit job listing link", () => {
    const key = seedGig({ sourceId: "mail-digest", externalId: "message-7", title: "Principal Engineer", url: "https://wellfound.com/jobs/12345-principal-engineer" });
    const html = `<main><article>
      ${rowHtml(1).replace('800001-5001"', '800001-5001?ref=list"')}
      <a href="/jobs/12345-principal-engineer?ref=tracker">View listing</a>
    </article></main>`;
    const [row] = wellfoundTracker.parse!(html);

    expect(row).toMatchObject({
      applicationUrl: "https://wellfound.com/jobs/applications/800001-5001",
      jobUrl: "https://wellfound.com/jobs/12345-principal-engineer",
    });
    expect(importTrackerRows("wellfound", { html }).found[0]?.gigKey).toBe(key);
  });
});

describe("an application's message thread", () => {
  const row: TrackerRow = { company: "Northwind Robotics", title: "VP Engineering", stageLabel: "Accepted", applicationUrl: "https://wellfound.com/jobs/applications/700200102-4200102" };
  const thread = () => listApplicationLedger().map((a) => [a.lastInboundMessageAt, a.repliedSinceInbound]);

  it("is stored as the company's latest message time and whether the applicant has replied since", () => {
    importTrackerRows("wellfound", { rows: [row] });
    expect(thread()).toEqual([[null, null]]);

    importTrackerRows("wellfound", { rows: [{ ...row, thread: { lastInboundAt: "2026-11-30T16:20:00Z", replied: false } }] });
    expect(thread()).toEqual([["2026-11-30T16:20:00.000Z", false]]);

    importTrackerRows("wellfound", { rows: [{ ...row, thread: { lastInboundAt: "2026-11-30T16:20:00Z", replied: true } }] });
    expect(thread()).toEqual([["2026-11-30T16:20:00.000Z", true]]);

    // A later read with no thread on the row leaves what is known alone.
    importTrackerRows("wellfound", { rows: [row] });
    expect(thread()).toEqual([["2026-11-30T16:20:00.000Z", true]]);
  });

  it("keeps the latest inbound and reply when an older snapshot arrives", () => {
    const lastInboundAt = "2026-11-30T16:20:00Z";
    importTrackerRows("wellfound", { rows: [{ ...row, thread: { lastInboundAt, replied: true } }] });
    importTrackerRows("wellfound", { rows: [{ ...row, thread: { lastInboundAt, replied: false } }] });
    importTrackerRows("wellfound", { rows: [{ ...row, thread: { lastInboundAt: "2026-11-29T16:20:00Z", replied: false } }] });
    expect(thread()).toEqual([["2026-11-30T16:20:00.000Z", true]]);

    importTrackerRows("wellfound", { rows: [{ ...row, thread: { lastInboundAt: "2026-12-01T16:20:00Z", replied: false } }] });
    expect(thread()).toEqual([["2026-12-01T16:20:00.000Z", false]]);
  });

  it("refuses a thread whose time is not a date", () => {
    expect(() => importTrackerRows("wellfound", { rows: [{ ...row, thread: { lastInboundAt: "yesterday", replied: false } }] })).toThrow();
  });
});
