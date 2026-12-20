// recordApplication keeps late evidence and stores date-only submissions on
// the right local day (#501): a retry fills evidence nobody had and never
// replaces what is known, a date-only value is kept at the start of that day
// in the owner's zone with `day` precision, and the daily cap counts such a
// row on every window its day overlaps. All data here is invented.
import path from "node:path";
import { describe, expect, it } from "vitest";
import { closeDb, getDb } from "../db.js";
import { recordScan, setStatus } from "../gigs.js";
import { countRecentApplications, listApplications, listStageHistory, recordApplication, type ApplicationDetails } from "../applications.js";
import { useTempDb } from "./apply-store-helpers.js";

const temp = useTempDb("precision");
// West of UTC: midnight on 2026-12-10 in Chicago is 06:00Z.
const timeZone = "America/Chicago";

function seed(externalId: string) {
  recordScan([{ sourceId: "exampleboard", isFullScan: false, gigs: [{ sourceId: "exampleboard", externalId, title: "Fractional CTO", company: "Northwind Robotics", url: `https://jobs.example.com/roles/${externalId}` }] }], { db: temp.db() });
  return `exampleboard:${externalId}`;
}

function record(details: Partial<ApplicationDetails> & { gigKey: string }) {
  return recordApplication({ channel: "manual", resumeUsed: null, answersUsed: null, confirmation: null, ...details }, { db: temp.db(), timeZone });
}

describe("regressions", () => {
  it("a later record brings the confirmation and the time a date-only sync did not have", () => {
    const key = seed("p1");
    setStatus(key, "applied", { db: temp.db(), learnedFrom: "tracker", at: "2026-12-12T18:00:00.000Z" });
    record({ gigKey: key, channel: "tracker:exampleboard", submittedAt: "2026-12-10" });

    const later = record({ gigKey: key, channel: "greenhouse", confirmation: "Ref 4471", submittedAt: "2026-12-10T21:15:00.000Z" });
    expect(later).toMatchObject({
      channel: "tracker:exampleboard",
      confirmation: "Ref 4471",
      submittedAt: "2026-12-10T21:15:00.000Z",
      submittedPrecision: "instant",
      dateKnown: true,
    });
    expect(listStageHistory({ gigKey: key }, { db: temp.db() })[0]).toMatchObject({ toStage: "applied", at: "2026-12-10T21:15:00.000Z" });
  });

  it("a record with no time after the gig was marked applied keeps the date unknown", () => {
    const key = seed("p2");
    setStatus(key, "applied", { db: temp.db(), at: "2026-12-12T18:00:00.000Z" });
    const recorded = record({ gigKey: key, channel: "email", confirmation: "Thanks for applying" });
    expect(recorded).toMatchObject({ submittedAt: "2026-12-12T18:00:00.000Z", dateKnown: false, confirmation: "Thanks for applying" });
  });

  it("a date-only submission lands on its own local day", () => {
    const key = seed("p3");
    const recorded = record({ gigKey: key, submittedAt: "2026-12-10" });
    expect(recorded).toMatchObject({ submittedAt: "2026-12-10T06:00:00.000Z", submittedPrecision: "day", dateKnown: true });
    expect(listStageHistory({ gigKey: key }, { db: temp.db() })[0]).toMatchObject({ at: "2026-12-10T06:00:00.000Z" });
  });
});

describe("a retry", () => {
  it("fills empty confirmation, resume, answers and cover letter", () => {
    const key = seed("f1");
    record({ gigKey: key, submittedAt: "2026-12-10T15:00:00.000Z" });
    const filled = record({
      gigKey: key, submittedAt: "2026-12-10T15:00:00.000Z",
      confirmation: "Ref 9", resumeUsed: "resume-a.pdf", answersUsed: { "Notice period?": "Two weeks" }, coverLetterUsed: "letter-a",
    });
    expect(filled).toMatchObject({
      confirmation: "Ref 9", resumeUsed: "resume-a.pdf", answersUsed: { "Notice period?": "Two weeks" }, coverLetterUsed: "letter-a",
    });
  });

  it("never replaces a known value", () => {
    const key = seed("f2");
    record({
      gigKey: key, submittedAt: "2026-12-10T15:00:00.000Z",
      confirmation: "Ref 1", resumeUsed: "resume-a.pdf", answersUsed: {}, coverLetterUsed: false,
    });
    const retried = record({
      gigKey: key, submittedAt: "2026-12-10T16:00:00.000Z",
      confirmation: "Ref 2", resumeUsed: "resume-b.pdf", answersUsed: { "Notice period?": "Now" }, coverLetterUsed: "letter-b",
    });
    expect(retried).toMatchObject({
      confirmation: "Ref 1", resumeUsed: "resume-a.pdf", answersUsed: {}, coverLetterUsed: false,
      submittedAt: "2026-12-10T15:00:00.000Z", submittedPrecision: "instant",
    });
  });
});

describe("submitted_precision", () => {
  it("an instant on another local day does not move a day-precision row", () => {
    const key = seed("d1");
    record({ gigKey: key, submittedAt: "2026-12-10" });
    // 05:30Z on the 11th is still the 10th in Chicago; 06:30Z is the 11th.
    expect(record({ gigKey: key, submittedAt: "2026-12-11T06:30:00.000Z" })).toMatchObject({ submittedAt: "2026-12-10T06:00:00.000Z", submittedPrecision: "day" });
    expect(record({ gigKey: key, submittedAt: "2026-12-11T05:30:00.000Z" })).toMatchObject({ submittedAt: "2026-12-11T05:30:00.000Z", submittedPrecision: "instant" });
  });

  it("is added to a database from before it, and old rows read as instant", () => {
    const dbFile = (temp.db().prepare("PRAGMA database_list").get() as { file: string }).file;
    const dbPath = path.join(path.dirname(dbFile), "gigs.db");
    const key = seed("m1");
    // Start with a legacy ledger. SQLite in Node 22.12 can fail to parse
    // the commented schema during DROP COLUMN, before migration even runs.
    const db = temp.db();
    db.exec(`
      DROP TABLE applications;
      CREATE TABLE applications (
        gig_key TEXT PRIMARY KEY REFERENCES gigs(key),
        channel TEXT NOT NULL,
        resume_used TEXT,
        answers_used TEXT,
        confirmation TEXT,
        submitted_at TEXT NOT NULL
      ) STRICT;
    `);
    db.prepare("INSERT INTO applications (gig_key, channel, submitted_at) VALUES (?, 'manual', ?)").run(key, "2026-12-10T15:00:00.000Z");
    closeDb();

    const reopened = getDb({ path: dbPath });
    expect(reopened.prepare("SELECT submitted_precision FROM applications WHERE gig_key = ?").get(key)).toMatchObject({ submitted_precision: "instant" });
    expect(listApplications({ db: reopened })[0]).toMatchObject({ gigKey: key, submittedPrecision: "instant" });
  });
});

describe("countRecentApplications", () => {
  it("counts a day-precision row whenever its local day overlaps the window", () => {
    record({ gigKey: seed("c1"), submittedAt: "2026-12-10" });
    const count = (now: string) => countRecentApplications(now, { db: temp.db(), timeZone });
    // The 10th in Chicago runs 2026-12-10T06:00Z to 2026-12-11T06:00Z.
    expect(count("2026-12-10T06:00:00.000Z")).toBe(1);
    expect(count("2026-12-12T05:59:00.000Z")).toBe(1);
    expect(count("2026-12-12T06:00:00.000Z")).toBe(0);
    expect(count("2026-12-10T05:59:00.000Z")).toBe(0);
  });

  it("still counts an instant only inside the trailing 24 hours", () => {
    record({ gigKey: seed("c2"), submittedAt: "2026-12-10T15:00:00.000Z" });
    const count = (now: string) => countRecentApplications(now, { db: temp.db(), timeZone });
    expect(count("2026-12-11T14:59:00.000Z")).toBe(1);
    expect(count("2026-12-11T15:00:00.000Z")).toBe(0);
  });
});
