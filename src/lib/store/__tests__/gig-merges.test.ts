import { expect, it } from "vitest";
import { mergeGigs, undoGigMerge } from "../gig-merges.js";
import {
  ensureGig, getDraft, getGig, getPerson, listApplicationLedger, listGigs, listStageHistory,
  recordApplication, recordScan, saveDraft, setApplicationStage, upsertPerson,
} from "../index.js";
import { buildApplicationSnapshot, getApplicationSnapshot } from "../application-snapshot.js";
import { getResumeOverride, setResumeOverride } from "../resume-overrides.js";
import { insertRequest, listRequests } from "../two-today.js";
import { at, useTempDb } from "./apply-store-helpers.js";

const temp = useTempDb("gig-merges");

function seed(sourceId: string, externalId: string, url: string) {
  return ensureGig({ sourceId, externalId, url, title: "Platform Engineer", company: "Northwind Robotics" }, { db: temp.db() }).key;
}

function apply(gigKey: string) {
  recordApplication({ gigKey, channel: "manual", resumeUsed: "invented-resume", answersUsed: null, confirmation: null, submittedAt: at(5) }, { db: temp.db() });
}

it("links both board-ID and applied company/title duplicates during ingest", () => {
  const db = temp.db();
  const key = seed("digest", "alpha", "https://www.linkedin.com/jobs/view/platform-engineer-12345/");
  const viaBoard = { sourceId: "linkedin", externalId: "12345", title: "Different board title", url: "https://www.linkedin.com/jobs/view/12345/?trk=fiction" };
  const batch = [{ sourceId: "linkedin", gigs: [viaBoard] }];
  expect(recordScan(batch, { db }).upserted).toEqual([{ key, inserted: false }]);
  apply(key);

  const mirror = { sourceId: "mirror", externalId: "other", title: "Platform Engineer (Remote)", company: "NORTHWIND Robotics Inc.", url: "https://jobs.example.test/one" };
  expect(ensureGig(mirror, { db })).toEqual({ key, inserted: false });
  expect(ensureGig(mirror, { db })).toEqual({ key, inserted: false });
  const distinct = { ...viaBoard, externalId: "6789", title: "Platform Engineer", company: "Northwind Robotics", url: "https://www.linkedin.com/jobs/view/6789/" };
  expect(ensureGig(distinct, { db }).inserted).toBe(true);
  expect(listGigs({}, { db })).toHaveLength(2);
});

it("moves application history, draft and person links, then restores them on undo", () => {
  const db = temp.db();
  const keep = seed("board", "first", "https://jobs.example.test/one");
  const duplicate = seed("mirror", "second", "https://mirror.example.test/two");
  apply(duplicate);
  setApplicationStage(duplicate, "interview", { source: "manual", at: at(8) }, { db });
  saveDraft(duplicate, { coverText: "A fictional application", answers: {} }, { db });
  const person = upsertPerson({ name: "Ada Example", applications: [{ gigKey: duplicate, relation: "recruiter" }] }, { db });

  const merge = mergeGigs(keep, duplicate, { db });
  expect(mergeGigs(keep, duplicate, { db })).toEqual(merge);
  expect(listGigs({}, { db })).toMatchObject([{ key: keep, status: "interview" }]);
  expect(listApplicationLedger({ db })).toMatchObject([{ gigKey: keep, stage: "interview", resumeUsed: "invented-resume" }]);
  expect(listStageHistory({ gigKey: keep }, { db })).toHaveLength(2);
  expect(getDraft(keep, { db })?.content.coverText).toBe("A fictional application");
  expect(getPerson(person.id, { db })?.applications).toEqual([{ gigKey: keep, relation: "recruiter" }]);
  expect(seed("mirror", "second", "https://mirror.example.test/two")).toBe(keep);
  expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);

  undoGigMerge(merge.id, { db });
  expect(listGigs({}, { db }).map((gig) => gig.key).sort()).toEqual([keep, duplicate].sort());
  expect(listApplicationLedger({ db })).toMatchObject([{ gigKey: duplicate, stage: "interview" }]);
  expect(listStageHistory({ gigKey: duplicate }, { db })).toHaveLength(2);
  expect(getDraft(duplicate, { db })?.content.coverText).toBe("A fictional application");
  expect(getPerson(person.id, { db })?.applications).toEqual([{ gigKey: duplicate, relation: "recruiter" }]);
  expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
});

it("keeps both applications' history and restores an overlapping draft from the snapshot", () => {
  const db = temp.db();
  const keep = seed("board", "first", "https://jobs.example.test/one");
  const duplicate = seed("mirror", "second", "https://mirror.example.test/two");
  apply(keep);
  apply(duplicate);
  setApplicationStage(duplicate, "screen", { source: "manual", at: at(8) }, { db });
  saveDraft(keep, { coverText: "First draft", answers: {} }, { db });
  saveDraft(duplicate, { coverText: "Second draft", answers: {} }, { db });
  const { id } = mergeGigs(keep, duplicate, { db });
  expect(listApplicationLedger({ db })).toMatchObject([{ gigKey: keep, stage: "screen" }]);
  expect(listStageHistory({ gigKey: keep }, { db })).toHaveLength(3);
  expect(getDraft(keep, { db })?.content.coverText).toBe("First draft");
  undoGigMerge(id, { db });
  expect(getDraft(duplicate, { db })?.content.coverText).toBe("Second draft");
  expect(listApplicationLedger({ db })).toHaveLength(2);
});

it.each([
  ["only the duplicate's", false, "duplicate"],
  ["its own when both have one", true, "keep"],
])("keeps a send's snapshot on the active application (#689): %s", (_, keepHasOne, expected) => {
  const db = temp.db();
  const keep = seed("board", "first", "https://jobs.example.test/one");
  const duplicate = seed("mirror", "second", "https://mirror.example.test/two");
  const send = (gigKey: string, postingText: string) => recordApplication(
    { gigKey, channel: "manual", resumeUsed: null, answersUsed: null, confirmation: null, submittedAt: at(5) },
    { db, snapshot: buildApplicationSnapshot(getGig(gigKey, { db })!, { resume: null, postingText, now: at(5) }) },
  );
  if (keepHasOne) send(keep, "keep");
  else apply(keep);
  send(duplicate, "duplicate");
  const before = [keep, duplicate].map((key) => getApplicationSnapshot(key, { db }));

  const { id } = mergeGigs(keep, duplicate, { db });
  expect(getApplicationSnapshot(keep, { db })?.posting?.text).toBe(expected);
  undoGigMerge(id, { db });
  expect([keep, duplicate].map((key) => getApplicationSnapshot(key, { db }))).toEqual(before);
});

it.each([
  ["the duplicate's, with its snapshot", false, "resume-second", "resume-second"],
  ["its own when it has a snapshot", true, "resume-second", "resume-first"],
  ["its own when the duplicate's send named none", false, null, "resume-first"],
])("names one resume in the active application and its snapshot (#689): %s", (_, keepHasSnapshot, duplicateResume, expected) => {
  const db = temp.db();
  const keep = seed("board", "first", "https://jobs.example.test/one");
  const duplicate = seed("mirror", "second", "https://mirror.example.test/two");
  const send = (gigKey: string, id: string | null, withSnapshot: boolean) => recordApplication(
    { gigKey, channel: "manual", resumeUsed: id, answersUsed: null, confirmation: null, submittedAt: at(5) },
    { db, ...(withSnapshot && { snapshot: buildApplicationSnapshot(getGig(gigKey, { db })!, { resume: id ? { id, sha256: null } : null, now: at(5) }) }) },
  );
  send(keep, "resume-first", keepHasSnapshot);
  send(duplicate, duplicateResume, true);
  db.prepare("UPDATE applications SET tailored_resume_id = CASE gig_key WHEN ? THEN 1 ELSE 2 END WHERE resume_used IS NOT NULL").run(keep);
  const rows = () => db.prepare("SELECT gig_key, resume_used, tailored_resume_id, snapshot_json FROM applications ORDER BY gig_key").all();
  const before = rows();

  const { id } = mergeGigs(keep, duplicate, { db });
  expect(db.prepare("SELECT resume_used, tailored_resume_id FROM applications").all())
    .toEqual([{ resume_used: expected, tailored_resume_id: expected === "resume-first" ? 1 : 2 }]);
  expect(getApplicationSnapshot(keep, { db })?.resume?.id ?? expected).toBe(expected);
  undoGigMerge(id, { db });
  expect(rows()).toEqual(before);
});

it.each([false, true])("moves and restores a resume override (kept gig has override: %s)", (hasKeptOverride) => {
  const db = temp.db();
  const keep = seed("board", "first", "https://jobs.example.test/one");
  const duplicate = seed("mirror", "second", "https://mirror.example.test/two");
  if (hasKeptOverride) setResumeOverride(keep, "fictional-kept-resume", { db });
  setResumeOverride(duplicate, "fictional-duplicate-resume", { db });

  const { id } = mergeGigs(keep, duplicate, { db });
  expect(getResumeOverride(keep, { db })).toEqual({
    resumeId: hasKeptOverride ? "fictional-kept-resume" : "fictional-duplicate-resume",
  });
  expect(getResumeOverride(duplicate, { db })).toBeUndefined();

  undoGigMerge(id, { db });
  expect(getResumeOverride(keep, { db })).toEqual(
    hasKeptOverride ? { resumeId: "fictional-kept-resume" } : undefined,
  );
  expect(getResumeOverride(duplicate, { db })).toEqual({ resumeId: "fictional-duplicate-resume" });
  expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
});

it("folds overlapping queue items and moves mail records, then restores their links on undo", () => {
  const db = temp.db();
  const keep = seed("board", "first", "https://jobs.example.test/one");
  const duplicate = seed("mirror", "second", "https://mirror.example.test/two");
  const other = seed("other", "third", "https://other.example.test/three");
  const addQueue = db.prepare(`INSERT INTO apply_queue
    (gig_key, platform, url, role, created_at, updated_at, duplicate_of)
    VALUES (?, 'greenhouse', 'https://jobs.example.test/one', 'Engineer', ?, ?, ?)`);
  const keptId = Number(addQueue.run(keep, at(5), at(5), null).lastInsertRowid);
  const discardedId = Number(addQueue.run(duplicate, at(5), at(5), null).lastInsertRowid);
  const otherId = Number(addQueue.run(other, at(5), at(5), discardedId).lastInsertRowid);
  db.prepare("INSERT INTO apply_cover_letter_settings VALUES (?, ?)").run(discardedId, '{"enabled":true}');
  db.prepare(`INSERT INTO apply_attempts (queue_id, gig_key, platform, status, started_at)
    VALUES (?, ?, 'greenhouse', 'skipped', ?)`).run(discardedId, duplicate, at(5));
  db.prepare(`INSERT INTO apply_browser_reports (report_id, platform, observed_at, queue_id)
    VALUES ('invented-report', 'greenhouse', ?, ?)`).run(at(5), discardedId);
  db.prepare(`INSERT INTO mail_moves (source_id, mailbox, message_id, thread_id, gig_key, label, state, recorded_at)
    VALUES ('gmail', 'ada@example.test', 'invented-message', 'invented-thread', ?, 'Gigradar', 'moved', ?)`).run(duplicate, at(5));

  const { id } = mergeGigs(keep, duplicate, { db });
  expect(db.prepare("SELECT id FROM apply_queue WHERE gig_key = ?").all(keep)).toEqual([{ id: keptId }]);
  expect(db.prepare("SELECT gig_key, queue_id FROM apply_attempts").get()).toEqual({ gig_key: keep, queue_id: keptId });
  expect(db.prepare("SELECT queue_id FROM apply_browser_reports").get()).toEqual({ queue_id: keptId });
  expect(db.prepare("SELECT duplicate_of FROM apply_queue WHERE id = ?").get(otherId)).toEqual({ duplicate_of: keptId });
  expect(db.prepare("SELECT gig_key FROM mail_moves").get()).toEqual({ gig_key: keep });

  undoGigMerge(id, { db });
  expect(db.prepare("SELECT id FROM apply_queue WHERE gig_key = ?").all(duplicate)).toEqual([{ id: discardedId }]);
  expect(db.prepare("SELECT gig_key, queue_id FROM apply_attempts").get()).toEqual({ gig_key: duplicate, queue_id: discardedId });
  expect(db.prepare("SELECT queue_id FROM apply_browser_reports").get()).toEqual({ queue_id: discardedId });
  expect(db.prepare("SELECT duplicate_of FROM apply_queue WHERE id = ?").get(otherId)).toEqual({ duplicate_of: discardedId });
  expect(db.prepare("SELECT gig_key FROM mail_moves").get()).toEqual({ gig_key: duplicate });
  expect(db.prepare("SELECT queue_id, settings_json FROM apply_cover_letter_settings").get()).toEqual({
    queue_id: discardedId, settings_json: '{"enabled":true}',
  });
  expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
});

it("refuses to undo over a later edit and rolls back attempted reversal", () => {
  const db = temp.db();
  const keep = seed("board", "first", "https://jobs.example.test/one");
  const duplicate = seed("mirror", "second", "https://mirror.example.test/two");
  saveDraft(duplicate, { coverText: "Before", answers: {} }, { db });
  const { id } = mergeGigs(keep, duplicate, { db });
  saveDraft(keep, { coverText: "Later edit", answers: {} }, { db });
  expect(() => undoGigMerge(id, { db })).toThrow(/changed since/);
  expect(getDraft(keep, { db })?.content.coverText).toBe("Later edit");
  expect(listGigs({}, { db })).toHaveLength(1);
  expect(seed("mirror", "second", "https://mirror.example.test/two")).toBe(keep);
});

it("keeps existing tracker history when upgrading to partial outcomes", async () => {
  const { closeDb, getDb } = await import("../db.js");
  const { latestTrackerRuns, recordTrackerRun } = await import("../tracker-runs.js");
  const old = temp.db();
  const path = old.prepare("PRAGMA database_list").all().find((row) => row.name === "main")!.file as string;
  old.exec(`
    DROP TABLE tracker_runs;
    CREATE TABLE tracker_runs (
      id INTEGER PRIMARY KEY AUTOINCREMENT, tracker_id TEXT NOT NULL, ran_at TEXT NOT NULL,
      outcome TEXT NOT NULL CHECK (outcome IN ('ok', 'needs-sign-in', 'needs-human', 'failed')),
      summary TEXT, error TEXT
    ) STRICT;
    INSERT INTO tracker_runs (id, tracker_id, ran_at, outcome) VALUES (5, 'fiction', '2026-03-01T00:00:00Z', 'ok');
  `);
  closeDb();
  const db = getDb({ path });
  recordTrackerRun({ trackerId: "fiction", outcome: "partial", ranAt: at(5) }, { db });
  expect(latestTrackerRuns({ db })).toMatchObject([{
    lastOk: { id: 5, outcome: "ok" },
    last: { id: 6, outcome: "partial" },
  }]);
});

it("keeps existing tracker history when upgrading a database with partial runs to parse-failed outcomes (PANT-1939)", async () => {
  const { closeDb, getDb } = await import("../db.js");
  const { latestTrackerRuns, recordTrackerRun } = await import("../tracker-runs.js");
  const old = temp.db();
  const path = old.prepare("PRAGMA database_list").all().find((row) => row.name === "main")!.file as string;
  old.exec(`
    DROP TABLE tracker_runs;
    CREATE TABLE tracker_runs (
      id INTEGER PRIMARY KEY AUTOINCREMENT, tracker_id TEXT NOT NULL, ran_at TEXT NOT NULL,
      outcome TEXT NOT NULL CHECK (outcome IN ('ok', 'partial', 'needs-sign-in', 'needs-human', 'failed')),
      summary TEXT, error TEXT
    ) STRICT;
    INSERT INTO tracker_runs (id, tracker_id, ran_at, outcome) VALUES (5, 'fiction', '2026-03-01T00:00:00Z', 'ok');
    INSERT INTO tracker_runs (id, tracker_id, ran_at, outcome) VALUES (6, 'fiction', '2026-03-02T00:00:00Z', 'partial');
  `);
  closeDb();
  const db = getDb({ path });
  recordTrackerRun({ trackerId: "fiction", outcome: "parse-failed", error: "https://board.example.test/work shows 3 job rows and none could be read.", ranAt: at(7) }, { db });
  expect(latestTrackerRuns({ db })).toMatchObject([{
    lastOk: { id: 5, outcome: "ok" },
    last: { id: 7, outcome: "parse-failed" },
  }]);
});

it("a Two for today request follows its application to the kept gig, and back on undo", () => {
  const db = temp.db();
  const keep = seed("board", "first", "https://jobs.example.test/one");
  const duplicate = seed("mirror", "second", "https://mirror.example.test/two");
  // The tables of Two for today exist from its first use only; a merge works before that too.
  const early = mergeGigs(keep, duplicate, { db });
  undoGigMerge(early.id, { db });
  const personId = upsertPerson({ name: "Ada Example" }, { db }).id;
  insertRequest({ day: "2026-01-08", purpose: "application", gigKey: duplicate, personId, personWhy: "Recruiter", variant: "own words", note: "Hi" }, { db });
  const { id } = mergeGigs(keep, duplicate, { db });
  expect(listRequests({}, { db })[0]!.gigKey).toBe(keep);
  undoGigMerge(id, { db });
  expect(listRequests({}, { db })[0]!.gigKey).toBe(duplicate);
});
