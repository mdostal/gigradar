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
