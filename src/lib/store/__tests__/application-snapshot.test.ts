// What was true when an application was sent (#689): the snapshot a live
// send stores, what never writes one, and what a later call may change.
// Every company, posting, resume and figure is invented.
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../notify/desktop.js", () => ({ sendDesktopNotification: vi.fn(async () => undefined) }));

import { markApplicationSent } from "../../apply/apply-loop.js";
import { saveResume } from "../../documents/resume-store.js";
import { reconcileTrackerRows } from "../../trackers/reconcile.js";
import type { StatusTracker } from "../../trackers/tracker.js";
import type { ApplyProfileConfig, Gig } from "../../types.js";
import {
  buildApplicationSnapshot,
  getApplicationSnapshot,
  missingFromSnapshot,
  payBasis,
  resolveResumeEvidence,
  type PayAsk,
} from "../application-snapshot.js";
import { recordUndatedApplication } from "../application-stages.js";
import { importApplications, listApplications, recordApplication } from "../applications.js";
import { enqueueApplication } from "../apply-queue.js";
import { closeDb, getDb } from "../db.js";
import { markDraftSubmitted, saveDraft } from "../drafts.js";
import { getGig, recordScan, setPriorityLevel } from "../gigs.js";
import { recordInboxMessages } from "../inbox-followups.js";
import { saveTailoredResume } from "../tailored-resumes.js";
import { useTempDb } from "./apply-store-helpers.js";

const temp = useTempDb("snapshot");
const NOW = "2030-01-15T15:04:05.000Z";
const POSTING = "Lead the invented widget platform. The base salary is posted below.";
const sha = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");

let dataDir: string;
beforeEach(() => {
  dataDir = path.join(path.dirname((temp.db().prepare("PRAGMA database_list").get() as { file: string }).file), "data");
  vi.stubEnv("XDG_DATA_HOME", dataDir);
  vi.stubEnv("XDG_CONFIG_HOME", path.join(dataDir, "config"));
});
afterEach(() => vi.unstubAllEnvs());

function scan(externalId: string, extra: Partial<Gig> = {}): string {
  recordScan([{ sourceId: "exampleboard", isFullScan: false, gigs: [{
    sourceId: "exampleboard", externalId, title: "Widget Lead", company: "Northwind Robotics",
    url: `https://jobs.example.com/roles/${externalId}`, description: POSTING, rate: { min: 100, max: 120, unit: "year" }, ...extra,
  }] }], { db: temp.db() });
  return `exampleboard:${externalId}`;
}

const stored = (key: string) =>
  (temp.db().prepare("SELECT snapshot_json AS json FROM applications WHERE gig_key = ?").get(key) as { json: string | null }).json;

const application = (key: string) => listApplications({ db: temp.db() }).find((row) => row.gigKey === key);

function send(key: string, opts: { resumeUsed?: string | null; ask?: PayAsk; postingText?: string; correct?: boolean; profile?: ApplyProfileConfig; channel?: string } = {}) {
  const db = temp.db();
  const resumeUsed = opts.resumeUsed ?? null;
  const evidence = resolveResumeEvidence(resumeUsed, opts.profile, { db });
  const snapshot = buildApplicationSnapshot(getGig(key, { db })!, { resume: evidence.resume, ask: opts.ask, postingText: opts.postingText, now: NOW });
  recordApplication({ gigKey: key, channel: opts.channel ?? "greenhouse", resumeUsed, answersUsed: null, confirmation: null }, {
    db, snapshot, snapshotRetry: { postingText: opts.postingText, correct: opts.correct },
  });
  return evidence;
}

function profileWith(bytes: string, id = "resume-a", label = "Widget resume.pdf"): ApplyProfileConfig {
  const saved = saveResume(Buffer.from(bytes), "application/pdf", id);
  return { resumes: [{ id, label, path: saved.path, uploadedAt: NOW }] } as ApplyProfileConfig;
}

describe("a live send", () => {
  it("keeps the posting, posted range, level and ask, whatever later scans change", () => {
    const key = scan("s1");
    setPriorityLevel(key, { levelId: "level-a", reasons: [], source: "rule" }, { db: temp.db() });
    send(key, { ask: { state: "stated", amount: 115, unit: "year" } });

    const before = stored(key);
    expect(JSON.parse(before!)).toEqual({
      v: 1, capturedAt: NOW, resume: null,
      posting: { text: POSTING, sha256: sha(POSTING) },
      postedRange: { min: 100, max: 120, unit: "year", basis: "base", state: "posted" },
      level: { id: "level-a", source: "rule" },
      ask: { state: "stated", amount: 115, unit: "year" },
      corrections: [],
    });

    scan("s1", { description: "Rewritten: total compensation only.", rate: { min: 1, max: 2, unit: "hour" } });
    setPriorityLevel(key, { levelId: "level-b", reasons: [], source: "manual" }, { db: temp.db() });
    expect(getGig(key, { db: temp.db() })).toMatchObject({ rate: { max: 2 }, priorityLevel: "level-b" });
    expect(stored(key)).toBe(before);
    // A repeat after the drift still takes nothing from the gig.
    send(key);
    expect(stored(key)).toBe(before);
  });

  it("says what is not posted, needs a check or is unknown", () => {
    const base: Gig = { sourceId: "x", externalId: "1", title: "Widget Lead", url: "https://jobs.example.com/1" };
    const bare = buildApplicationSnapshot(base, { resume: null, now: NOW });
    expect(bare).toMatchObject({ posting: null, postedRange: { state: "not-posted", basis: "unknown" }, level: null, ask: { state: "unknown" } });
    expect(missingFromSnapshot(bare)).toEqual(["resume", "ask", "posting"]);
    expect(buildApplicationSnapshot({ ...base, rate: { max: 9, unit: "year" }, compAnomaly: { status: "flagged-unverified" } as Gig["compAnomaly"] }, { resume: null, now: NOW }).postedRange)
      .toEqual({ max: 9, unit: "year", basis: "unknown", state: "check-pay" });
    const unleveled = { ...base, priorityLevel: null, priorityLevelSource: "rule" as const };
    expect(buildApplicationSnapshot(unleveled, { resume: null, now: NOW }).level).toEqual({ id: null, source: "rule" });
  });

  it("uses the given posting text only when the gig holds none, and reads the basis from it", () => {
    const empty = scan("p1", { description: undefined });
    send(empty, { postingText: "OTE is on the page." });
    expect(getApplicationSnapshot(empty, { db: temp.db() })).toMatchObject({ posting: { text: "OTE is on the page." }, postedRange: { basis: "total" } });
    const full = scan("p2", { title: "Other Lead" });
    send(full, { postingText: "Something else." });
    expect(getApplicationSnapshot(full, { db: temp.db() })?.posting?.text).toBe(POSTING);
  });

  it("cuts a posting that is too long, and marks it", () => {
    const own = scan("x1", { description: "p".repeat(150_000) });
    send(own);
    const given = scan("x2", { title: "Other Lead", description: undefined });
    send(given, { postingText: "q".repeat(150_000) });
    for (const [key, text] of [[own, "p".repeat(100_000)], [given, "q".repeat(100_000)]] as const) {
      expect(getApplicationSnapshot(key, { db: temp.db() })?.posting).toEqual({ text, sha256: sha(text), cut: true });
    }
  });

  it("does not put posting text on the application rows that lists return", () => {
    const key = scan("l1");
    send(key);
    expect(JSON.stringify(listApplications({ db: temp.db() }))).not.toContain(POSTING);
  });
});

describe("payBasis", () => {
  it.each([
    ["The Base Salary is good", "base"],
    ["base pay range", "base"],
    ["Total compensation range", "total"],
    ["Includes OTE", "total"],
    ["Base salary plus bonus, for total compensation as listed", "unknown"],
    ["A remote note about a database salary tool", "unknown"],
    [undefined, "unknown"],
  ])("%s -> %s", (description, basis) => {
    expect(payBasis({ description })).toBe(basis);
  });
});

describe("resume evidence", () => {
  it("hashes the exact stored file, found by id or by its label", () => {
    const profile = profileWith("%PDF invented bytes");
    const key = scan("r1");
    expect(send(key, { resumeUsed: "resume-a", profile }).warning).toBeUndefined();
    expect(getApplicationSnapshot(key, { db: temp.db() })?.resume).toEqual({ id: "resume-a", sha256: sha("%PDF invented bytes") });
    expect(resolveResumeEvidence("Widget resume.pdf", profile, { db: temp.db() }).resume).toEqual({ id: "resume-a", sha256: sha("%PDF invented bytes") });
  });

  it("does not guess between two resumes with the same label", () => {
    const one = profileWith("one", "resume-a", "Same.pdf");
    const two = profileWith("two", "resume-b", "Same.pdf");
    const both = { resumes: [...one.resumes!, ...two.resumes!] } as ApplyProfileConfig;
    expect(resolveResumeEvidence("Same.pdf", both, { db: temp.db() })).toEqual({ resume: { id: "Same.pdf", sha256: null }, warning: expect.any(String) });
  });

  it("uses the stored hash of a tailored resume", () => {
    const key = scan("r2");
    const pdf = Buffer.from("%PDF invented tailored");
    const { id } = saveTailoredResume({ gigKey: key, template: "classic", status: "ready", markdown: "# Invented", pdf, citations: [], grounding: { problems: [], warnings: [] } as never, requirements: {} as never }, { db: temp.db() });
    send(key, { resumeUsed: `tailored:${id}` });
    expect(getApplicationSnapshot(key, { db: temp.db() })?.resume).toEqual({ id: `tailored:${id}`, sha256: sha(pdf) });
    expect(resolveResumeEvidence("tailored:999", undefined, { db: temp.db() })).toEqual({ resume: { id: "tailored:999", sha256: null }, warning: expect.any(String) });
  });

  it.each(["deleted", "damaged"])("records the send with a null hash and a warning when the file is %s", (how) => {
    const profile = profileWith("bytes");
    const file = profile.resumes![0]!.path;
    if (how === "deleted") fs.rmSync(file);
    else fs.writeFileSync(file, "not a resume");
    const key = scan("r3");
    const { warning } = send(key, { resumeUsed: "resume-a", profile });
    expect(warning).toMatch(/resume-a/);
    expect(warning).not.toContain(dataDir);
    expect(getApplicationSnapshot(key, { db: temp.db() })?.resume).toEqual({ id: "resume-a", sha256: null });
  });
});

describe("a repeated live call", () => {
  it("fills only what was missing", () => {
    const key = scan("f1", { description: undefined, rate: undefined });
    send(key);
    // The gig learns its posting and pay later: neither may reach the snapshot.
    scan("f1");
    send(key, { ask: { state: "stated", amount: 115, unit: "year" } });
    const first = getApplicationSnapshot(key, { db: temp.db() })!;
    expect(first).toMatchObject({ resume: null, posting: null, postedRange: { state: "not-posted" }, ask: { state: "stated", amount: 115, unit: "year" }, corrections: [] });

    const profile = profileWith("bytes");
    send(key, { resumeUsed: "resume-a", profile, postingText: "The page I sent it from.", ask: { state: "not-asked" } });
    expect(getApplicationSnapshot(key, { db: temp.db() })).toEqual({
      ...first,
      resume: { id: "resume-a", sha256: sha("bytes") },
      posting: { text: "The page I sent it from.", sha256: sha("The page I sent it from.") },
    });
  });

  it("replaces a wrong resume or ask only when told to correct it, and lists it", () => {
    const wrong = profileWith("wrong", "resume-a", "A.pdf");
    const right = profileWith("right", "resume-b", "B.pdf");
    const profile = { resumes: [...wrong.resumes!, ...right.resumes!] } as ApplyProfileConfig;
    const key = scan("c1");
    send(key, { resumeUsed: "resume-a", profile, ask: { state: "stated", amount: 1, unit: "hour" } });
    const before = stored(key);
    send(key, { resumeUsed: "resume-b", profile, ask: { state: "not-asked" } });
    expect(stored(key)).toBe(before);

    send(key, { resumeUsed: "resume-b", profile, correct: true, postingText: "Never replaces a stored posting." });
    expect(getApplicationSnapshot(key, { db: temp.db() })).toEqual({
      ...JSON.parse(before!), resume: { id: "resume-b", sha256: sha("right") }, corrections: [{ field: "resume", at: NOW }],
    });
    expect(listApplications({ db: temp.db() })[0]?.resumeUsed).toBe("resume-b");

    send(key, { correct: true, ask: { state: "stated", amount: 2, unit: "hour" } });
    send(key, { correct: true, ask: { state: "stated", amount: 2, unit: "hour" } });
    expect(getApplicationSnapshot(key, { db: temp.db() })).toMatchObject({
      resume: { id: "resume-b" }, ask: { amount: 2 }, corrections: [{ field: "resume" }, { field: "ask" }],
    });
  });

  it("keeps the hash of the file that was sent when that resume is replaced later", () => {
    const profile = profileWith("sent");
    const key = scan("c2");
    send(key, { resumeUsed: "resume-a", profile });
    profileWith("replaced since");
    send(key, { resumeUsed: "resume-a", profile, correct: true, ask: { state: "not-asked" } });
    expect(getApplicationSnapshot(key, { db: temp.db() })).toMatchObject({
      resume: { id: "resume-a", sha256: sha("sent") }, ask: { state: "not-asked" }, corrections: [],
    });
  });

  it("keeps a snapshot recorded under an unknown channel when the channel is learned", () => {
    const key = scan("u1");
    send(key, { channel: "unknown" });
    send(key, { ask: { state: "not-asked" } });
    expect(listApplications({ db: temp.db() })[0]?.channel).toBe("greenhouse");
    expect(getApplicationSnapshot(key, { db: temp.db() })).toMatchObject({ posting: { text: POSTING }, ask: { state: "not-asked" } });
  });

  it("keeps the resume on record when another is named without correct, under an unknown channel too", () => {
    const profile = { resumes: [...profileWith("one", "resume-a", "A.pdf").resumes!, ...profileWith("two", "resume-b", "B.pdf").resumes!] } as ApplyProfileConfig;
    for (const channel of ["unknown", "greenhouse"]) {
      const key = scan(`k-${channel}`, { title: `Lead ${channel}` });
      send(key, { resumeUsed: "resume-a", profile, channel });
      const before = stored(key);
      send(key, { resumeUsed: "resume-b", profile });
      expect(stored(key)).toBe(before);
      expect(application(key)).toMatchObject({ channel: "greenhouse", resumeUsed: "resume-a" });
      send(key, { resumeUsed: "resume-b", profile, correct: true });
      expect(application(key)?.resumeUsed).toBe("resume-b");
      expect(getApplicationSnapshot(key, { db: temp.db() })?.resume?.id).toBe("resume-b");
    }
  });

  it("takes a corrected resume off its tailored link when the channel was unknown", () => {
    const key = scan("k-tailored");
    const { id } = saveTailoredResume({ gigKey: key, template: "classic", status: "ready", markdown: "# Invented", pdf: Buffer.from("%PDF t"), citations: [], grounding: { problems: [], warnings: [] } as never, requirements: {} as never }, { db: temp.db() });
    send(key, { resumeUsed: `tailored:${id}`, channel: "unknown" });
    send(key, { resumeUsed: "resume-b", correct: true });
    expect(application(key)).toMatchObject({ resumeUsed: "resume-b", tailoredResumeId: null });
  });

  it("does not link a tailored resume it did not accept", () => {
    const key = scan("k-refused");
    const { id } = saveTailoredResume({ gigKey: key, template: "classic", status: "ready", markdown: "# Invented", pdf: Buffer.from("%PDF t"), citations: [], grounding: { problems: [], warnings: [] } as never, requirements: {} as never }, { db: temp.db() });
    send(key, { resumeUsed: "resume-a" });
    send(key, { resumeUsed: `tailored:${id}` });
    expect(application(key)).toMatchObject({ resumeUsed: "resume-a", tailoredResumeId: null });
  });

  it.each([["just under a day", 23, true], ["just over a day", 25, false]])("captures for a row without a snapshot sent %s ago: %s hours", (_, hours, captured) => {
    const key = scan("o2");
    recordApplication({ gigKey: key, channel: "mail", resumeUsed: null, answersUsed: null, confirmation: null, submittedAt: new Date(Date.parse(NOW) - hours * 3_600_000).toISOString() }, { db: temp.db() });
    send(key, { ask: { state: "not-asked" } });
    if (captured) expect(getApplicationSnapshot(key, { db: temp.db() })).toMatchObject({ posting: { text: POSTING }, ask: { state: "not-asked" }, corrections: [] });
    else expect(stored(key)).toBeNull();
  });

  it("captures for a row a status change made, without a resume the row does not name", () => {
    const status = scan("o3", { title: "One" });
    recordUndatedApplication(temp.db(), status, { source: "manual", at: NOW });
    send(status);
    expect(getApplicationSnapshot(status, { db: temp.db() })?.posting?.text).toBe(POSTING);

    const named = scan("o4", { title: "Two" });
    recordApplication({ gigKey: named, channel: "manual", resumeUsed: "resume-a", answersUsed: null, confirmation: null, submittedAt: NOW }, { db: temp.db() });
    send(named, { resumeUsed: "resume-b" });
    expect(application(named)?.resumeUsed).toBe("resume-a");
    expect(getApplicationSnapshot(named, { db: temp.db() })).toMatchObject({ resume: null, posting: { text: POSTING } });
  });

  it("does not fill an old row that was recorded without a snapshot", () => {
    const key = scan("o1");
    recordApplication({ gigKey: key, channel: "manual", resumeUsed: null, answersUsed: null, confirmation: null, submittedAt: "2030-01-08T12:00:00.000Z" }, { db: temp.db() });
    send(key, { ask: { state: "not-asked" }, correct: true });
    expect(stored(key)).toBeNull();
  });
});

describe("what is not a live send stores no snapshot", () => {
  it("an import", () => {
    const [result] = importApplications([{ url: "https://jobs.example.com/roles/i1", title: "Widget Lead", company: "Northwind Robotics", channel: "manual", description: POSTING }], { db: temp.db() });
    expect(stored(result!.gigKey)).toBeNull();
  });

  it("a tracker row", () => {
    const board: StatusTracker = { id: "exampleboard", label: "Example Board", auth: "browser-session", listUrl: "https://jobs.example.com/applications", labels: { sent: { stage: "applied" } }, jobIdFromUrl: () => undefined, fetchApplications: async () => [] };
    const key = scan("t1");
    reconcileTrackerRows(board, [{ company: "Northwind Robotics", title: "Widget Lead", jobUrl: "https://jobs.example.com/roles/t1", stageLabel: "sent", appliedAt: NOW }], { db: temp.db(), now: NOW });
    expect(stored(key)).toBeNull();
  });

  it("an undated row, an application marked as sent and a draft marked as sent", () => {
    const undated = scan("n1", { title: "One" });
    recordUndatedApplication(temp.db(), undated, { source: "manual", at: NOW });
    const marked = scan("n2", { title: "Two" });
    const { item } = enqueueApplication({ gigKey: marked, platform: "greenhouse", url: "https://jobs.example.com/roles/n2", company: "Northwind Robotics", role: "Two" }, { db: temp.db() });
    markApplicationSent(item.id, { db: temp.db(), now: NOW });
    const draft = scan("n3", { title: "Three" });
    saveDraft(draft, { coverText: "Invented.", answers: {} }, { db: temp.db() });
    markDraftSubmitted(draft, { db: temp.db() });
    expect([undated, marked, draft].map(stored)).toEqual([null, null, null]);
  });

  it("a confirmation found in the inbox", () => {
    const key = scan("m1");
    recordInboxMessages("me@example.test", [{ id: "msg-1", threadId: "t-1", subject: "Your Widget Lead application at Northwind Robotics", sender: "careers@example.com", receivedAt: Date.parse(NOW), body: "We received your application." }], { db: temp.db() });
    expect(listApplications({ db: temp.db() })).toHaveLength(1);
    expect(stored(key)).toBeNull();
  });
});

it("adds the column to a database from before it and leaves old rows null", () => {
  const key = scan("old");
  const db = temp.db();
  const file = (db.prepare("PRAGMA database_list").get() as { file: string }).file;
  db.exec(`
    DROP TABLE applications;
    CREATE TABLE applications (
      gig_key TEXT PRIMARY KEY REFERENCES gigs(key), channel TEXT NOT NULL, resume_used TEXT,
      answers_used TEXT, confirmation TEXT, submitted_at TEXT NOT NULL
    ) STRICT;
  `);
  db.prepare("INSERT INTO applications (gig_key, channel, submitted_at) VALUES (?, 'manual', ?)").run(key, NOW);
  closeDb();
  const reopened = getDb({ path: file });
  expect(reopened.prepare("SELECT snapshot_json FROM applications WHERE gig_key = ?").get(key)).toMatchObject({ snapshot_json: null });
});
