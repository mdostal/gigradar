import type { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openIsolatedDb } from "@/lib/store/db";
import { channelGroup, loadScoreboard, OUTCOME_STAGES } from "./scoreboard";

// Every figure the scoreboard shows is checked against a SQL count over the
// same fixture, so the tool, the app and the fallback page can't drift from
// the store.

const NOW = Date.parse("2026-12-16T18:00:00.000Z");
const REPLY_STAGES = "('assessment','screen','proposed','interview','offer','rejected')";
const PAST_APPLIED = `(${OUTCOME_STAGES.map((s) => `'${s}'`).join(",")})`;

let db: DatabaseSync;

interface Row {
  key: string;
  source: string;
  url: string;
  channel: string;
  submitted: string;
  dateKnown?: 0 | 1;
  stage: string;
  history?: [toStage: string, at: string][];
}

function addApplication(row: Row): void {
  db.prepare("INSERT INTO gigs (key, source_id, external_id, title, url, first_seen, last_seen) VALUES (?, ?, ?, ?, ?, ?, ?)")
    .run(row.key, row.source, row.key, `Role ${row.key}`, row.url, row.submitted, row.submitted);
  db.prepare("INSERT INTO applications (gig_key, channel, submitted_at, stage, date_known) VALUES (?, ?, ?, ?, ?)")
    .run(row.key, row.channel, row.submitted, row.stage, row.dateKnown ?? 1);
  let from = "applied";
  for (const [to, at] of row.history ?? []) {
    db.prepare("INSERT INTO application_stage_history (gig_key, kind, from_stage, to_stage, at, learned_from, recorded_at) VALUES (?, 'stage', ?, ?, ?, 'test', ?)")
      .run(row.key, from, to, at, at);
    from = to;
  }
}

function addQueue(gigKey: string, state: string): void {
  db.prepare("INSERT INTO apply_queue (gig_key, platform, url, role, state, created_at, updated_at) VALUES (?, 'greenhouse', ?, 'Role', ?, ?, ?)")
    .run(gigKey, `https://example.com/${gigKey}`, state, "2026-12-16T00:00:00.000Z", "2026-12-16T00:00:00.000Z");
}

function addQuestion(key: string, status: string): void {
  db.prepare("INSERT INTO needs_answer (question_key, question, kind, status, created_at) VALUES (?, ?, 'text', ?, ?)")
    .run(key, `Question ${key}?`, status, "2026-12-16T00:00:00.000Z");
}

function count(sql: string, ...params: (string | number)[]): number {
  return Number((db.prepare(sql).get(...params) as { n: number }).n);
}

function seed(): void {
  addApplication({ key: "li:1", source: "linkedin", url: "https://www.linkedin.com/jobs/view/1", channel: "linkedin-easy-apply", submitted: "2026-12-15T10:00:00.000Z", stage: "applied" });
  addApplication({
    key: "li:2", source: "linkedin", url: "https://www.linkedin.com/jobs/view/2", channel: "manual", submitted: "2026-12-01T10:00:00.000Z", stage: "screen",
    history: [["screen", "2026-12-05T10:00:00.000Z"]],
  });
  addApplication({
    key: "board:3", source: "board", url: "https://job-boards.greenhouse.io/acme/jobs/3", channel: "manual", submitted: "2026-11-01T10:00:00.000Z", stage: "rejected",
    history: [["rejected", "2026-11-11T10:00:00.000Z"]],
  });
  addApplication({ key: "wellfound:4", source: "wellfound", url: "https://wellfound.com/jobs/4", channel: "manual", submitted: "2026-12-10T10:00:00.000Z", stage: "expired" });
  addApplication({ key: "ateam:5", source: "ateam", url: "https://a.team/missions/5", channel: "manual", submitted: "2026-10-01T10:00:00.000Z", dateKnown: 0, stage: "ghosted" });
  addApplication({ key: "indeed:6", source: "indeed", url: "https://www.indeed.com/viewjob?jk=6", channel: "manual", submitted: "2026-12-09T10:00:00.000Z", stage: "withdrawn" });
  addApplication({
    key: "import:7", source: "import", url: "https://example.com/jobs/7", channel: "manual", submitted: "2026-11-18T10:00:00.000Z", stage: "interview",
    history: [["screen", "2026-11-20T10:00:00.000Z"], ["interview", "2026-11-25T10:00:00.000Z"]],
  });
  addApplication({ key: "li:8", source: "linkedin", url: "https://www.linkedin.com/jobs/view/8", channel: "linkedin-easy-apply", submitted: "2026-11-05T10:00:00.000Z", stage: "viewed" });
  for (const [key, state] of [["q:1", "queued"], ["q:2", "queued"], ["q:3", "queued"], ["q:4", "parked"], ["q:5", "done"], ["q:6", "deferred"]] as const) addQueue(key, state);
  addQuestion("a", "open");
  addQuestion("b", "open");
  addQuestion("c", "answered");
}

beforeEach(() => {
  db = openIsolatedDb();
});

afterEach(() => {
  db.close();
});

describe("channelGroup", () => {
  it("prefers the channel, then the application url, then the source", () => {
    expect(channelGroup("linkedin-easy-apply", "import")).toBe("linkedin");
    expect(channelGroup("manual", "board", "https://job-boards.greenhouse.io/acme/jobs/3")).toBe("ats");
    expect(channelGroup("manual", "wellfound")).toBe("wellfound");
    expect(channelGroup("manual", "braintrust")).toBe("fractional");
    expect(channelGroup("manual", "indeed", "https://www.indeed.com/viewjob?jk=6")).toBe("other");
    expect(channelGroup("manual", "import", "https://example.com/jobs/7")).toBe("unknown");
    expect(channelGroup("", "")).toBe("unknown");
  });
});

describe("loadScoreboard", () => {
  it("returns zeros and empty series for an empty store", () => {
    const board = loadScoreboard("all", NOW, { db });
    expect(board.done).toMatchObject({ total: 0, undated: 0, undatedNotInRange: 0, byDay: [], byWeek: [] });
    expect(Object.values(board.done.byGroup).every((n) => n === 0)).toBe(true);
    expect(board.inFlight).toEqual({
      queue: { queued: 0, running: 0, parked: 0, deferred: 0 },
      waitingOnReply: { total: 0, byAge: { "0-7": 0, "8-14": 0, "15-30": 0, "over-30": 0, undated: 0 } },
      openNeedsAnswer: 0,
    });
    expect(board.outcomes.everPastApplied).toBe(0);
    expect(board.outcomes.response).toMatchObject({ total: 0, noResponse: 0, replied: 0, withdrawn: 0, noResponseRate: null });
    expect(board.outcomes.replyRate).toBeNull();
    expect(board.outcomes.medianDaysToFirstReply).toBeNull();
    expect(board.outcomes.byGroup.every((g) => g.applications === 0 && g.replyRate === null)).toBe(true);
  });

  it("matches SQL counts over the fixture", () => {
    seed();
    const board = loadScoreboard("all", NOW, { db });

    // Done.
    expect(board.done.total).toBe(count("SELECT COUNT(*) AS n FROM applications"));
    expect(board.done.undated).toBe(count("SELECT COUNT(*) AS n FROM applications WHERE date_known = 0"));
    expect(board.done.byGroup).toEqual({ linkedin: 3, ats: 1, wellfound: 1, fractional: 1, other: 1, unknown: 1 });
    const datedRows = count("SELECT COUNT(*) AS n FROM applications WHERE date_known = 1");
    expect(board.done.byDay.reduce((n, d) => n + d.total, 0)).toBe(datedRows);
    expect(board.done.byWeek.reduce((n, w) => n + w.total, 0)).toBe(datedRows);
    for (const day of board.done.byDay) {
      expect(day.total).toBe(count("SELECT COUNT(*) AS n FROM applications WHERE date_known = 1 AND substr(submitted_at, 1, 10) = ?", day.date));
      expect(Object.values(day.byGroup).reduce((a, b) => a + b, 0)).toBe(day.total);
    }
    expect(board.done.byDay[0]!.date).toBe("2026-11-01");
    expect(board.done.byDay.at(-1)!.date).toBe("2026-12-16");
    expect(board.done.byWeek[0]!.date).toBe("2026-10-26");

    // In flight.
    for (const state of ["queued", "running", "parked", "deferred"] as const) {
      expect(board.inFlight.queue[state]).toBe(count("SELECT COUNT(*) AS n FROM apply_queue WHERE state = ?", state));
    }
    expect(board.inFlight.openNeedsAnswer).toBe(count("SELECT COUNT(*) AS n FROM needs_answer WHERE status = 'open'"));
    const waiting = count(`SELECT COUNT(*) AS n FROM applications a WHERE a.stage IN ('applied','viewed','ghosted')
      AND NOT EXISTS (SELECT 1 FROM application_stage_history h WHERE h.gig_key = a.gig_key AND h.kind = 'stage' AND h.to_stage IN ${REPLY_STAGES})`);
    expect(board.inFlight.waitingOnReply.total).toBe(waiting);
    expect(board.inFlight.waitingOnReply.byAge).toEqual({ "0-7": 1, "8-14": 0, "15-30": 0, "over-30": 1, undated: 1 });

    // Outcomes.
    expect(board.outcomes.everPastApplied).toBe(count(`SELECT COUNT(DISTINCT gig_key) AS n FROM application_stage_history WHERE kind = 'stage' AND to_stage IN ${PAST_APPLIED}`));
    for (const stage of OUTCOME_STAGES) {
      expect(board.outcomes.everReached[stage]).toBe(count("SELECT COUNT(DISTINCT gig_key) AS n FROM application_stage_history WHERE kind = 'stage' AND to_stage = ?", stage));
    }
    for (const [stage, n] of Object.entries(board.outcomes.currentStages)) {
      expect(n).toBe(count("SELECT COUNT(*) AS n FROM applications WHERE stage = ?", stage));
    }
    const replied = count(`SELECT COUNT(*) AS n FROM applications a WHERE a.stage IN ${REPLY_STAGES}
      OR EXISTS (SELECT 1 FROM application_stage_history h WHERE h.gig_key = a.gig_key AND h.kind = 'stage' AND h.to_stage IN ${REPLY_STAGES})`);
    const withdrawn = count("SELECT COUNT(*) AS n FROM applications WHERE stage = 'withdrawn'");
    const r = board.outcomes.response;
    expect(r.replied).toBe(replied);
    expect(r.withdrawn).toBe(withdrawn);
    expect(r.noResponse).toBe(board.done.total - replied - withdrawn);
    expect(r.noResponse + r.replied + r.withdrawn).toBe(r.total);
    expect(r.noResponseRate).toBeCloseTo(r.noResponse / r.total);
    expect(Object.values(r.noResponseByAge).reduce((a, b) => a + b, 0)).toBe(r.noResponse);
    // Replies after 4, 10 and 2 days.
    expect(board.outcomes.medianDaysToFirstReply).toBe(4);
    const linkedin = board.outcomes.byGroup.find((g) => g.group === "linkedin")!;
    expect(linkedin).toEqual({ group: "linkedin", applications: 3, replied: 1, replyRate: 1 / 3, medianDaysToFirstReply: 4, everPastApplied: 1 });
    expect(board.outcomes.byGroup.reduce((n, g) => n + g.applications, 0)).toBe(board.done.total);
  });

  it("keeps undated rows out of dated ranges and reports how many", () => {
    seed();
    const board = loadScoreboard("30d", NOW, { db });
    expect(board.done.undated).toBe(0);
    expect(board.done.undatedNotInRange).toBe(count("SELECT COUNT(*) AS n FROM applications WHERE date_known = 0"));
    expect(board.done.total).toBe(count("SELECT COUNT(*) AS n FROM applications WHERE date_known = 1 AND submitted_at >= ?", new Date(NOW - 30 * 86_400_000).toISOString()));
    expect(board.done.byDay).toHaveLength(31);
    expect(board.done.byDay.reduce((n, d) => n + d.total, 0)).toBe(board.done.total);
    // In flight stays current whatever the range.
    expect(board.inFlight.waitingOnReply.total).toBe(loadScoreboard("all", NOW, { db }).inFlight.waitingOnReply.total);
  });
});
