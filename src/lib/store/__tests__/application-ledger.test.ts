// The applications ledger (#288): one stage per application, a history row
// per change, an import path that needs no scan, and the backfill for
// databases from before the ledger. All data here is invented.
import path from "node:path";
import { describe, expect, it } from "vitest";
import { closeDb, getDb } from "../db.js";
import { getGig, listGigs, recordScan, setOutcome, setStatus } from "../gigs.js";
import {
  importApplications,
  listApplicationLedger,
  listApplications,
  listStageHistory,
  parseAnswersUsed,
  reconcileApplicationLedger,
  recordApplication,
  recordApplicationEvent,
  setApplicationStage,
} from "../applications.js";
import { getLastScanCycle } from "../scan-cycles.js";
import { useTempDb } from "./apply-store-helpers.js";

const temp = useTempDb("ledger");

function seed(externalId: string, title = "Fractional CTO") {
  recordScan([{ sourceId: "exampleboard", isFullScan: false, gigs: [{ sourceId: "exampleboard", externalId, title, company: "Northwind Robotics", url: `https://jobs.example.com/roles/${externalId}` }] }], { db: temp.db() });
  return `exampleboard:${externalId}`;
}

function record(key: string, channel = "manual", submittedAt = "2026-03-02T09:00:00.000Z", learnedFrom?: "apply-engine" | "manual") {
  return recordApplication({ gigKey: key, channel, resumeUsed: null, answersUsed: null, confirmation: null, submittedAt }, { db: temp.db(), learnedFrom });
}

describe("stage history", () => {
  it("writes nothing -> applied when an application is recorded, with where it was learned", () => {
    const key = seed("a1");
    const application = record(key, "greenhouse", "2026-03-02T09:00:00.000Z", "apply-engine");
    expect(application.stage).toBe("applied");
    expect(listStageHistory({ gigKey: key }, { db: temp.db() })).toMatchObject([
      { kind: "stage", fromStage: null, toStage: "applied", at: "2026-03-02T09:00:00.000Z", learnedFrom: "apply-engine" },
    ]);
    // Recording it again adds no second row.
    record(key, "greenhouse");
    expect(listStageHistory({ gigKey: key }, { db: temp.db() })).toHaveLength(1);
  });

  it("writes one row per stage change and keeps the gig's status and outcome in step", () => {
    const key = seed("a2");
    record(key);
    const change = setApplicationStage(key, "screen", { source: "tracker", evidence: "https://board.example.com/applications/77", at: "2026-03-05T10:00:00.000Z" }, { db: temp.db() });
    expect(change).toEqual({ gigKey: key, from: "applied", to: "screen", changed: true });
    expect(getGig(key, { db: temp.db() })?.status).toBe("interview");

    expect(setApplicationStage(key, "screen", { source: "tracker" }, { db: temp.db() }).changed).toBe(false);
    setApplicationStage(key, "rejected", { source: "mail", evidence: "mail:msg-1" }, { db: temp.db() });

    const gig = getGig(key, { db: temp.db() });
    expect(gig).toMatchObject({ status: "archived", outcomeReason: "rejected" });
    expect(listStageHistory({ gigKey: key }, { db: temp.db() }).map((h) => [h.fromStage, h.toStage, h.learnedFrom, h.evidence])).toEqual([
      [null, "applied", "manual", null],
      ["applied", "screen", "tracker", "https://board.example.com/applications/77"],
      ["screen", "rejected", "mail", "mail:msg-1"],
    ]);
    expect(listApplicationLedger({ db: temp.db() })[0]).toMatchObject({ gigKey: key, stage: "rejected", sourceId: "exampleboard" });
  });

  it("refuses a stage for a gig with no application", () => {
    const key = seed("a3");
    expect(() => setApplicationStage(key, "interview", { source: "manual" }, { db: temp.db() })).toThrow(/No application recorded/);
  });

  it("follows a status or outcome set directly on the gig", () => {
    const key = seed("a4");
    record(key);
    setStatus(key, "interview", { db: temp.db() });
    setStatus(key, "archived", { db: temp.db() });
    setOutcome(key, "rejected", "Not selected", { db: temp.db(), learnedFrom: "tracker" });
    expect(listStageHistory({ gigKey: key }, { db: temp.db() }).map((h) => [h.toStage, h.learnedFrom, h.evidence])).toEqual([
      ["applied", "manual", null],
      ["interview", "manual", null],
      ["rejected", "tracker", "Not selected"],
    ]);
    // A gig with no application has no stage to move.
    const bare = seed("a5");
    setOutcome(bare, "rejected", null, { db: temp.db() });
    expect(listStageHistory({ gigKey: bare }, { db: temp.db() })).toEqual([]);
  });

  it("marks an application expired when a scan no longer finds its listing", () => {
    const key = seed("a6");
    record(key);
    recordScan([{ sourceId: "exampleboard", gigs: [{ sourceId: "exampleboard", externalId: "other", title: "Staff Engineer", url: "https://jobs.example.com/roles/other" }] }], { db: temp.db() });
    expect(getGig(key, { db: temp.db() })).toMatchObject({ status: "archived", outcomeReason: "withdrawn" });
    expect(listStageHistory({ gigKey: key }, { db: temp.db() }).at(-1)).toMatchObject({ toStage: "expired", learnedFrom: "scan" });
  });

  it("records an event once without moving the stage", () => {
    const key = seed("a7");
    record(key);
    expect(recordApplicationEvent(key, "Resume downloaded", { source: "tracker" }, { db: temp.db() })).toBe(true);
    expect(recordApplicationEvent(key, "resume downloaded", { source: "tracker" }, { db: temp.db() })).toBe(false);
    expect(listApplicationLedger({ db: temp.db() })[0]?.stage).toBe("applied");
    expect(listStageHistory({ gigKey: key }, { db: temp.db() }).at(-1)).toMatchObject({ kind: "event", event: "resume downloaded", toStage: "applied" });
  });
});

describe("importApplications", () => {
  const rows = [
    { url: "https://jobs.example.com/roles/b1?utm_source=mail", title: "Fractional CTO", company: "Northwind Robotics", channel: "manual", submittedAt: "2026-02-01T12:00:00.000Z" },
    { url: "https://careers.example.org/openings/4411", title: "VP Engineering", company: "Lakeshore Analytics", channel: "linkedin-easy-apply", submittedAt: "2026-02-03T12:00:00.000Z", resumeUsed: "leadership.pdf", stage: "interview" as const, stageAt: "2026-02-10T12:00:00.000Z" },
  ];

  it("matches a stored gig by URL, creates one otherwise, and records no scan", () => {
    const known = seed("b1");
    const result = importApplications(rows, { db: temp.db() });
    expect(result[0]).toEqual({ gigKey: known, gigCreated: false, recorded: true, stage: "applied" });
    expect(result[1]).toMatchObject({ gigCreated: true, recorded: true, stage: "interview" });
    expect(result[1]!.gigKey.startsWith("import:")).toBe(true);
    expect(getGig(result[1]!.gigKey, { db: temp.db() })).toMatchObject({ title: "VP Engineering", status: "interview", url: rows[1]!.url });
    expect(getLastScanCycle({ db: temp.db() })).toBeUndefined();
    expect(listStageHistory({ gigKey: result[1]!.gigKey }, { db: temp.db() }).map((h) => [h.toStage, h.learnedFrom, h.at])).toEqual([
      ["applied", "import", "2026-02-03T12:00:00.000Z"],
      ["interview", "import", "2026-02-10T12:00:00.000Z"],
    ]);
  });

  it("changes nothing when the same rows are imported again", () => {
    importApplications(rows, { db: temp.db() });
    const again = importApplications(rows, { db: temp.db() });
    expect(again.map((r) => [r.gigCreated, r.recorded])).toEqual([[false, false], [false, false]]);
    expect(listApplicationLedger({ db: temp.db() })).toHaveLength(2);
    expect(listGigs({}, { db: temp.db() })).toHaveLength(2);
    expect(listStageHistory({}, { db: temp.db() })).toHaveLength(3);
  });

  it("rejects the whole batch on one bad row", () => {
    expect(() => importApplications([rows[0]!, { ...rows[1]!, url: "not a url" }], { db: temp.db() })).toThrow(/import row 2: "url"/);
    expect(listApplicationLedger({ db: temp.db() })).toEqual([]);
    expect(listGigs({}, { db: temp.db() })).toEqual([]);
  });
});

describe("backfill for a database from before the ledger", () => {
  it("adds the columns and gives every existing application its history", () => {
    // The open database's own file, asked of SQLite: DatabaseSync.location()
    // is not in the Node version CI runs (22.12).
    const dbFile = (temp.db().prepare("PRAGMA database_list").get() as { file: string }).file;
    const dbPath = path.join(path.dirname(dbFile), "gigs.db");
    const keys = ["c1", "c2", "c3", "c4"].map((id) => seed(id));
    for (const key of keys) record(key, "unknown", "2026-01-10T08:00:00.000Z");
    const db = temp.db();
    // Put the store back the way it was before the ledger: no history, no
    // stage columns, stage only readable from the gig's status and outcome.
    db.prepare("DELETE FROM application_stage_history").run();
    db.prepare("ALTER TABLE applications DROP COLUMN stage").run();
    db.prepare("ALTER TABLE applications DROP COLUMN stage_updated_at").run();
    db.prepare("UPDATE gigs SET status = 'interview' WHERE key = ?").run(keys[1]!);
    db.prepare("UPDATE gigs SET status = 'archived', outcome_reason = 'rejected', outcome_note = 'Not selected' WHERE key = ?").run(keys[2]!);
    db.prepare("UPDATE gigs SET status = 'archived', outcome_reason = 'withdrawn', outcome_note = 'Expired' WHERE key = ?").run(keys[3]!);
    db.prepare(`INSERT INTO inbox_followups (mailbox, message_id, thread_id, received_at, kind, mail_outcome, gig_key)
      VALUES ('inbox', 'msg-9', 'thread-9', ?, 'other', 'rejection', ?)`).run(Date.parse("2026-01-20T08:00:00.000Z"), keys[2]!);
    closeDb();

    const reopened = getDb({ path: dbPath });
    expect(listApplicationLedger({ db: reopened }).map((a) => [a.gigKey, a.stage]).sort()).toEqual([
      [keys[0], "applied"],
      [keys[1], "interview"],
      [keys[2], "rejected"],
      [keys[3], "expired"],
    ]);
    expect(listStageHistory({ gigKey: keys[0]! }, { db: reopened })).toMatchObject([
      { fromStage: null, toStage: "applied", at: "2026-01-10T08:00:00.000Z", learnedFrom: "migration" },
    ]);
    // A mail decision on file dates the change and is its evidence.
    expect(listStageHistory({ gigKey: keys[2]! }, { db: reopened }).at(-1)).toMatchObject({
      fromStage: "applied", toStage: "rejected", at: "2026-01-20T08:00:00.000Z", learnedFrom: "mail", evidence: "mail:msg-9",
    });
    expect(listStageHistory({ gigKey: keys[1]! }, { db: reopened }).at(-1)).toMatchObject({ toStage: "interview", learnedFrom: "migration" });

    // Opening again backfills nothing more.
    closeDb();
    expect(listStageHistory({}, { db: getDb({ path: dbPath }) })).toHaveLength(7);
  });
});

describe("legacy answers_used rows (PANT-2178)", () => {
  it("parses JSON objects, pair lists and key=value lines, and keeps anything else verbatim", () => {
    expect(parseAnswersUsed(null)).toBeNull();
    expect(parseAnswersUsed("")).toEqual({});
    expect(parseAnswersUsed('{"Work authorization":"Yes","Years":5}')).toEqual({ "Work authorization": "Yes", Years: "5" });
    expect(parseAnswersUsed('[{"label":"Phone","source":"memory:phone"}]')).toEqual({ Phone: "memory:phone" });
    expect(parseAnswersUsed('[{"question":"Notice","answer":"2 weeks"}]')).toEqual({ Notice: "2 weeks" });
    expect(parseAnswersUsed("phone=903-555-0100")).toEqual({ phone: "903-555-0100" });
    expect(parseAnswersUsed("phone=903-555-0100\nemail: owner@mailbox.example; start=asap")).toEqual({ phone: "903-555-0100", email: "owner@mailbox.example", start: "asap" });
    expect(parseAnswersUsed("sent the usual answers")).toEqual({ "(unparsed)": "sent the usual answers" });
    expect(parseAnswersUsed("{not json")).toEqual({ "(unparsed)": "{not json" });
    expect(parseAnswersUsed('"just a string"')).toEqual({ "(unparsed)": '"just a string"' });
    expect(parseAnswersUsed("[1,2]")).toEqual({ "(unparsed)": "[1,2]" });
  });

  it("listApplications and the ledger never throw on a malformed row", () => {
    const good = seed("401");
    const legacy = seed("402");
    const garbage = seed("403");
    record(good);
    record(legacy);
    record(garbage);
    temp.db().prepare("UPDATE applications SET answers_used = ? WHERE gig_key = ?").run("phone=903-555-0100", legacy);
    temp.db().prepare("UPDATE applications SET answers_used = ? WHERE gig_key = ?").run("{broken", garbage);
    const byKey = new Map(listApplications({ db: temp.db() }).map((a) => [a.gigKey, a.answersUsed]));
    expect(byKey.get(good)).toBeNull();
    expect(byKey.get(legacy)).toEqual({ phone: "903-555-0100" });
    expect(byKey.get(garbage)).toEqual({ "(unparsed)": "{broken" });
    expect(() => listApplicationLedger({ db: temp.db() })).not.toThrow();
  });
});

describe("reconcileApplicationLedger", () => {
  // A bulk run's ledger: one row already on record by URL, one near-duplicate
  // of it (another board's URL, same employer and role, a day later) and one
  // the store never heard of.
  const ledger = [
    { url: "https://jobs.example.com/roles/c1?utm_source=bulk", title: "Fractional CTO", company: "Northwind Robotics", channel: "bulk-run", submittedAt: "2026-03-02T09:00:00.000Z" },
    { url: "https://boards.example.net/listings/northwind-fractional-cto-881", title: "Fractional CTO", company: "Northwind Robotics", channel: "bulk-run", submittedAt: "2026-03-03T14:00:00.000Z" },
    { url: "https://careers.example.org/openings/5120", title: "Head of Platform", company: "Lakeshore Analytics", channel: "bulk-run", submittedAt: "2026-03-04T08:30:00.000Z" },
  ];

  function seedRecorded() {
    const key = seed("c1");
    record(key);
    return key;
  }

  it("dry run lists the rows with no matching application, by URL then company and role, and keeps nothing", () => {
    const key = seedRecorded();
    const result = reconcileApplicationLedger(ledger, { db: temp.db(), dryRun: true });
    expect(result).toMatchObject({ dryRun: true, matched: 2, missing: 1, recorded: 0 });
    expect(result.rows.map((r) => [r.row, r.status, r.matchedBy, r.gigKey, r.recorded])).toEqual([
      [1, "matched", "url", key, false],
      [2, "matched", "company-role", key, false],
      [3, "missing", null, null, false],
    ]);
    expect(result.rows[2]).toMatchObject({ url: ledger[2]!.url, title: "Head of Platform", company: "Lakeshore Analytics", submittedAt: "2026-03-04T08:30:00.000Z" });
    expect(listApplicationLedger({ db: temp.db() })).toHaveLength(1);
    expect(listGigs({}, { db: temp.db() })).toHaveLength(1);
  });

  it("records only the missing rows, with their original date, as imported", () => {
    const key = seedRecorded();
    const result = reconcileApplicationLedger(ledger, { db: temp.db() });
    expect(result).toMatchObject({ dryRun: false, matched: 2, missing: 1, recorded: 1 });
    const added = result.rows[2]!;
    expect(added).toMatchObject({ status: "missing", recorded: true });
    expect(added.gigKey).not.toBe(key);

    const applications = listApplicationLedger({ db: temp.db() });
    expect(applications).toHaveLength(2);
    expect(applications.find((a) => a.gigKey === added.gigKey)).toMatchObject({ channel: "bulk-run", submittedAt: "2026-03-04T08:30:00.000Z", dateKnown: true });
    expect(listStageHistory({ gigKey: added.gigKey! }, { db: temp.db() }).map((h) => [h.toStage, h.learnedFrom, h.at])).toEqual([
      ["applied", "import", "2026-03-04T08:30:00.000Z"],
    ]);
    // The near-duplicate was not recorded a second time, and the recorded application is unchanged.
    expect(listStageHistory({ gigKey: key }, { db: temp.db() })).toHaveLength(1);

    const again = reconcileApplicationLedger(ledger, { db: temp.db() });
    expect(again).toMatchObject({ matched: 3, missing: 0, recorded: 0 });
    expect(listApplicationLedger({ db: temp.db() })).toHaveLength(2);
  });

  it("matches a later row to an earlier missing one in the same ledger", () => {
    const repeat = { ...ledger[2]!, url: "https://boards.example.net/listings/lakeshore-head-of-platform-12", submittedAt: "2026-03-05T08:30:00.000Z" };
    const dry = reconcileApplicationLedger([ledger[2]!, repeat], { db: temp.db(), dryRun: true });
    expect(dry.rows.map((r) => [r.status, r.matchedBy])).toEqual([["missing", null], ["matched", "company-role"]]);
    expect(listApplicationLedger({ db: temp.db() })).toEqual([]);

    const result = reconcileApplicationLedger([ledger[2]!, repeat], { db: temp.db() });
    expect(result).toMatchObject({ missing: 1, matched: 1, recorded: 1 });
    expect(result.rows[1]!.gigKey).toBe(result.rows[0]!.gigKey);
    expect(listApplicationLedger({ db: temp.db() })).toHaveLength(1);
  });

  it("rejects the whole ledger on one bad row, dry run included", () => {
    const bad = [ledger[2]!, { ...ledger[0]!, url: "not a url" }];
    expect(() => reconcileApplicationLedger(bad, { db: temp.db(), dryRun: true })).toThrow(/import row 2: "url"/);
    expect(() => reconcileApplicationLedger(bad, { db: temp.db() })).toThrow(/import row 2: "url"/);
    expect(listApplicationLedger({ db: temp.db() })).toEqual([]);
  });
});
