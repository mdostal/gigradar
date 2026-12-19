// #291: LinkedIn's job tracker. Fixtures are saved-page shapes with
// invented data; the "page" is a fixture that turns to the next one when
// its Next button is pressed. No browser, no network.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseHTML } from "linkedom";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Page } from "playwright";
import type { Config, SourceConfig } from "../../types.js";

const withBrowserSessionMock = vi.fn();
vi.mock("../../auth/browser-session.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../auth/browser-session.js")>(),
  withBrowserSession: (...args: unknown[]) => withBrowserSessionMock(...args),
}));

import { VerificationChallengeError } from "../../sources/verification-challenge.js";
import { listApplicationLedger, listGigs } from "../../store/index.js";
import { runDailyTrackerSync } from "../../../scheduler/daily-trackers.js";
import { importTrackerRows } from "../import.js";
import { registerAllTrackers } from "../register-all.js";
import { appliedAtFrom, jobIdFromLinkedInUrl, linkedinTracker, readTrackerTab } from "../linkedin.js";
import { historyOf, seedApplication, seedGig, stageOf, useTrackerDb } from "./tracker-test-helpers.js";

useTrackerDb();

const FIXTURES = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures");
const fixture = (name: string) => fs.readFileSync(path.join(FIXTURES, name), "utf8");
const AT = "2026-12-01T12:00:00.000Z";
const TRACKER = "https://www.linkedin.com/jobs-tracker/";

/** A page of `count` cards starting at job id `from`, with a pager. */
function cardsPage(from: number, count: number, hasNext: boolean): string {
  const cards = Array.from({ length: count }, (_, i) => `<li><div><a href="/jobs/view/${from + i}/"><span>Role ${from + i}</span></a><div><span>Company ${from + i} · Springfield (Remote)</span></div><div><span>Applied 2d ago</span></div></div></li>`);
  return `<html><body><ul>${cards.join("")}</ul><button aria-label="Next"${hasNext ? "" : " disabled"}>Next</button></body></html>`;
}

/**
 * A tracker tab as a browser page: `pages` in order, turned by pressing
 * Next. `addressAfter(turn)` is where the browser is after that many
 * turns; `stuckAt` is a turn after which Next does nothing.
 */
function trackerPage(pages: string[], opts: { addressAfter?: (turn: number) => string; stuckAt?: number } = {}) {
  let turn = 0;
  let document: Document;
  const waits: number[] = [];
  const load = (html: string) => {
    document = parseHTML(html).document as unknown as Document;
    for (const button of document.querySelectorAll("button")) {
      (button as unknown as { click(): void }).click = () => {
        if (button.getAttribute("aria-label") !== "Next") return;
        turn += 1;
        if (opts.stuckAt === undefined || turn <= opts.stuckAt) load(pages[turn]!);
      };
    }
  };
  load(pages[0]!);
  const page = {
    url: () => opts.addressAfter?.(turn) ?? `${TRACKER}?stage=applied`,
    waitForLoadState: async () => undefined,
    waitForSelector: async () => undefined,
    waitForTimeout: async (ms: number) => void waits.push(ms),
    evaluate: async (script: string) => (new Function("document", "window", `return ${script};`) as (d: unknown, w: unknown) => unknown)(document, {}),
  } as unknown as Page;
  return { page, waits };
}

const PACE = { pageWaitMs: () => 3100 };

beforeEach(() => {
  withBrowserSessionMock.mockReset();
});

describe("a tracker card", () => {
  it("is read by its job link and its text: id, company, title, applied age, viewed, downloaded, closed", () => {
    expect(linkedinTracker.parse!(fixture("linkedin-applied-1.html"))).toEqual([
      { company: "Acme Robotics", title: "Fractional CTO", stageLabel: "", jobId: "4100200301", jobUrl: "https://www.linkedin.com/jobs/view/4100200301/", updatedText: "Applied 16h ago", signals: ["Application viewed"] },
      { company: "Harbor Labs", title: "Head of Platform", stageLabel: "", jobId: "4100200302", jobUrl: "https://www.linkedin.com/jobs/view/4100200302/", updatedText: "Applied 3d ago", signals: ["Application viewed", "Resume downloaded"] },
      // A card with no title is still a row: its job id places it.
      { company: "Northwind Robotics", title: "", stageLabel: "", jobId: "4100200303", jobUrl: "https://www.linkedin.com/jobs/view/4100200303/", updatedText: "Applied 3mo ago", signals: ["No longer accepting applications"] },
    ]);
  });

  it("turns an applied age into a date as of when the page was read", () => {
    expect(appliedAtFrom("Applied 16h ago", AT)).toBe("2026-11-30T20:00:00.000Z");
    expect(appliedAtFrom("Applied 3d ago", AT)).toBe("2026-11-28T12:00:00.000Z");
    expect(appliedAtFrom("Applied 2w ago", AT)).toBe("2026-11-17T12:00:00.000Z");
    expect(appliedAtFrom("Applied 3mo ago", AT)).toBe("2026-09-02T12:00:00.000Z");
    expect(appliedAtFrom("Posted 1w ago", AT)).toBeUndefined();
  });

  it("gives its job id from any LinkedIn job URL, and from no other site's", () => {
    expect(jobIdFromLinkedInUrl("https://www.linkedin.com/jobs/view/4100200301/?refId=x")).toBe("4100200301");
    expect(jobIdFromLinkedInUrl("https://www.linkedin.com/jobs/view/fractional-cto-at-acme-4100200301")).toBe("4100200301");
    expect(jobIdFromLinkedInUrl("https://www.linkedin.com/jobs/search/?currentJobId=4100200301")).toBe("4100200301");
    expect(jobIdFromLinkedInUrl("https://jobs.example.com/jobs/view/4100200301")).toBeUndefined();
  });
});

describe("paging through a tab", () => {
  it("reads every page, ten cards at a time, waiting at the given pace before each read", async () => {
    const { page, waits } = trackerPage([cardsPage(1000, 10, true), cardsPage(1010, 10, true), cardsPage(1020, 3, false)]);
    const rows = await readTrackerTab(page, "applied", `${TRACKER}?stage=applied`, PACE);
    expect(rows.map((r) => r.jobId)).toEqual(Array.from({ length: 23 }, (_, i) => String(1000 + i)));
    expect(rows.every((r) => r.list === "applied")).toBe(true);
    expect(waits).toEqual([3100, 3100]);
  });

  it("reads the two saved fixture pages as one list", async () => {
    const { page } = trackerPage([fixture("linkedin-applied-1.html"), fixture("linkedin-applied-2.html")]);
    expect((await readTrackerTab(page, "applied", `${TRACKER}?stage=applied`, PACE)).map((r) => r.jobId)).toEqual(["4100200301", "4100200302", "4100200303", "4100200304", "4100200305"]);
  });

  it("stops with a needs-human error when a turn lands on a checkpoint, returning nothing", async () => {
    const { page } = trackerPage([cardsPage(1000, 10, true), fixture("linkedin-checkpoint.html")], { addressAfter: (turn) => (turn === 0 ? `${TRACKER}?stage=applied` : "https://www.linkedin.com/checkpoint/challenge/AgF") });
    const error = await readTrackerTab(page, "applied", `${TRACKER}?stage=applied`, PACE).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(VerificationChallengeError);
    expect((error as VerificationChallengeError).url).toBe(`${TRACKER}?stage=applied`);
  });

  it("stops with a sign-in error when a turn lands on the login page", async () => {
    const { page } = trackerPage([cardsPage(1000, 10, true), "<html><body><form></form></body></html>"], { addressAfter: (turn) => (turn === 0 ? `${TRACKER}?stage=applied` : "https://www.linkedin.com/login?session_redirect=x") });
    await expect(readTrackerTab(page, "applied", `${TRACKER}?stage=applied`, PACE)).rejects.toThrow(/session expired\/invalid.*sign in/);
  });

  it("ends the tab when Next leads to the empty \"No matches\" page, as the live site does after its last page", async () => {
    const { page } = trackerPage([cardsPage(1000, 10, true), cardsPage(1010, 4, true), "<html><body><main><p>Job tracker</p><p>No matches</p><button>Previous</button><button>Next</button></main></body></html>"]);
    expect((await readTrackerTab(page, "applied", `${TRACKER}?stage=applied`, PACE)).map((r) => r.jobId)).toEqual(Array.from({ length: 14 }, (_, i) => String(1000 + i)));
  });

  it("reports the default tab even when the URL claims the requested tab", async () => {
    const html = cardsPage(1000, 2, false).replace("<body>", '<body><label><input type="radio" checked>Applied · 2</label>');
    const url = `${TRACKER}?stage=draft`;
    const { page } = trackerPage([html], { addressAfter: () => url });
    await expect(readTrackerTab(page, "in_progress", url, PACE)).rejects.toThrow(/requested the in_progress list.*showed the applied list/);
    expect(() => importTrackerRows("linkedin", { html, list: "archived" })).toThrow(/requested the archived list.*showed the applied list/);
  });

  it("refuses a saved copy of a wrong list address instead of importing zero rows", () => {
    const html = fixture("linkedin-wrong-address.html");
    expect(() => linkedinTracker.parse!(html, "in_progress")).toThrow(/wrong list address/);
    expect(linkedinTracker.parse!(html.replace("<main></main>", "<main><p>No matches</p></main>"), "archived")).toEqual([]);
    expect(linkedinTracker.pageUrls).not.toContain(`${TRACKER}?stage=in_progress`);
  });

  it("rejects a draft address that returns only the tabs and an empty shell", async () => {
    const html = '<html><body><nav><label>Saved</label><label>In Progress</label><label>Applied</label></nav><main></main></body></html>';
    const url = `${TRACKER}?stage=draft`;
    const { page } = trackerPage([html], { addressAfter: () => url });
    await expect(readTrackerTab(page, "in_progress", url, PACE)).rejects.toThrow(/empty page without its empty-list message/);
  });

  it("reports a short tab against its own displayed count", async () => {
    const html = cardsPage(1000, 2, false).replace("<body>", '<body><label><input type="radio" checked>Applied · 3</label>');
    const { page } = trackerPage([html]);
    await expect(readTrackerTab(page, "applied", `${TRACKER}?stage=applied`, PACE)).rejects.toMatchObject({ read: 2, reported: 3 });
    expect(importTrackerRows("linkedin", { html })).toMatchObject({ outcome: "partial", rows: 2, reportedRows: 3 });
    expect(listGigs()).toEqual([]);
  });

  it.each(["in_progress", "archived"] as const)("reads the selected %s fixture", async (tab) => {
    const html = fixture(`linkedin-${tab.replace("_", "-")}.html`);
    const url = `${TRACKER}?stage=${tab === "in_progress" ? "draft" : tab}`;
    const { page } = trackerPage([html], { addressAfter: () => url });
    expect(await readTrackerTab(page, tab, url, PACE)).toMatchObject([{ list: tab }]);
    expect(linkedinTracker.parse!(html)).toMatchObject([{ list: tab }]);
  });

  it("throws when Next was pressed and the cards never changed, instead of returning part of the tab", async () => {
    const { page } = trackerPage([cardsPage(1000, 10, true), cardsPage(1010, 10, false)], { stuckAt: 0 });
    await expect(readTrackerTab(page, "applied", `${TRACKER}?stage=applied`, PACE)).rejects.toThrow(/did not show its next page after 10 cards/);
  });
});

describe("fetchApplications", () => {
  const cfg: SourceConfig = { id: "linkedin", enabled: true, settings: { sessionStatePath: "/fake/linkedin.json" } };
  interface SessionOptions { url: string; allowedOrigins: string[]; attended: boolean; isAuthenticated(page: unknown): Promise<boolean> }

  it("reads the five tabs one after another, on linkedin.com only", async () => {
    const order: string[] = [];
    let open = 0;
    withBrowserSessionMock.mockImplementation(async (options: SessionOptions) => {
      expect(open).toBe(0);
      open += 1;
      order.push(options.url);
      await Promise.resolve();
      open -= 1;
      expect(options).toMatchObject({ sourceId: "linkedin", allowedOrigins: ["linkedin.com"], attended: false });
      return options.url.endsWith("stage=applied") ? [{ company: "Acme Robotics", title: "Fractional CTO", stageLabel: "", jobId: "4100200301", list: "applied" }] : [];
    });
    const rows = await linkedinTracker.fetchApplications!(cfg);
    expect(order).toEqual(["applied", "interview", "draft", "saved", "archived"].map((s) => `${TRACKER}?stage=${s}`));
    expect(rows).toHaveLength(1);
  });

  it("treats a sign-in address as signed out and a checkpoint address as needing a person", async () => {
    let check: SessionOptions["isAuthenticated"] | undefined;
    withBrowserSessionMock.mockImplementation(async (options: SessionOptions) => {
      check = options.isAuthenticated;
      return [];
    });
    await linkedinTracker.fetchApplications!(cfg);
    expect(await check!({ url: () => `${TRACKER}?stage=saved` })).toBe(true);
    expect(await check!({ url: () => "https://www.linkedin.com/authwall?trk=x" })).toBe(false);
    expect(await check!({ url: () => "https://www.linkedin.com/login" })).toBe(false);
    await expect(check!({ url: () => "https://www.linkedin.com/checkpoint/challenge/AgF" })).rejects.toBeInstanceOf(VerificationChallengeError);
  });

  it("says what is missing before opening a browser when the source has neither a session file nor a running browser", async () => {
    await expect(linkedinTracker.fetchApplications!({ id: "linkedin", enabled: true, settings: {} })).rejects.toThrow(/sessionStatePath.*cdpUrl.*import_tracker_rows/);
    expect(withBrowserSessionMock).not.toHaveBeenCalled();
  });
});

describe("the daily sync", () => {
  const configWith = (settings: Record<string, unknown>) => ({ sources: [{ id: "linkedin", enabled: true, settings }] }) as unknown as Config;

  it("leaves LinkedIn out until its source has a way to sign in, and runs it once it has", async () => {
    registerAllTrackers();
    const syncTrackerFn = vi.fn(async (trackerId: string) => ({ trackerId, rows: 0, moved: [], found: [], current: [], events: [], unfinished: [], unmatched: [], unknownLabels: [] }));
    // The public job search is on, nothing else: not a tracker the owner set up.
    expect(await runDailyTrackerSync({ config: configWith({ searchKeywords: "fractional" }), timezone: "UTC", now: AT, syncTrackerFn })).toBeUndefined();
    expect(syncTrackerFn).not.toHaveBeenCalled();

    const summary = await runDailyTrackerSync({ config: configWith({ cdpUrl: "http://127.0.0.1:9222" }), timezone: "UTC", now: AT, syncTrackerFn });
    expect(summary?.synced).toEqual(["linkedin"]);
  });

  it("asks for a LinkedIn snapshot every day once one has been imported, with no session set up", async () => {
    registerAllTrackers();
    importTrackerRows("linkedin", { rows: [], takenAt: AT });
    const summary = await runDailyTrackerSync({ config: configWith({ searchKeywords: "fractional" }), timezone: "UTC", now: "2026-12-02T12:00:00Z" });
    expect(summary?.needsHuman).toMatchObject([{ trackerId: "linkedin", board: "LinkedIn", importCommand: "npm run trackers:import -- --tracker 'linkedin' --rows rows.json" }]);
    expect(summary?.needsSignIn).toEqual([]);
  });
});

describe("reconciling the tracker", () => {
  const scanned = (jobId: string, title: string) => seedGig({ sourceId: "linkedin", externalId: jobId, title, url: `https://www.linkedin.com/jobs/view/${jobId}` });

  it("matches on the job id across sources, records viewed, downloaded and closed as events, and dates the application", () => {
    const own = scanned("4100200301", "Fractional CTO (Contract)");
    seedApplication(own);
    // Found through a digest mail: another source id, a LinkedIn URL.
    const other = seedGig({ sourceId: "mail-digest", externalId: "d-9", title: "Platform Lead", url: "https://www.linkedin.com/jobs/view/head-of-platform-at-harbor-labs-4100200302?trk=mail" });
    // The card with no title: only its id can place it.
    const untitled = scanned("4100200303", "Engineering Manager");

    const result = importTrackerRows("linkedin", { html: fixture("linkedin-applied-1.html"), takenAt: AT, list: "applied" });

    expect(result.unmatched).toEqual([]);
    expect(result.unknownLabels).toEqual([]);
    expect(result.current.map((c) => c.gigKey)).toEqual([own]);
    expect(result.found.map((f) => [f.gigKey, f.stage, f.gigCreated])).toEqual([[other, "applied", false], [untitled, "applied", false]]);
    expect(listGigs()).toHaveLength(3);
    // Viewed, downloaded and closed happened to the application; none of them is a stage.
    expect([stageOf(own), stageOf(other), stageOf(untitled)]).toEqual(["applied", "applied", "applied"]);
    expect(historyOf(own).slice(1)).toEqual([["event", "application viewed"]]);
    expect(historyOf(other).slice(1)).toEqual([["event", "application viewed"], ["event", "resume downloaded"]]);
    expect(historyOf(untitled).slice(1)).toEqual([["event", "posting closed"]]);
    const ledger = new Map(listApplicationLedger().map((a) => [a.gigKey, a]));
    expect([ledger.get(other)!.submittedAt, ledger.get(other)!.dateKnown]).toEqual(["2026-11-28T12:00:00.000Z", true]);
    expect(ledger.get(untitled)!.submittedAt).toBe("2026-09-02T12:00:00.000Z");
  });

  it("creates a gig for a titled card nothing matches, and reports an untitled one it cannot place", () => {
    const result = importTrackerRows("linkedin", { html: fixture("linkedin-applied-2.html"), takenAt: AT, list: "applied" });
    expect(result.found.map((f) => [f.gigKey, f.title, f.company, f.gigCreated])).toEqual([["linkedin:4100200304", "VP Engineering", "Lakeshore Analytics", true]]);
    expect(result.unmatched.map((u) => [u.jobId, u.reason])).toEqual([["4100200305", "no-title"]]);
    expect(listGigs()).toHaveLength(1);
  });

  it("moves an application on the interview tab to interview", () => {
    const key = scanned("4100200302", "Head of Platform");
    seedApplication(key);
    const result = importTrackerRows("linkedin", { html: fixture("linkedin-interview.html"), takenAt: AT, list: "interview" });
    expect(result.moved.map((m) => [m.gigKey, m.from, m.to, m.label])).toEqual([[key, "applied", "interview", "Interview"]]);
  });

  it("lists an in-progress card as unfinished and records no application for it", () => {
    const key = scanned("4100200306", "Staff Engineer");
    const result = importTrackerRows("linkedin", { html: fixture("linkedin-in-progress.html"), takenAt: AT, list: "in_progress" });
    expect(result.unfinished).toEqual([{ gigKey: key, title: "Staff Engineer", company: "Acme Robotics", jobId: "4100200306", jobUrl: "https://www.linkedin.com/jobs/view/4100200306/" }]);
    expect([result.found, result.moved, result.current]).toEqual([[], [], []]);
    expect(listApplicationLedger()).toEqual([]);
  });

  it("ignores the saved tab, and any card it cannot tell is an application", () => {
    const saved = importTrackerRows("linkedin", { html: fixture("linkedin-saved.html"), takenAt: AT, list: "saved" });
    // No tab named: a card with no "Applied ... ago" is not assumed to be one.
    const unnamed = importTrackerRows("linkedin", { html: fixture("linkedin-saved.html"), takenAt: AT });
    for (const result of [saved, unnamed]) expect([result.rows, result.found, result.unfinished, result.unmatched]).toEqual([1, [], [], []]);
    expect(listGigs()).toEqual([]);
  });

  it("takes an applied page with no tab named as applications, by its Applied ages", () => {
    const result = importTrackerRows("linkedin", { html: fixture("linkedin-applied-2.html"), takenAt: AT });
    expect(result.found.map((f) => f.gigKey)).toEqual(["linkedin:4100200304"]);
  });

  it("refuses a checkpoint page: it holds no cards", () => {
    expect(linkedinTracker.parse!(fixture("linkedin-checkpoint.html"))).toEqual([]);
    expect(() => importTrackerRows("linkedin", { html: fixture("linkedin-checkpoint.html") })).toThrow(/no application rows found/);
  });
});

describe("the live card markup (read signed in, 2026-12-04)", () => {
  const card = (id: string, heading: string, rest: string) =>
    `<div><div><button type="button" aria-label="More options"></button></div><div><a href="https://www.linkedin.com/jobs/view/${id}/" target="_blank"><div><figure aria-hidden="true"></figure><div><p>${heading}</p>${rest}</div></div></a></div><div><p>Notes</p><a href="https://www.linkedin.com/jobs-tracker/?stage=applied">Add note</a></div></div>`;
  const page = `<html><body><main>${card("4100200401", "Senior AI Architect", "<p>Harbor Labs · United States (Remote)</p><div><p>Applied 2h ago</p><p>(Posted 3d ago)</p></div>")}${card(
    "4100200402",
    '<span>Principal Solutions Architect (Verified job)</span><span aria-hidden="true">Principal Solutions Architect<span> </span></span>',
    "<p>Acme Robotics · Bloomington, IL (Remote)</p><p>No longer accepting applications</p>",
  )}</main></body></html>`;

  it("takes the title from the link's first paragraph, without the company, the dates or the verified badge", () => {
    const rows = linkedinTracker.parse!(page);
    expect(rows.map((r) => [r.jobId, r.title, r.company])).toEqual([
      ["4100200401", "Senior AI Architect", "Harbor Labs"],
      ["4100200402", "Principal Solutions Architect", "Acme Robotics"],
    ]);
    expect(rows[0]!.updatedText).toBe("Applied 2h ago");
    expect(rows[1]!.signals).toEqual(["No longer accepting applications"]);
  });

  it("never records an application from the archived tab", () => {
    expect(linkedinTracker.lists?.archived).toBe("not-applied");
  });
});
