// The shared reconciler (#289), driven with a made-up board so nothing here
// depends on one site's markup. All companies, titles and ids are invented.
import { describe, expect, it } from "vitest";
import { countRecentApplications, getGig, listApplicationLedger, listApplications, listGigs, listStageHistory, recordApplication, recordScan, setApplicationStage } from "../../store/index.js";
import { listApplicationDue } from "../../store/application-due.js";
import { latestTrackerRuns } from "../../store/tracker-runs.js";
import { reconcileTrackerRows, shouldMoveStage, summarizeTrackerSync, syncTracker } from "../reconcile.js";
import { getTracker, listTrackers, registerTracker, type StatusTracker, type TrackerRow } from "../tracker.js";
import { historyOf, seedApplication, seedGig, stageOf, useTrackerDb } from "./tracker-test-helpers.js";

useTrackerDb();

const board: StatusTracker = {
  id: "exampleboard",
  label: "Example Board",
  auth: "browser-session",
  listUrl: "https://board.example.com/applications",
  labels: {
    "in review": { stage: "applied" },
    "they want to talk": { stage: "screen" },
    "not moving forward": { stage: "rejected" },
    closed: { stage: "expired" },
    "tracked elsewhere": { event: "status tracked offsite" },
    "profile viewed": { event: "viewed" },
  },
  jobIdFromUrl: (url) => url.match(/^https:\/\/board\.example\.com\/jobs\/(\d+)/)?.[1],
  fetchApplications: async () => [],
};

function row(overrides: Partial<TrackerRow> = {}): TrackerRow {
  return { company: "Northwind Robotics", title: "Fractional CTO", stageLabel: "In review", ...overrides };
}

const NOW = "2026-12-04T10:00:00.000Z";

describe("matching", () => {
  it("matches by the board's job id a gig recorded under ANOTHER source id, and makes no duplicate", () => {
    // The gig came in through a digest mail; its URL is the board's listing.
    const key = seedGig({ sourceId: "mail-digest", externalId: "m-88", title: "Fractional Chief Technology Officer", company: "Northwind", url: "https://board.example.com/jobs/4411-fractional-cto" });
    seedApplication(key, "manual");

    const result = reconcileTrackerRows(board, [row({ jobId: "4411", stageLabel: "Not moving forward", applicationUrl: "https://board.example.com/applications/9001-4411" })], { now: NOW });

    expect(result.moved).toEqual([{ gigKey: key, title: "Fractional Chief Technology Officer", company: "Northwind", from: "applied", to: "rejected", label: "Not moving forward" }]);
    expect(result.found).toEqual([]);
    expect(listGigs()).toHaveLength(1);
    expect(getGig(key)).toMatchObject({ status: "archived", outcomeReason: "rejected" });
    expect(listStageHistory({ gigKey: key }).at(-1)).toMatchObject({
      toStage: "rejected", learnedFrom: "tracker", at: NOW, evidence: "Not moving forward (https://board.example.com/applications/9001-4411)",
    });
  });

  it("matches an imported external job id before falling back to the title", () => {
    const key = seedGig({ sourceId: "import", externalId: "4411", title: "Chief Technology Officer" });
    seedApplication(key);
    const result = reconcileTrackerRows(board, [row({ jobId: "4411", stageLabel: "Closed" })], { now: NOW });
    expect(result.moved.map((entry) => entry.gigKey)).toEqual([key]);
    expect(listGigs()).toHaveLength(1);
  });

  it("matches by job URL, then by company and normalised title, across source ids", () => {
    const byUrl = seedGig({ sourceId: "import", externalId: "u1", title: "Head of Platform", company: "Lakeshore Analytics", url: "https://careers.example.org/openings/77?utm_source=mail" });
    const byName = seedGig({ sourceId: "otherboard", externalId: "o1", title: "VP Engineering (Remote)", company: "Harbor Freight Labs, Inc." });
    seedApplication(byUrl);
    seedApplication(byName);

    const result = reconcileTrackerRows(board, [
      row({ company: "Something Else", title: "Platform Lead", jobUrl: "https://careers.example.org/openings/77", stageLabel: "They want to talk" }),
      row({ company: "Harbor Freight Labs", title: "VP Engineering", stageLabel: "Closed" }),
    ], { now: NOW });

    expect(result.moved.map((m) => [m.gigKey, m.to])).toEqual([[byUrl, "screen"], [byName, "expired"]]);
    expect(listGigs()).toHaveLength(2);
  });

  it("records a found application on the stored gig when one exists under another source", () => {
    const key = seedGig({ sourceId: "otherboard", externalId: "o2", title: "Fractional CTO", company: "Northwind Robotics" });

    const result = reconcileTrackerRows(board, [row({ jobId: "5150" })], { now: NOW });

    expect(result.found).toEqual([{ gigKey: key, title: "Fractional CTO", company: "Northwind Robotics", stage: "applied", gigCreated: false }]);
    expect(listGigs()).toHaveLength(1);
    expect(getGig(key)?.status).toBe("applied");
    expect(listApplicationLedger()[0]).toMatchObject({ gigKey: key, channel: "tracker:exampleboard", dateKnown: false });
    expect(historyOf(key)).toEqual([[null, "applied", "tracker"]]);
  });

  it("fills an unknown submission date on a later sync and preserves stage history", () => {
    const appliedAt = "2026-11-20T00:00:00.000Z";
    const application = row({ jobId: "6002", stageLabel: "They want to talk" });
    reconcileTrackerRows(board, [application], { now: NOW });
    const [before] = listApplicationLedger();
    expect(before).toMatchObject({ dateKnown: false, stage: "screen" });

    reconcileTrackerRows(board, [{ ...application, appliedAt }], { now: "2026-12-05T10:00:00.000Z" });
    expect(listApplicationLedger()[0]).toMatchObject({ submittedAt: appliedAt, dateKnown: true, stage: "screen" });
    expect(listStageHistory().map(({ toStage, at }) => [toStage, at])).toEqual([
      ["applied", appliedAt], ["screen", NOW],
    ]);
  });

  it("creates a gig for a row nothing matches, and finds it again on the next run", () => {
    const rows = [row({ jobId: "6001", jobUrl: "https://board.example.com/jobs/6001-fractional-cto", stageLabel: "They want to talk", appliedAt: "2026-11-20T00:00:00.000Z" })];
    const first = reconcileTrackerRows(board, rows, { now: NOW });
    expect(first.found).toEqual([{ gigKey: "exampleboard:6001", title: "Fractional CTO", company: "Northwind Robotics", stage: "screen", gigCreated: true }]);
    expect(getGig("exampleboard:6001")).toMatchObject({ url: "https://board.example.com/jobs/6001-fractional-cto", status: "interview" });
    expect(listApplicationLedger()[0]).toMatchObject({ submittedAt: "2026-11-20T00:00:00.000Z", dateKnown: true });

    const second = reconcileTrackerRows(board, rows, { now: "2026-12-05T10:00:00.000Z" });
    expect(second.found).toEqual([]);
    expect(second.current).toEqual([{ gigKey: "exampleboard:6001", title: "Fractional CTO", stage: "screen" }]);
    expect(listGigs()).toHaveLength(1);
    expect(listStageHistory()).toHaveLength(2);
  });

  it("a row with no id or URL gets a company+title id and the list page as its URL", () => {
    reconcileTrackerRows(board, [row()], { now: NOW });
    expect(getGig("exampleboard:applied-northwind-robotics-fractional-cto")?.url).toBe("https://board.example.com/applications");
  });

  it("matches by title alone, among the board's own gigs, when a side has no company", () => {
    const key = seedGig({ sourceId: "exampleboard", externalId: "slug-a", title: "Fractional CTO — Platform" });
    seedGig({ sourceId: "otherboard", externalId: "slug-b", title: "Fractional CTO - Platform" });
    const result = reconcileTrackerRows(board, [row({ title: "fractional cto: platform" })], { now: NOW });
    expect(result.found.map((f) => f.gigKey)).toEqual([key]);
  });

  it("reports an ambiguous row and writes nothing for it", () => {
    seedGig({ sourceId: "exampleboard", externalId: "dup-1", title: "Fractional CTO" });
    seedGig({ sourceId: "exampleboard", externalId: "dup-2", title: "Fractional CTO" });
    const result = reconcileTrackerRows(board, [row({ company: "" }), row({ title: " " })], { now: NOW });
    expect(result.unmatched.map((u) => [u.reason, u.matchCount])).toEqual([["ambiguous", 2], ["no-title", undefined]]);
    expect(listApplicationLedger()).toEqual([]);
    expect(listGigs()).toHaveLength(2);
  });

  it("puts an assessment from a row it cannot place on the due list with no application", () => {
    seedGig({ sourceId: "exampleboard", externalId: "dup-1", title: "Fractional CTO" });
    seedGig({ sourceId: "exampleboard", externalId: "dup-2", title: "Fractional CTO" });
    reconcileTrackerRows(board, [row({ company: "", deadlineText: "Take-home assignment. Deadline: 2027-02-11T11:00-05:00." })], { now: NOW });
    expect(listApplicationLedger()).toEqual([]);
    expect(listApplicationDue()).toMatchObject([{ gigKey: null, title: "Fractional CTO", kind: "assessment", at: "2027-02-11T16:00:00.000Z", source: "tracker" }]);
  });

  it("reports every fit even when only one gig has an application", () => {
    const first = seedGig({ sourceId: "exampleboard", externalId: "dup-1", title: "Fractional CTO" });
    const applied = seedGig({ sourceId: "exampleboard", externalId: "dup-2", title: "Fractional CTO" });
    seedApplication(applied);
    const result = reconcileTrackerRows(board, [row({ company: "", stageLabel: "Closed" })], { now: NOW });
    expect(result.moved).toEqual([]);
    expect(result.unmatched).toMatchObject([{ reason: "ambiguous", candidateGigKeys: [first, applied] }]);
  });

  it("reports candidates with and without applications in the run summary", () => {
    const first = seedGig({ sourceId: "exampleboard", externalId: "dup-1", title: "Fractional CTO" });
    const second = seedGig({ sourceId: "exampleboard", externalId: "dup-2", title: "Fractional CTO" });
    const third = seedGig({ sourceId: "exampleboard", externalId: "dup-3", title: "Fractional CTO" });
    seedApplication(first);
    seedApplication(second);
    const result = reconcileTrackerRows(board, [row({ company: "", stageLabel: "Closed" })], { now: NOW });
    expect(result.unmatched).toMatchObject([{ reason: "ambiguous", matchCount: 3, candidateGigKeys: [first, second, third] }]);
    expect(result.moved).toEqual([]);
    expect(summarizeTrackerSync(result).ambiguous).toEqual([[first, second, third]]);
  });
});

describe("labels", () => {
  it("reports an unknown label, keeps it verbatim on the application, and leaves the stage alone", () => {
    const key = seedGig({ sourceId: "exampleboard", externalId: "7001", title: "Fractional CTO", company: "Northwind Robotics" });
    seedApplication(key);
    setApplicationStage(key, "interview", { source: "mail" });

    const result = reconcileTrackerRows(board, [row({ jobId: "7001", stageLabel: " Awaiting Committee ", signals: ["constructor"] })], { now: NOW });

    expect(result.unknownLabels.map(({ label, gigKey }) => [label, gigKey])).toEqual([[" Awaiting Committee ", key], ["constructor", key]]);
    expect(result.current).toEqual([{ gigKey: key, title: "Fractional CTO", stage: "interview" }]);
    expect(stageOf(key)).toBe("interview");
    expect(historyOf(key).slice(-2)).toEqual([["event", "label:  Awaiting Committee "], ["event", "label: constructor"]]);
  });

  it("records an event label and extra signals without moving the stage, once", () => {
    const key = seedGig({ sourceId: "exampleboard", externalId: "7002", title: "Fractional CTO", company: "Northwind Robotics" });
    seedApplication(key);
    const rows = [row({ jobId: "7002", stageLabel: "Tracked elsewhere", signals: ["Profile viewed"] })];

    expect(reconcileTrackerRows(board, rows, { now: NOW }).events).toEqual([{ gigKey: key, event: "status tracked offsite" }, { gigKey: key, event: "viewed" }]);
    expect(reconcileTrackerRows(board, rows, { now: NOW }).events).toEqual([]);
    expect(stageOf(key)).toBe("applied");
  });

  it("never lets a board's weaker label undo a stage learned elsewhere", () => {
    expect(shouldMoveStage("interview", "applied")).toBe(false);
    expect(shouldMoveStage("interview", "screen")).toBe(false);
    expect(shouldMoveStage("screen", "interview")).toBe(true);
    expect(shouldMoveStage("rejected", "expired")).toBe(false);
    expect(shouldMoveStage("expired", "rejected")).toBe(true);
    expect(shouldMoveStage("expired", "screen")).toBe(true);
    expect(shouldMoveStage("rejected", "applied")).toBe(false);
  });

  it("clears 'closed before we applied' when the board shows the application", () => {
    const key = seedGig({ sourceId: "exampleboard", externalId: "7003", title: "Fractional CTO", company: "Northwind Robotics" });
    // A later full scan no longer lists it: archived as expired_unapplied.
    recordScan([{ sourceId: "exampleboard", gigs: [{ sourceId: "exampleboard", externalId: "other", title: "Staff Engineer", url: "https://board.example.com/jobs/1-staff-engineer" }] }]);
    expect(getGig(key)).toMatchObject({ status: "archived", outcomeReason: "expired_unapplied" });
    reconcileTrackerRows(board, [row({ jobId: "7003" })], { now: NOW });
    expect(getGig(key)).toMatchObject({ status: "applied", outcomeReason: null });
  });

  it("keeps an application with no known date out of the rolling daily count", () => {
    reconcileTrackerRows(board, [row({ jobId: "8001" }), row({ jobId: "8002", title: "Head of Data", appliedAt: "2026-12-04T08:00:00.000Z" })], { now: NOW });
    expect(listApplicationLedger()).toHaveLength(2);
    expect(countRecentApplications(NOW)).toBe(1);
  });
});

describe("a date-only application (#501)", () => {
  // West of UTC: 2026-12-10 starts at 06:00Z in Chicago. A board's
  // <time datetime="2026-12-10"> reaches the reconciler as 00:00Z, which is
  // 18:00 on Dec 9 there.
  const timeZone = "America/Chicago";
  const boardStamp = "2026-12-10T00:00:00.000Z";

  function seedDayApplication(jobId: string): string {
    const key = seedGig({ sourceId: "mail-digest", externalId: `m-${jobId}`, title: "Fractional CTO", company: "Northwind Robotics", url: `https://board.example.com/jobs/${jobId}-fractional-cto` });
    recordApplication({ gigKey: key, channel: "manual", resumeUsed: null, answersUsed: null, confirmation: null, submittedAt: "2026-12-10" }, { timeZone });
    return key;
  }

  function application(key: string) {
    return listApplications().find((a) => a.gigKey === key);
  }

  it("a tracker sync in the owner's zone leaves the row on its own day and in the cap", async () => {
    const key = seedDayApplication("4501");
    registerTracker({ ...board, id: "dayboard", jobIdFromUrl: board.jobIdFromUrl, fetchApplications: async () => [row({ jobId: "4501", appliedAt: boardStamp })] });
    const config = { sources: [{ id: "dayboard", enabled: true }], profile: { timezone: timeZone } } as never;

    await syncTracker("dayboard", config, { now: "2026-12-10T20:00:00.000Z" });

    expect(application(key)).toMatchObject({ submittedAt: "2026-12-10T06:00:00.000Z", submittedPrecision: "day" });
    // The local day (06:00Z Dec 10 to 06:00Z Dec 11) overlaps a window ending at 05:00Z on Dec 11.
    expect(countRecentApplications("2026-12-11T05:00:00.000Z", { timeZone })).toBe(1);
  });

  it("a caller without the owner's zone never moves a day row", () => {
    const key = seedDayApplication("4502");
    reconcileTrackerRows(board, [row({ jobId: "4502", appliedAt: boardStamp })], { now: "2026-12-10T20:00:00.000Z" });
    expect(application(key)).toMatchObject({ submittedAt: "2026-12-10T06:00:00.000Z", submittedPrecision: "day" });
  });
});

describe("the address an application went out from (#294)", () => {
  it("records the board account's address on an application the tracker finds", async () => {
    const tracker: StatusTracker = { ...board, id: "addressboard", fetchApplications: async () => [row({ jobId: "7001" })] };
    registerTracker(tracker);
    const config = {
      sources: [{ id: "addressboard", enabled: true, settings: { accountEmail: "Board.Account@Example.com" } }],
      applyProfile: { email: "main@example.com" },
    } as never;

    await syncTracker("addressboard", config, { now: NOW });
    expect(listApplications().map((a) => [a.gigKey, a.sentFrom])).toEqual([["addressboard:7001", "board.account@example.com"]]);
  });
});

describe("registry and syncTracker", () => {
  it("registers a tracker like a source, runs it with its configured source, and logs the run", async () => {
    if (!getTracker(board.id)) registerTracker(board);
    expect(() => registerTracker(board)).toThrow(/duplicate tracker id/);
    expect(listTrackers().map((t) => t.id)).toContain("exampleboard");

    let seen: unknown;
    const spy: StatusTracker = { ...board, id: "privateboard", sourceId: "my-private-source", fetchApplications: async (cfg) => { seen = cfg; return [row({ jobId: "9001" })]; } };
    registerTracker(spy);
    const config = { sources: [{ id: "my-private-source", enabled: true, settings: { sessionStatePath: "/invented/path.json" } }] } as never;

    const result = await syncTracker("privateboard", config, { now: NOW });
    expect(seen).toMatchObject({ id: "my-private-source" });
    expect(result.found.map((f) => f.gigKey)).toEqual(["privateboard:9001"]);
    expect(latestTrackerRuns()).toMatchObject([{ trackerId: "privateboard", last: { outcome: "ok", summary: { rows: 1, found: 1, moved: 0 } } }]);

    await expect(syncTracker("nope", config)).rejects.toThrow(/no status tracker registered/);
    await expect(syncTracker("exampleboard", config)).rejects.toThrow(/no "exampleboard" source configured/);
  });
});
