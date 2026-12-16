import type { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openIsolatedDb } from "@/lib/store/db";
import { parseOutcomeRebuildArgs } from "./outcome-trend-cli";
import { isoWeekOf, listOutcomeWeeks, rebuildOutcomeWeeks, weekStartOf, writeCurrentOutcomeWeeks } from "./outcome-trend";

// Wednesday of ISO week 2026-W51 (Mon 12-14 .. Sun 12-20).
const NOW = Date.parse("2026-12-16T18:00:00.000Z");

let db: DatabaseSync;

interface Row {
  key: string;
  source: string;
  url: string;
  channel: string;
  submitted: string;
  dateKnown?: 0 | 1;
  stage: string;
  stageUpdatedAt?: string;
  unavailableSince?: string;
  outcomeReason?: string;
  history?: [toStage: string, at: string, recordedAt?: string][];
}

function addApplication(row: Row): void {
  db.prepare("INSERT INTO gigs (key, source_id, external_id, title, url, first_seen, last_seen, unavailable_since, outcome_reason) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
    .run(row.key, row.source, row.key, `Role ${row.key}`, row.url, row.submitted, row.submitted, row.unavailableSince ?? null, row.outcomeReason ?? null);
  db.prepare("INSERT INTO applications (gig_key, channel, submitted_at, stage, stage_updated_at, date_known) VALUES (?, ?, ?, ?, ?, ?)")
    .run(row.key, row.channel, row.submitted, row.stage, row.stageUpdatedAt ?? null, row.dateKnown ?? 1);
  let from = "applied";
  for (const [to, at, recordedAt] of row.history ?? []) addHistory(row.key, from, to, at, recordedAt ?? at), (from = to);
}

function addHistory(gigKey: string, from: string, to: string, at: string, recordedAt: string): void {
  db.prepare("INSERT INTO application_stage_history (gig_key, kind, from_stage, to_stage, at, learned_from, recorded_at) VALUES (?, 'stage', ?, ?, ?, 'test', ?)")
    .run(gigKey, from, to, at, recordedAt);
}

function seed(): void {
  // W48 (11-23): sent, LinkedIn; screen W49, interview W50.
  addApplication({
    key: "li:1", source: "linkedin", url: "https://www.linkedin.com/jobs/view/1", channel: "linkedin-easy-apply", submitted: "2026-11-24T10:00:00.000Z", stage: "interview",
    history: [["screen", "2026-12-02T10:00:00.000Z"], ["interview", "2026-12-09T10:00:00.000Z"]],
  });
  // W49: sent, direct ATS; rejected W50.
  addApplication({
    key: "board:2", source: "board", url: "https://job-boards.greenhouse.io/acme/jobs/2", channel: "manual", submitted: "2026-12-01T10:00:00.000Z", stage: "rejected",
    history: [["rejected", "2026-12-08T10:00:00.000Z"]],
  });
  // W50: sent, Wellfound; expired with no history row, from stage_updated_at (W51); listing pulled W51.
  addApplication({
    key: "wellfound:3", source: "wellfound", url: "https://wellfound.com/jobs/3", channel: "manual", submitted: "2026-12-08T10:00:00.000Z", stage: "expired",
    stageUpdatedAt: "2026-12-15T10:00:00.000Z", unavailableSince: "2026-12-14T09:00:00.000Z",
  });
  // Undated: not sent in any week, but its screen still counts.
  addApplication({
    key: "ateam:4", source: "ateam", url: "https://a.team/missions/4", channel: "manual", submitted: "2026-12-03T10:00:00.000Z", dateKnown: 0, stage: "screen",
    history: [["screen", "2026-12-10T10:00:00.000Z"]],
  });
  // A rejection that was really the client closing the role: not a reply.
  addApplication({
    key: "board:5", source: "board", url: "https://job-boards.greenhouse.io/acme/jobs/5", channel: "manual", submitted: "2026-12-02T10:00:00.000Z", stage: "rejected",
    outcomeReason: "client_pulled", history: [["rejected", "2026-12-09T10:00:00.000Z"]],
  });
}

beforeEach(() => {
  db = openIsolatedDb();
});

afterEach(() => {
  db.close();
});

describe("ISO weeks", () => {
  it("names weeks by ISO year and number, Monday start", () => {
    expect(weekStartOf(NOW)).toBe("2026-12-14");
    expect(isoWeekOf("2026-12-14")).toBe("2026-W51");
    expect(weekStartOf(Date.parse("2026-12-20T23:59:59.000Z"))).toBe("2026-12-14");
    // 2027-01-01 is a Friday: its week is 2026-W53.
    expect(isoWeekOf(weekStartOf(Date.parse("2027-01-01T12:00:00.000Z")))).toBe("2026-W53");
    expect(isoWeekOf("2027-01-04")).toBe("2027-W01");
    // 2025-12-29 is a Monday whose Thursday is in 2026: 2026-W01.
    expect(isoWeekOf("2025-12-29")).toBe("2026-W01");
  });
});

describe("rebuildOutcomeWeeks", () => {
  it("writes one dense row per week from the first event to the current week", () => {
    seed();
    const weeks = rebuildOutcomeWeeks({ nowMs: NOW }, { db });
    expect(weeks.map((w) => w.week)).toEqual(["2026-W48", "2026-W49", "2026-W50", "2026-W51"]);
    expect(listOutcomeWeeks({ db })).toEqual(weeks);

    const [w48, w49, w50, w51] = weeks;
    expect(w48).toMatchObject({ weekStart: "2026-11-23", sent: 1, replied: 0 });
    expect(w49).toMatchObject({ sent: 2, screen: 1, replied: 1 });
    expect(w50).toMatchObject({ sent: 1, interview: 1, rejected: 1, replied: 2, screen: 1 });
    expect(w51).toMatchObject({ sent: 0, expired: 1, pulled: 1, replied: 0 });
    // The closure is not a rejection or a reply anywhere.
    expect(weeks.reduce((n, w) => n + w.rejected, 0)).toBe(1);
    // By channel group.
    expect(w49!.byGroup.linkedin).toMatchObject({ screen: 1, replied: 1 });
    expect(w49!.byGroup.ats).toMatchObject({ sent: 2 });
    expect(w50!.byGroup.ats).toMatchObject({ rejected: 1, replied: 1 });
    expect(w50!.byGroup.fractional).toMatchObject({ screen: 1, replied: 1 });
    expect(w51!.byGroup.wellfound).toMatchObject({ expired: 1, pulled: 1 });
  });

  it("gives identical rows when run twice", () => {
    seed();
    rebuildOutcomeWeeks({ nowMs: NOW }, { db });
    const first = db.prepare("SELECT * FROM outcome_weekly_snapshots ORDER BY week").all();
    rebuildOutcomeWeeks({ nowMs: NOW }, { db });
    expect(db.prepare("SELECT * FROM outcome_weekly_snapshots ORDER BY week").all()).toEqual(first);
  });

  it("puts a stage event recorded late in the week of its own `at`", () => {
    seed();
    rebuildOutcomeWeeks({ nowMs: NOW }, { db });
    // Recorded now (W51), happened in W48.
    addHistory("board:2", "rejected", "offer", "2026-11-26T10:00:00.000Z", new Date(NOW).toISOString());
    const weeks = rebuildOutcomeWeeks({ nowMs: NOW }, { db });
    expect(weeks.find((w) => w.week === "2026-W48")).toMatchObject({ offer: 1, replied: 1 });
    expect(weeks.find((w) => w.week === "2026-W51")).toMatchObject({ offer: 0 });
    // board:2's first reply moved from W50 to W48.
    expect(weeks.find((w) => w.week === "2026-W50")).toMatchObject({ replied: 1 });
  });

  it("replaces only the weeks from `from` on", () => {
    seed();
    rebuildOutcomeWeeks({ nowMs: NOW }, { db });
    db.prepare("UPDATE outcome_weekly_snapshots SET sent = 99").run();
    const written = rebuildOutcomeWeeks({ from: "2026-12-10", nowMs: NOW }, { db });
    expect(written.map((w) => w.week)).toEqual(["2026-W50", "2026-W51"]);
    expect(listOutcomeWeeks({ db }).map((w) => w.sent)).toEqual([99, 99, 1, 0]);
  });

  it("writes nothing for an empty store", () => {
    expect(rebuildOutcomeWeeks({ nowMs: NOW }, { db })).toEqual([]);
    expect(listOutcomeWeeks({ db })).toEqual([]);
  });
});

describe("writeCurrentOutcomeWeeks", () => {
  it("fills every week on an empty table, then rewrites the current and previous week", () => {
    seed();
    expect(writeCurrentOutcomeWeeks(NOW, { db }).map((w) => w.week)).toEqual(["2026-W48", "2026-W49", "2026-W50", "2026-W51"]);
    db.prepare("UPDATE outcome_weekly_snapshots SET sent = 99").run();
    expect(writeCurrentOutcomeWeeks(NOW, { db }).map((w) => w.week)).toEqual(["2026-W50", "2026-W51"]);
    expect(listOutcomeWeeks({ db }).map((w) => w.sent)).toEqual([99, 99, 1, 0]);
  });
});

describe("parseOutcomeRebuildArgs", () => {
  it("takes nothing or --from with a date", () => {
    expect(parseOutcomeRebuildArgs([])).toEqual({});
    expect(parseOutcomeRebuildArgs(["--from", "2026-12-01"])).toEqual({ from: "2026-12-01" });
    expect(() => parseOutcomeRebuildArgs(["--from"])).toThrow(/Usage/);
    expect(() => parseOutcomeRebuildArgs(["--from", "last week"])).toThrow(/Usage/);
  });
});
