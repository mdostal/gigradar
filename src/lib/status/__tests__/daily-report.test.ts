import { setPriorityLevel } from "../../store/gigs.js";
import { recordHoldEvent } from "../../store/apply-hold-events.js";
import { recordPlatformLimitObservation } from "../../store/platform-limits.js";
import { expect, it } from "vitest";
import { useTempDb } from "../../store/__tests__/apply-store-helpers.js";
import { applyTally, listApplicationLedger, listGigs, recordApplication, recordScan, recordSourceRun } from "../../store/index.js";
import { withApplicationDimensions } from "../../metrics/application-dimensions.js";
import { platformLevelChartModel } from "../../metrics/platform-level-chart.js";
import { getSource } from "../../sources/source.js";
import { configuredBoards, getBoardHealth } from "../board-health.js";
import { storeBoardHealthReaders } from "../board-visits.js";
import { closePreviousDay, getDailyReport } from "../daily-report.js";

const t = useTempDb("daily-report");
const day = "2026-03-08";
const timeZone = "America/Chicago";
const raw = { profile: { timezone: timeZone }, sources: [{ id: "wellfound", enabled: true }],
  apply: { rateLimits: { example: { perDay: 7 } } } };
const now = new Date("2026-03-08T20:00:00Z");
const close = { raw, now: new Date("2026-03-09T05:05:00Z") };

function send(id: string, submittedAt: string) {
  const db = t.db();
  recordScan([{ sourceId: "src", gigs: [{ sourceId: "src", externalId: id, title: "Role", company: "Example", url: "https://example.test/" + id }] }], { db, now: submittedAt });
  recordApplication({ gigKey: "src:" + id, channel: "manual", resumeUsed: null, answersUsed: null, confirmation: null, submittedAt }, { db });
}

it("composes today's actual source models, including a stuck timeline and config", () => {
  const db = t.db();
  send("one", "2026-03-08T08:00:00.000Z");
  recordSourceRun({ sourceId: "wellfound", ranAt: now.toISOString(), outcome: "ok" }, { db });
  db.exec(`INSERT INTO apply_browser_reports(report_id,platform,gig_key,observed_at,status,reason)
      VALUES ('r','example','src:two','2026-03-08T07:00:00.000Z','blocked','captcha')`);
  const before = performance.now();
  const r = getDailyReport(undefined, { raw, now, db });
  console.info("Daily report fixture ms", performance.now() - before);
  expect(r).toMatchObject({ day, state: "in-progress", asOf: now.toISOString(), reconstructed: false,
    platformLimits: expect.arrayContaining([expect.objectContaining({ platform: "example", budgetFrom: "your setting" })]), stuck: { rows: [{ timeline: [{ state: "stuck" }] }] } });
  expect(r.applied).toEqual(platformLevelChartModel({ day, timeZone, groupBy: "applied-on", range: { from: day, to: day },
    rows: withApplicationDimensions(listApplicationLedger({ db }), listGigs({}, { db })) }));
  expect(r.boards).toEqual(getBoardHealth(day, { now, timeZone, readers: storeBoardHealthReaders({ db, now: now.toISOString() }),
    boards: configuredBoards(raw.sources, id => getSource(id)?.auth) }));
});

it("distinguishes measured zero, prehistory, and missing mail coverage", () => {
  const db = t.db();
  recordSourceRun({ sourceId: "wellfound", ranAt: now.toISOString(), outcome: "ok" }, { db });
  expect(getDailyReport(day, { raw, now, db })).toMatchObject({ summary: { applied: { known: true, value: 0 } }, outcomes: { partial: true } });
  expect(getDailyReport("2026-03-07", { raw, now, db })).toMatchObject({ reconstructed: true,
    boards: { boards: [{ light: "no-data" }] }, summary: { applied: { known: false, value: null } } });
  expect(db.prepare("SELECT * FROM daily_report_snapshots").all()).toEqual([]);
});

it("freezes a reconstruction, marks late evidence and keeps the first close", () => {
  const db = t.db();
  const opts = { ...close, db };
  send("older", "2026-03-02T08:00:00.000Z");
  db.exec(`INSERT INTO inbox_followups(mailbox,message_id,thread_id,received_at,kind,mail_outcome,gig_key)
    VALUES ('box','msg','thread',${now.getTime()},'reply','interview','src:older')`);
  const rebuilt = getDailyReport(day, opts);
  expect(rebuilt.outcomes.rows).toMatchObject([{ kind: "Interview", appliedAt: "2026-03-02T08:00:00.000Z" }]);
  closePreviousDay(opts);
  const saved = getDailyReport(day, opts);
  expect(saved).toEqual({ ...rebuilt, reconstructed: false });
  db.prepare("INSERT INTO mailbox_runs(source_id,ran_at,outcome) VALUES ('box',?,'ok')").run(now.toISOString());
  closePreviousDay(opts);
  expect(getDailyReport(day, opts)).toEqual({ ...saved, addedAfterClose: ["mailbox_runs"] });
});

it("uses half-open local midnights across DST and keeps legacy tally cursors exclusive", () => {
  const db = t.db();
  const { start, end } = getDailyReport(day, { ...close, db });
  expect([start, end]).toEqual(["2026-03-08T06:00:00.000Z", "2026-03-09T05:00:00.000Z"]);
  send("start", start);
  send("inside", "2026-03-09T04:59:59.999Z");
  send("end", end);
  send("later", "2026-03-09T06:00:00.000Z");
  expect(applyTally({ sinceIso: start, untilIso: end }, { db })).toMatchObject([{ count: 2 }]);
  expect(applyTally({ sinceIso: start }, { db })).toMatchObject([{ count: 3 }]);
});

it("freezes pacing from a local day's submissions, refusals and evidence", () => {
  const db = t.db();
  const at = now.toISOString();
  const priorityLevels = ["a", "b", "c"].map(id => ({ id, label: id.toUpperCase() }));
  const config = { ...raw, apply: { priorityLevels, companyCaps: { example: { maxApplications: 2, windowDays: 7 } }, pacing: { dailyTarget: 2 },
    rateLimits: { ...raw.apply.rateLimits, demo: { perDay: 8 } } } };
  for (const { id } of priorityLevels) {
    send(id, at);
    setPriorityLevel("src:" + id, { source: "manual", levelId: id, reasons: [] }, { db });
    recordHoldEvent({ at, limitType: "employer-cap", clock: "rolling", windowStart: at,
      reasonCode: "cap", detail: "held: reason " + id, employerKey: "example", gigKey: "src:" + id }, { db });
  }
  const observed = { platform: "demo", kind: "discovered", window: "day", value: 4,
    noticeText: "<b>sample</b>", feeder: "agent-record" } as const;
  recordPlatformLimitObservation(observed, { db, now: at });
  recordHoldEvent({ at: "2026-03-09T04:59:00.000Z", limitType: "platform-hit", clock: "platform-reset",
    platform: "demo", reasonCode: "hit", detail: "Observed stop", windowStart: at }, { db });
  db.prepare(`INSERT INTO apply_reservations(gig_key,platform,local_day,lane,created_at,expires_at,state)
    VALUES ('reserved','demo',?,'test',?,?,'live')`).run(day, at, "2026-03-08T20:30:00.000Z");
  const live = getDailyReport(day, { raw: config, now, db });
  expect(live.target.stoppedBy).toBeNull();
  expect(live.platformLimits.find(p => p.platform === "demo")?.left.value).toBe(3);
  const opts = { ...close, raw: config, db };
  const before = performance.now();
  const r = getDailyReport(day, opts);
  console.info("Pacing fixture ms", performance.now() - before);
  expect(r.target).toMatchObject({ target: 2, applied: { value: 3 }, overBy: { value: 1 },
    stoppedBy: { limitType: "platform-hit", platform: "demo", detail: "Observed stop" } });
  expect(r.target.byLevel.map(l => l.count.value)).toEqual([1, 1, 1, 0]);
  expect(r.platformLimits.find(p => p.platform === "demo")).toMatchObject({
    budgetFrom: "learned (lower than yours)", left: { value: 4 }, evidence: { thirdPartyText: { text: observed.noticeText } },
  });
  expect(r.platformLimits.find(p => p.platform === "example")).not.toHaveProperty("evidence");
  expect(r.employerHolds).toHaveLength(1);
  expect(r.employerHolds[0]?.cap).toMatchObject({ source: "config", value: { value: 2 } });
  expect(r.employerHolds[0]!.roles.map(role => role.reason)).toEqual(["held: reason a", "held: reason b", "held: reason c"]);
  closePreviousDay(opts);
  const saved = getDailyReport(day, opts);
  expect(saved.reconstructed).toBe(false);
  recordPlatformLimitObservation({ ...observed, value: 1 }, { db, now: close.now.toISOString() });
  db.prepare("DELETE FROM daily_report_snapshots WHERE day=?").run(day);
  const rebuilt = getDailyReport(day, opts);
  expect(rebuilt.reconstructed).toBe(true);
  for (const field of ["target", "platformLimits", "employerHolds"] as const) {
    expect(rebuilt[field]).toStrictEqual(saved[field]);
  }
});

it("keeps unknowns distinct from unused budgets and reports observed closures without inventing a stop", () => {
  const db = t.db();
  const at = now.toISOString();
  const config = { ...raw, sources: [{ id: "wellfound", enabled: true }, { id: "linkedin-easy-apply", enabled: true }] };
  db.prepare(`INSERT INTO apply_attempts(gig_key,platform,status,started_at)
    VALUES ('demo','sample','rate-limited',?)`).run(at);
  recordPlatformLimitObservation({ platform: "sample", kind: "hit", window: "day", noticeText: "Try tomorrow",
    feeder: "agent-record", resetAt: "2026-03-09T12:00:00.000Z" }, { db, now: at });
  for (let i = 0; i < 100; i++) {
    recordHoldEvent({ limitType: "employer-sibling", gigKey: "role" + i, employerKey: "demo" + (i % 10),
      at, reasonCode: "sibling", clock: "utc-day", windowStart: day }, { db });
  }
  const before = performance.now();
  const r = getDailyReport(day, { raw: config, now, db });
  console.info("100 holds fixture ms", performance.now() - before);
  expect(r.employerHolds).toHaveLength(10);
  expect(r.target.stoppedBy).toBeNull();
  expect(r.platformLimits.find(p => p.platform === "sample")).toMatchObject({
    state: "closed", closedUntil: "2026-03-09T12:00:00.000Z", evidence: { kind: "hit" } });
  expect(r.platformLimits.find(p => p.platform === "wellfound")).toMatchObject({
    state: "unknown", used: { known: false, value: null }, left: { known: false, value: null } });
  expect(r.platformLimits.find(p => p.platform === "example")).toMatchObject({
    state: "open", used: { known: true, value: 0 }, budgetFrom: "your setting" });
});
