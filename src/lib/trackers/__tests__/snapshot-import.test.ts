// #302: a board's rows reach the reconciler three ways (gigradar's own
// fetch, a saved page, rows a page-side extractor returned) and all three
// must end in the same ledger. Fixtures are saved pages with invented
// data. No browser and no network: the "page" is the fixture, parsed, and
// the extractor script is run over it as text, the way a browser would.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { transformSync } from "esbuild";
import { parseHTML } from "linkedom";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Config, SourceConfig } from "../../types.js";

const withBrowserSessionMock = vi.fn();
vi.mock("../../auth/browser-session.js", () => ({
  withBrowserSession: (...args: unknown[]) => withBrowserSessionMock(...args),
}));

import { closeDb, listApplicationLedger, listGigs } from "../../store/index.js";
import { listApplicationDue } from "../../store/application-due.js";
import { latestTrackerRuns } from "../../store/tracker-runs.js";
import { listTrackerSnapshots } from "../../store/tracker-snapshots.js";
import { runDailyTrackerSync } from "../../../scheduler/daily-trackers.js";
import { importTrackerRows } from "../import.js";
import { syncTracker } from "../reconcile.js";
import { BUILTIN_TRACKERS, registerAllTrackers } from "../register-all.js";
import { getTracker, registerTracker, type StatusTracker, type TrackerRow } from "../tracker.js";
import { historyOf, seedApplication, seedGig, stageOf, useTrackerDb } from "./tracker-test-helpers.js";

useTrackerDb();
registerAllTrackers();

const FIXTURES = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures");
const fixture = (name: string) => fs.readFileSync(path.join(FIXTURES, name), "utf8");

/** Evaluates an extractor script against a saved page, as a browser's "evaluate" would against the live one. */
function evaluateInPage(script: string, html: string): TrackerRow[] {
  const run = new Function("document", "window", `return ${script};`) as (doc: unknown, win: unknown) => TrackerRow[];
  // Through JSON, as the rows would cross from a page to the caller.
  return JSON.parse(JSON.stringify(run(parseHTML(html).document, { scrollTo: () => undefined }) ?? null)) as TrackerRow[];
}

/** withBrowserSession() as the trackers use it: hands the callback a page that is the fixture for the URL asked for. */
function servePages(pages: Record<string, string>) {
  withBrowserSessionMock.mockImplementation(async (options: { url: string }, run: (page: unknown) => Promise<unknown>) => {
    const html = pages[options.url];
    if (html === undefined) throw new Error(`test: no fixture for ${options.url}`);
    return run({
      waitForLoadState: async () => undefined,
      waitForSelector: async () => undefined,
      waitForTimeout: async () => undefined,
      evaluate: async (script: string) => evaluateInPage(script, html),
    });
  });
}

const AT = "2026-11-20T15:00:00.000Z";
const configFor = (sourceId: string): Config => ({ sources: [{ id: sourceId, enabled: true, settings: { sessionStatePath: "/fake/session.json" } } as SourceConfig] }) as unknown as Config;

/** Everything a sync leaves behind that the owner can see, without wall-clock columns. */
function ledgerState() {
  return {
    gigs: listGigs().map((g) => [g.key, g.title, g.company ?? null, g.status, g.outcomeReason ?? null, g.url]).sort(),
    applications: listApplicationLedger().map((a) => [a.gigKey, a.channel, a.stage, a.submittedAt, a.stageUpdatedAt, a.dateKnown]).sort(),
    history: listGigs().map((g) => [g.key, historyOf(g.key)]).sort(),
  };
}

/** Starts the test's database over, so two ways in can be compared from the same starting point. */
function freshDb(): void {
  closeDb();
  fs.rmSync(process.env.GIGRADAR_DB_PATH!, { force: true });
  for (const suffix of ["-wal", "-shm"]) fs.rmSync(`${process.env.GIGRADAR_DB_PATH}${suffix}`, { force: true });
}

function seedWellfound(): void {
  // One scanned gig the board will match by job id, one application made
  // elsewhere that the archived page will expire.
  seedGig({ sourceId: "wellfound", externalId: "4100200-founding-cto", title: "Founding CTO (Remote)", url: "https://wellfound.com/jobs/4100200-founding-cto" });
  const other = seedGig({ sourceId: "mail-digest", externalId: "d-17", title: "VP Engineering", company: "Lakeshore Analytics", url: "https://wellfound.com/jobs/4100300-vp-engineering" });
  seedApplication(other, "manual");
}

function seedGoFractional(): void {
  const key = seedGig({ sourceId: "gofractional", externalId: "head-of-data-1a2b3c4d", title: "Head of Data", company: "Lakeshore Analytics", url: "https://www.gofractional.com/job/head-of-data-1a2b3c4d" });
  seedApplication(key, "manual");
}

const WELLFOUND_PAGES = {
  "https://wellfound.com/jobs/applications": fixture("wellfound-ongoing.html"),
  "https://wellfound.com/jobs/applications/archived": fixture("wellfound-archived.html"),
};
const WELLFOUND_SYNC_PAGES = {
  ...WELLFOUND_PAGES,
  "https://wellfound.com/jobs/messages": fixture("wellfound-messages.html"),
};

beforeEach(() => {
  withBrowserSessionMock.mockReset();
});

describe("page extractors", () => {
  it("parse a saved Wellfound page into rows, skipping the tab links", () => {
    expect(getTracker("wellfound")!.parse!(fixture("wellfound-ongoing.html"))).toEqual([
      { company: "Acme Robotics", title: "Founding CTO", stageLabel: "Pending", updatedText: "Nov 26", applicationUrl: "https://wellfound.com/jobs/applications/700100200-4100200" },
      { company: "Harbor Labs", title: "Head of Platform", stageLabel: "Under Consideration", updatedText: "Nov 30", deadlineText: "Assessment deadline: 2027-02-11T11:00-05:00", applicationUrl: "https://wellfound.com/jobs/applications/700100201-4100201" },
    ]);
  });

  it("parse a saved GoFractional page into rows, reading the name and the title and not the cell around them", () => {
    expect(getTracker("gofractional")!.parse!(fixture("gofractional-work.html"))).toEqual([
      { company: "Northwind Robotics", title: "Fractional CTO", stageLabel: "Applied", updatedText: "3 days ago", deadlineText: "Coding test", assessmentDomains: ["app.codesignal.com"] },
      { company: "Lakeshore Analytics", title: "Head of Data", stageLabel: "Passed", updatedText: "2 months ago" },
    ]);
  });

  it("reads only the applied list and keeps the board's exact status text", () => {
    const ateam = getTracker("ateam")!;
    expect(ateam.parse!(fixture("ateam-applied.html"))).toEqual([
      {
        company: "Juniper Test Labs", title: "Principal Systems Architect", stageLabel: "Proposed",
        updatedText: "Updated 1 day ago",
        jobUrl: "https://platform.a.team/mission/67a100000000000000000001/apply/67a200000000000000000001/edit/67a300000000000000000001",
        applicationUrl: "https://platform.a.team/mission/67a100000000000000000001/apply/67a200000000000000000001/edit/67a300000000000000000001",
      },
      {
        company: "Cedar Test Works", title: "Staff Data Engineer", stageLabel: "Shortlisted",
        updatedText: "Updated 2 days ago",
        jobUrl: "https://platform.a.team/mission/67a100000000000000000002/apply/67a200000000000000000002/edit/67a300000000000000000002",
        applicationUrl: "https://platform.a.team/mission/67a100000000000000000002/apply/67a200000000000000000002/edit/67a300000000000000000002",
      },
      {
        company: "Linden Cloud", title: "AI Platform Lead", stageLabel: "In review",
        jobUrl: "https://platform.a.team/mission/67a100000000000000000003/apply/67a200000000000000000003/edit/67a300000000000000000003",
        applicationUrl: "https://platform.a.team/mission/67a100000000000000000003/apply/67a200000000000000000003/edit/67a300000000000000000003",
      },
      {
        company: "Alder Systems", title: "Fractional VP Engineering", stageLabel: "On Hold",
        jobUrl: "https://platform.a.team/mission/67a100000000000000000004/apply/67a200000000000000000004/edit/67a300000000000000000004",
        applicationUrl: "https://platform.a.team/mission/67a100000000000000000004/apply/67a200000000000000000004/edit/67a300000000000000000004",
      },
      {
        company: "Birch Data", title: "Cloud Infrastructure Lead", stageLabel: "Role canceled",
        jobUrl: "https://platform.a.team/mission/67a100000000000000000005/apply/67a200000000000000000005/edit/67a300000000000000000005",
        applicationUrl: "https://platform.a.team/mission/67a100000000000000000005/apply/67a200000000000000000005/edit/67a300000000000000000005",
      },
      {
        company: "Maple Robotics", title: "Embedded Firmware Architect", stageLabel: "Skills mismatch",
        jobUrl: "https://platform.a.team/mission/67a100000000000000000006/apply/67a200000000000000000006/edit/67a300000000000000000006",
        applicationUrl: "https://platform.a.team/mission/67a100000000000000000006/apply/67a200000000000000000006/edit/67a300000000000000000006",
      },
    ]);
    const braintrust = getTracker("braintrust")!;
    expect(braintrust.parse!(fixture("braintrust-open-applications.html"))).toEqual([
      {
        company: "Hawthorn Test Works", title: "Data Platform Lead", stageLabel: "Applied",
        updatedText: "Yesterday", jobUrl: "https://app.usebraintrust.com/jobs/1000000207/",
        applicationUrl: "https://app.usebraintrust.com/my-work/applications/test-41",
      },
      {
        company: "Cedar Test Works", title: "Infrastructure Lead", stageLabel: "Applied",
        jobUrl: "https://app.usebraintrust.com/jobs/1000000208/",
      },
    ]);
    expect(braintrust.parse!(fixture("braintrust-closed-applications.html"))).toEqual([
      {
        company: "Spruce Analytics", title: "Staff ML Engineer", stageLabel: "Closed",
        updatedText: "2 weeks ago", jobUrl: "https://app.usebraintrust.com/jobs/1000000301/",
        list: "closed",
      },
    ]);
    expect(braintrust.parse!('<main><h1>Sign in</h1><a href="/jobs/123/">Browse jobs</a></main>')).toEqual([]);
  });

  it("ship a script for every built-in tracker that stands alone and returns what parse() returns", () => {
    const pages: Record<string, string[]> = {
      ateam: ["ateam-applied.html"],
      axialsearch: ["axial-applications.html"],
      braintrust: ["braintrust-open-applications.html", "braintrust-closed-applications.html"],
      indeed: ["indeed-applied.html"],
      talenthop: ["talenthop-applied.html"],
      ziprecruiter: ["ziprecruiter-applied.html"],
      dice: ["dice-applied.html"],
      glassdoor: ["glassdoor-applied.html"],
      builtin: ["builtin-applied.html"],
      wellfound: ["wellfound-ongoing.html", "wellfound-archived.html"],
      gofractional: ["gofractional-work.html", "gofractional-past-jobs.html", "gofractional-list.html"],
      mygreenhouse: ["mygreenhouse-applications.html"],
      workday: ["workday-user-home.html"],
      linkedin: ["linkedin-applied-1.html", "linkedin-applied-2.html", "linkedin-interview.html", "linkedin-in-progress.html", "linkedin-saved.html", "linkedin-archived.html"],
    };
    for (const tracker of BUILTIN_TRACKERS) {
      if (tracker.statusSource === "mail-only") continue;
      expect(tracker.extractorScript, tracker.id).toBeTypeOf("string");
      expect(tracker.parse, tracker.id).toBeTypeOf("function");
      // A build helper or an import in the text would be undefined in a page.
      expect(tracker.extractorScript).not.toMatch(/__name|__vite|import\(|require\(/);
      // The runtime (tsx) builds with esbuild's keepNames, which wraps any
      // function declared by name inside the extractor in a helper the
      // page does not have. Build the text the same way and look for it.
      // (The one wrap it always adds is for the extractor function itself, which is not part of the shipped text.)
      const helperCalls = transformSync(`const rows = ${tracker.extractorScript};`, { keepNames: true }).code.split("__name(").length - 1;
      expect(helperCalls, `${tracker.id}: a function declared by name inside the extractor`).toBeLessThanOrEqual(1);
      const builtInPages = pages[tracker.id];
      const htmlPages: string[] = builtInPages ? builtInPages.map(fixture) : [
        JSON.parse(fs.readFileSync(path.join(FIXTURES, "..", `${tracker.id}.generated.fixture.json`), "utf8")).html,
      ];
      for (const html of htmlPages) {
        const rows = evaluateInPage(tracker.extractorScript!, html);
        expect(rows.length).toBeGreaterThan(0);
        expect(rows).toEqual(tracker.parse!(html));
      }
    }
  });
});

describe("the same ledger whichever way the rows arrive", () => {
  it("Wellfound: fetch, saved pages, and extractor rows", async () => {
    seedWellfound();
    servePages(WELLFOUND_SYNC_PAGES);
    const fetched = await syncTracker("wellfound", configFor("wellfound"), { now: AT });
    const afterFetch = ledgerState();
    expect(listApplicationDue().filter((row) => row.kind === "needs-reply")).toEqual(expect.arrayContaining([
      expect.objectContaining({ company: "Fern Labs", evidence: "https://wellfound.com/jobs/messages/fern-84" }),
      expect.objectContaining({ company: "Northwind Studio", evidence: "https://wellfound.com/jobs/messages/northwind-19" }),
    ]));
    expect(fetched.rows).toBe(3);
    expect(fetched.found.map((f) => [f.gigKey, f.gigCreated])).toEqual([["wellfound:4100200-founding-cto", false], ["wellfound:4100201", true]]);
    expect(fetched.moved.map((m) => [m.gigKey, m.to])).toEqual([["mail-digest:d-17", "expired"]]);
    expect(fetched.unknownLabels.map((u) => u.label)).toEqual(["Under Consideration"]);

    freshDb();
    seedWellfound();
    const fromHtml = [
      importTrackerRows("wellfound", { html: WELLFOUND_PAGES["https://wellfound.com/jobs/applications"], takenAt: AT }),
      importTrackerRows("wellfound", { html: WELLFOUND_PAGES["https://wellfound.com/jobs/applications/archived"], takenAt: AT }),
    ];
    expect(ledgerState()).toEqual(afterFetch);
    expect(fromHtml.flatMap((r) => r.found)).toEqual(fetched.found);
    expect(fromHtml.flatMap((r) => r.moved)).toEqual(fetched.moved);
    expect(fromHtml.flatMap((r) => r.unknownLabels)).toEqual(fetched.unknownLabels);

    freshDb();
    seedWellfound();
    const script = getTracker("wellfound")!.extractorScript!;
    const rows = Object.values(WELLFOUND_PAGES).flatMap((html) => evaluateInPage(script, html));
    const fromRows = importTrackerRows("wellfound", { rows, takenAt: AT });
    expect(ledgerState()).toEqual(afterFetch);
    const { threadsSynced, ...applicationResult } = fetched;
    expect(threadsSynced).toBe(2);
    expect(fromRows).toEqual(applicationResult);
  });

  it("GoFractional: fetch, saved page, and extractor rows", async () => {
    seedGoFractional();
    servePages({ "https://app.gofractional.com/work": fixture("gofractional-work.html") });
    const fetched = await syncTracker("gofractional", configFor("gofractional"), { now: AT });
    const afterFetch = ledgerState();
    expect(fetched.moved.map((m) => [m.gigKey, m.to])).toEqual([["gofractional:head-of-data-1a2b3c4d", "rejected"]]);
    expect(fetched.found.map((f) => f.title)).toEqual(["Fractional CTO"]);

    freshDb();
    seedGoFractional();
    const imported = importTrackerRows("gofractional", { html: fixture("gofractional-work.html"), takenAt: AT });
    expect(ledgerState()).toEqual(afterFetch);
    expect(imported).toEqual(fetched);

    freshDb();
    seedGoFractional();
    const rows = evaluateInPage(getTracker("gofractional")!.extractorScript!, fixture("gofractional-work.html"));
    expect(importTrackerRows("gofractional", { rows, takenAt: AT })).toEqual(fetched);
    expect(ledgerState()).toEqual(afterFetch);
    expect(listTrackerSnapshots({ trackerId: "gofractional" })[0]?.rows).toEqual(rows);
  });
});

describe("importTrackerRows", () => {
  const row = (stageLabel: string): TrackerRow => ({ company: "Acme Robotics", title: "Founding CTO", stageLabel, applicationUrl: "https://wellfound.com/jobs/applications/700100200-4100200" });

  it("keeps the rows as a snapshot dated when the page was read, and dates the stage change the same", () => {
    seedWellfound();
    importTrackerRows("wellfound", { rows: [row("Pending")], takenAt: "2026-11-01T10:00:00Z" });
    importTrackerRows("wellfound", { rows: [row("Expired")], takenAt: "2026-11-15T10:00:00Z" });

    const snapshots = listTrackerSnapshots<TrackerRow>({ trackerId: "wellfound" });
    expect(snapshots.map((s) => [s.takenAt, s.via, s.rows.map((r) => r.stageLabel)])).toEqual([
      ["2026-11-01T10:00:00.000Z", "import", ["Pending"]],
      ["2026-11-15T10:00:00.000Z", "import", ["Expired"]],
    ]);
    expect(snapshots[0]!.rows).toEqual([row("Pending")]);
    const application = listApplicationLedger().find((a) => a.gigKey === "wellfound:4100200-founding-cto")!;
    expect([application.stage, application.stageUpdatedAt]).toEqual(["expired", "2026-11-15T10:00:00.000Z"]);
    expect(latestTrackerRuns().map((r) => [r.trackerId, r.last.outcome, r.last.ranAt])).toEqual([["wellfound", "ok", "2026-11-15T10:00:00.000Z"]]);
  });

  it("changes nothing the second time the same rows arrive, and only moves the snapshot's last-seen date", () => {
    seedWellfound();
    importTrackerRows("wellfound", { rows: [row("Expired")], takenAt: "2026-11-01T10:00:00Z" });
    const before = ledgerState();
    const again = importTrackerRows("wellfound", { rows: [row("Expired")], takenAt: "2026-11-02T10:00:00Z" });
    expect(again.moved).toEqual([]);
    expect(again.found).toEqual([]);
    expect(again.current).toHaveLength(1);
    expect(ledgerState()).toEqual(before);
    expect(listTrackerSnapshots({ trackerId: "wellfound" }).map((s) => [s.takenAt, s.lastSeenAt])).toEqual([["2026-11-01T10:00:00.000Z", "2026-11-02T10:00:00.000Z"]]);
  });

  it("stores the fetch path's read as a snapshot too", async () => {
    servePages(WELLFOUND_SYNC_PAGES);
    await syncTracker("wellfound", configFor("wellfound"), { now: AT });
    expect(listTrackerSnapshots<TrackerRow>({ trackerId: "wellfound" }).map((s) => [s.takenAt, s.via, s.rows.length])).toEqual([[AT, "fetch", 3]]);
  });

  it("refuses a saved page with no rows (a sign-in page) and writes nothing, but takes an explicitly empty list", () => {
    expect(() => importTrackerRows("wellfound", { html: fixture("sign-in.html") })).toThrow(/no application rows found/);
    expect(listTrackerSnapshots({ trackerId: "wellfound" })).toEqual([]);
    expect(latestTrackerRuns()).toEqual([]);
    expect(importTrackerRows("wellfound", { rows: [] }).rows).toBe(0);
    expect(listTrackerSnapshots({ trackerId: "wellfound" })).toHaveLength(1);
  });

  it("rejects input it cannot trust, writing nothing", () => {
    expect(() => importTrackerRows("wellfound", {})).toThrow(/either rows or html/);
    expect(() => importTrackerRows("wellfound", { rows: [], html: "<p>" })).toThrow(/either rows or html/);
    expect(() => importTrackerRows("nope", { rows: [] })).toThrow(/no status tracker "nope"/);
    expect(() => importTrackerRows("wellfound", { rows: [row("Pending")], takenAt: "next tuesday" })).toThrow(/not a date/);
    expect(() => importTrackerRows("wellfound", { rows: [row("Pending")], takenAt: "2999-01-01T00:00:00Z" })).toThrow(/future/);
    expect(() => importTrackerRows("wellfound", { rows: { title: "not a list" } })).toThrow();
    expect(() => importTrackerRows("wellfound", { rows: [{ title: 7 }] })).toThrow();
    expect(() => importTrackerRows("wellfound", { rows: [{ ...row("Pending"), applicationUrl: "not a url" }] })).toThrow();
    expect(listGigs()).toEqual([]);
    expect(listTrackerSnapshots({ trackerId: "wellfound" })).toEqual([]);
  });

  it("drops keys a row should not have before anything is stored", () => {
    importTrackerRows("wellfound", { rows: [{ ...row("Pending"), cookie: "x", html: "<b>" }] });
    expect(listTrackerSnapshots<TrackerRow>({ trackerId: "wellfound" })[0]!.rows).toEqual([row("Pending")]);
  });
});

describe("a tracker with no fetch of its own", () => {
  const importOnly: StatusTracker = {
    id: "import-only-board",
    label: "Import-only board",
    auth: "browser-session",
    listUrl: "https://board.example.com/applications",
    labels: { open: { stage: "applied" }, closed: { stage: "rejected" } },
  };

  it("is fed by import, refuses a sync with a pointer to the import, and is reported by the daily sync", async () => {
    if (!getTracker(importOnly.id)) registerTracker(importOnly);
    const result = importTrackerRows(importOnly.id, { rows: [{ company: "Harbor Labs", title: "Staff Engineer", stageLabel: "Closed", jobId: "j-9" }] });
    expect(result.found.map((f) => [f.gigKey, f.stage])).toEqual([["import-only-board:j-9", "rejected"]]);
    expect(stageOf("import-only-board:j-9")).toBe("rejected");

    await expect(syncTracker(importOnly.id, configFor(importOnly.id))).rejects.toThrow(/no fetch of its own.*import_tracker_rows/);
    expect(() => importTrackerRows(importOnly.id, { html: "<p>x</p>" })).toThrow(/cannot parse a saved page/);

    const summary = await runDailyTrackerSync({ config: configFor(importOnly.id), timezone: "UTC" });
    expect(summary?.needsHuman).toMatchObject([{ trackerId: importOnly.id, reason: "This tracker imports snapshots only." }]);
  });
});
