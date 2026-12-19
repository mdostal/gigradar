import { describe, expect, it } from "vitest";
import { recordApplication } from "../applications.js";
import { recordScan } from "../gigs.js";
import {
  deleteInterviewRound,
  findInterviewRoundByUid,
  getInterviewRound,
  insertInterviewRound,
  listInterviewRounds,
  saveRoundPrep,
  saveRoundQuestion,
  updateInterviewRound,
} from "../interview-rounds.js";
import { at, useTempDb } from "./apply-store-helpers.js";

const temp = useTempDb("interview-rounds");
const KEY = "exampleboard:platform-lead";

function seed(applied = true): void {
  const db = temp.db();
  recordScan([{ sourceId: "exampleboard", isFullScan: false, gigs: [
    { sourceId: "exampleboard", externalId: "platform-lead", title: "Platform Lead", company: "Northwind Robotics", url: "https://northwind.example/jobs/platform-lead" },
  ] }], { db });
  if (applied) {
    recordApplication({ gigKey: KEY, channel: "manual", resumeUsed: null, answersUsed: null, confirmation: null, submittedAt: at(0) }, { db, learnedFrom: "manual" });
  }
}

describe("interview rounds store", () => {
  it("stores a round with its type, time and zone, people, link and outcome", () => {
    seed();
    const db = temp.db();
    const round = insertInterviewRound(KEY, {
      type: "technical", source: "manual", startsAt: "2026-12-10T15:30:00Z", endsAt: "2026-12-10T16:30:00Z", timeZone: "America/Chicago",
      people: [{ name: " Dana Whitfield ", email: "Dana@Northwind.example", title: "Staff Engineer" }, { title: "nobody named" }],
      link: "https://meet.example/abc-defg", outcome: "advanced",
    }, { db, now: at(10) });
    expect(round).toMatchObject({
      gigKey: KEY, type: "technical", startsAt: "2026-12-10T15:30:00.000Z", endsAt: "2026-12-10T16:30:00.000Z", timeZone: "America/Chicago",
      people: [{ name: "Dana Whitfield", email: "dana@northwind.example", title: "Staff Engineer" }],
      link: "https://meet.example/abc-defg", outcome: "advanced", source: "manual", createdAt: at(10), questions: [],
    });
    expect(getInterviewRound(round.id, { db })).toEqual(round);
  });

  it("refuses a time without its zone, on insert and on update", () => {
    seed();
    const db = temp.db();
    expect(() => insertInterviewRound(KEY, { type: "recruiter", source: "manual", startsAt: "2026-12-10T15:30:00Z" }, { db })).toThrow(/needs its time zone/);
    const round = insertInterviewRound(KEY, { type: "recruiter", source: "manual" }, { db });
    expect(round.startsAt).toBeNull();
    expect(() => updateInterviewRound(round.id, { startsAt: "2026-12-10T15:30:00Z" }, { db })).toThrow(/needs its time zone/);
    // The table itself holds the rule too.
    expect(() => db.prepare("UPDATE interview_rounds SET starts_at = '2026-12-10T15:30:00.000Z' WHERE id = ?").run(round.id)).toThrow();
  });

  it("keeps a zone given without a time, and refuses an end time with no start, on insert and on update", () => {
    seed();
    const db = temp.db();
    const round = insertInterviewRound(KEY, { type: "recruiter", source: "manual", timeZone: "America/Chicago" }, { db });
    expect(round).toMatchObject({ startsAt: null, endsAt: null, timeZone: "America/Chicago" });
    expect(() => insertInterviewRound(KEY, { type: "recruiter", source: "manual", endsAt: "2026-12-10T16:30:00Z", timeZone: "UTC" }, { db }))
      .toThrow(/end time needs a start time/);
    expect(updateInterviewRound(round.id, { timeZone: "Europe/Prague" }, { db }).timeZone).toBe("Europe/Prague");
    expect(() => updateInterviewRound(round.id, { endsAt: "2026-12-10T16:30:00Z" }, { db })).toThrow(/end time needs a start time/);
    // Clearing the time clears its end, and keeps the zone.
    updateInterviewRound(round.id, { startsAt: "2026-12-10T15:30:00Z", endsAt: "2026-12-10T16:30:00Z" }, { db });
    expect(updateInterviewRound(round.id, { startsAt: null }, { db })).toMatchObject({ startsAt: null, endsAt: null, timeZone: "Europe/Prague" });
  });

  it("refuses a round for a gig with no application", () => {
    seed(false);
    expect(() => insertInterviewRound(KEY, { type: "recruiter", source: "manual" }, { db: temp.db() })).toThrow(/No application recorded/);
  });

  it("updates only the fields given: undefined keeps, null clears", () => {
    seed();
    const db = temp.db();
    const round = insertInterviewRound(KEY, { type: "other", source: "mail", link: "https://meet.example/x", notes: "first call", evidence: "mail:m1" }, { db, now: at(1) });
    const updated = updateInterviewRound(round.id, { type: "recruiter", startsAt: "2026-12-11T17:00:00Z", timeZone: "Europe/Berlin", link: null }, { db, now: at(2) });
    expect(updated).toMatchObject({ type: "recruiter", startsAt: "2026-12-11T17:00:00.000Z", timeZone: "Europe/Berlin", link: null, notes: "first call", evidence: "mail:m1", updatedAt: at(2), createdAt: at(1) });
    const cleared = updateInterviewRound(round.id, { startsAt: null }, { db });
    expect(cleared).toMatchObject({ startsAt: null, endsAt: null, timeZone: "Europe/Berlin" });
    expect(() => updateInterviewRound(9999, { type: "panel" }, { db })).toThrow(/No interview round/);
  });

  it("finds a round by its invite UID and allows one round per UID per gig", () => {
    seed();
    const db = temp.db();
    const round = insertInterviewRound(KEY, { type: "panel", source: "calendar", externalUid: "evt-1@calendar.example" }, { db });
    expect(findInterviewRoundByUid(KEY, "evt-1@calendar.example", { db })?.id).toBe(round.id);
    expect(findInterviewRoundByUid(KEY, "evt-2@calendar.example", { db })).toBeUndefined();
    expect(() => insertInterviewRound(KEY, { type: "panel", source: "calendar", externalUid: "evt-1@calendar.example" }, { db })).toThrow();
  });

  it("lists rounds in the order they happen, unscheduled ones last", () => {
    seed();
    const db = temp.db();
    const unscheduled = insertInterviewRound(KEY, { type: "other", source: "mail" }, { db });
    const later = insertInterviewRound(KEY, { type: "panel", source: "manual", startsAt: "2026-12-15T15:00:00Z", timeZone: "UTC" }, { db });
    const earlier = insertInterviewRound(KEY, { type: "recruiter", source: "manual", startsAt: "2026-12-08T15:00:00Z", timeZone: "UTC" }, { db });
    expect(listInterviewRounds({ gigKey: KEY }, { db }).map((r) => r.id)).toEqual([earlier.id, later.id, unscheduled.id]);
    expect(listInterviewRounds({}, { db })).toHaveLength(3);
    expect(listInterviewRounds({ gigKey: "exampleboard:none" }, { db })).toEqual([]);
  });

  it("records questions once each and fills in an answer given later", () => {
    seed();
    const db = temp.db();
    const round = insertInterviewRound(KEY, { type: "technical", source: "manual" }, { db });
    const first = saveRoundQuestion(round.id, { question: "How would you  shard the queue?" }, { db });
    expect(first).toMatchObject({ question: "How would you shard the queue?", answer: null, answerTopic: null });
    const again = saveRoundQuestion(round.id, { question: "how would you shard the queue?", answer: "By tenant id.", answerTopic: "how would you shard the queue" }, { db });
    expect(again.id).toBe(first.id);
    expect(again).toMatchObject({ answer: "By tenant id.", answerTopic: "how would you shard the queue" });
    saveRoundQuestion(round.id, { question: "Why this team?" }, { db });
    expect(getInterviewRound(round.id, { db })?.questions.map((q) => q.question)).toEqual(["How would you shard the queue?", "Why this team?"]);
    expect(() => saveRoundQuestion(round.id, { question: "   " }, { db })).toThrow(/blank/);
  });

  it("stores a round's prep packet and deletes a round with its questions", () => {
    seed();
    const db = temp.db();
    const round = insertInterviewRound(KEY, { type: "technical", source: "manual" }, { db });
    saveRoundQuestion(round.id, { question: "Why this team?" }, { db });
    saveRoundPrep(round.id, { focus: "systems design" }, { db, now: at(5) });
    expect(getInterviewRound(round.id, { db })).toMatchObject({ prep: { focus: "systems design" }, prepGeneratedAt: at(5) });
    expect(() => saveRoundPrep(9999, {}, { db })).toThrow(/No interview round/);
    expect(deleteInterviewRound(round.id, { db })).toBe(true);
    expect(getInterviewRound(round.id, { db })).toBeUndefined();
    expect(db.prepare("SELECT COUNT(*) AS n FROM interview_round_questions").get()).toEqual({ n: 0 });
    expect(deleteInterviewRound(round.id, { db })).toBe(false);
  });
});
