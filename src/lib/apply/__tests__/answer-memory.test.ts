import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { closeDb, getDb } from "../../store/db.js";
import { confirmAnswer, forgetAnswer, listAnswersForReview, normalizeTopic, recallAnswers, rememberAnswer } from "../answer-memory.js";

let tmpDir: string;
let db: DatabaseSync;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gigradar-answers-test-"));
  db = getDb({ path: path.join(tmpDir, "gigs.db") });
});

afterEach(() => {
  closeDb();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

const NOW = "2026-01-01T00:00:00.000Z";

describe("answer memory", () => {
  it("saves an answer and returns it for a differently worded form question", () => {
    rememberAnswer(
      { topic: "Work Authorization", question: "Are you legally authorized to work in the United States?", answer: "Yes", category: "eligibility", source: "owner", savedBy: "owner" },
      { db, now: NOW },
    );
    rememberAnswer({ topic: "home-city", question: "What city do you live in? Current location", answer: "Springfield" }, { db, now: NOW });

    const hits = recallAnswers("Are you authorized to work in the US without restriction?", { db });
    expect(hits.map((a) => a.topic)).toEqual(["work-authorization"]);
    expect(hits[0]).toEqual({
      topic: "work-authorization",
      question: "Are you legally authorized to work in the United States?",
      answer: "Yes",
      category: "eligibility",
      source: "owner",
      savedBy: "owner",
      updatedAt: NOW,
    });
  });

  it("replaces the answer when the same topic is saved again, under any spelling of the topic", () => {
    rememberAnswer({ topic: "day-rate", question: "Standard day rate", answer: "1000" }, { db, now: NOW });
    rememberAnswer({ topic: "Day Rate", question: "Standard day rate", answer: "2000" }, { db, now: "2026-02-01T00:00:00.000Z" });

    expect(recallAnswers(undefined, { db })).toEqual([
      { topic: "day-rate", question: "Standard day rate", answer: "2000", category: null, source: null, savedBy: null, updatedAt: "2026-02-01T00:00:00.000Z" },
    ]);
  });

  it("returns nothing for a question no saved answer covers, rather than a near miss", () => {
    rememberAnswer({ topic: "work-authorization", question: "Are you legally authorized to work in the United States?", answer: "Yes" }, { db, now: NOW });

    expect(recallAnswers("Describe your citizenship status", { db })).toEqual([]);
  });

  it("does not match a question through words that only appear in the answer text", () => {
    rememberAnswer({ topic: "shopify-experience", question: "Describe your Shopify experience", answer: "Built a jewelry storefront" }, { db, now: NOW });

    expect(recallAnswers("jewelry", { db })).toEqual([]);
  });

  it("orders several matches by how many words they share with the question", () => {
    rememberAnswer({ topic: "sponsorship", question: "Will you require visa sponsorship to work?", answer: "No" }, { db, now: NOW });
    rememberAnswer({ topic: "work-authorization", question: "Are you legally authorized to work in the United States?", answer: "Yes" }, { db, now: NOW });

    expect(recallAnswers("visa sponsorship to work", { db }).map((a) => a.topic)).toEqual(["sponsorship", "work-authorization"]);
  });

  it("forgets an answer and reports whether it existed", () => {
    rememberAnswer({ topic: "day-rate", question: "Standard day rate", answer: "1000" }, { db, now: NOW });

    expect(forgetAnswer("Day Rate", { db })).toBe(true);
    expect(forgetAnswer("day-rate", { db })).toBe(false);
    expect(recallAnswers(undefined, { db })).toEqual([]);
  });

  it("rejects a blank answer", () => {
    expect(() => rememberAnswer({ topic: "x-topic", question: "Question?", answer: "   " }, { db })).toThrow(
      "answer memory: topic, question and answer are all required",
    );
  });

  it("normalizes topics to one slug", () => {
    expect(normalizeTopic("Home_Address / Street")).toBe("home-address-street");
  });
});

describe("applicant_answers shape migration", () => {
  it("rebuilds a table created in the short-lived id/question_key shape, keeping its rows", async () => {
    const fs = await import("node:fs");
    const os = await import("node:os");
    const path = await import("node:path");
    const { createRequire } = await import("node:module");
    const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite");
    const { closeDb, getDb } = await import("../../store/db.js");
    const { listApplicantAnswers } = await import("../../store/answers.js");
    closeDb();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gigradar-answers-migrate-"));
    const file = path.join(dir, "gigs.db");
    const old = new DatabaseSync(file);
    old.exec(`CREATE TABLE applicant_answers (
      id TEXT PRIMARY KEY, question_key TEXT NOT NULL UNIQUE, question TEXT NOT NULL, answer TEXT NOT NULL,
      source TEXT NOT NULL CHECK (source IN ('owner', 'agent')), updated_at TEXT NOT NULL) STRICT;
      INSERT INTO applicant_answers VALUES ('a1', 'availability', 'Availability?', 'Mondays', 'owner', '2026-01-01T00:00:00.000Z');`);
    old.close();
    try {
      const db = getDb({ path: file });
      expect(listApplicantAnswers({ db })).toEqual([
        { topic: "availability", question: "Availability?", answer: "Mondays", category: null, source: "owner", savedBy: "owner", updatedAt: "2026-01-01T00:00:00.000Z" },
      ]);
    } finally {
      closeDb();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("shared connection on a Node without DatabaseSync.isOpen", () => {
  it("getDb() keeps returning the one shared connection (a second one would deadlock inside a transaction)", async () => {
    const fs = await import("node:fs");
    const os = await import("node:os");
    const path = await import("node:path");
    const { closeDb, getDb, withTransaction } = await import("../../store/db.js");
    closeDb();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gigradar-isopen-"));
    try {
      const first = getDb({ path: path.join(dir, "gigs.db") });
      // Node 22.12 (CI) has no isOpen at all, so this runs for real there.
      // Newer Nodes define it as a fixed own property that cannot be hidden.
      expect([true, undefined]).toContain((first as { isOpen?: boolean }).isOpen);
      expect(getDb({ path: path.join(dir, "gigs.db") })).toBe(first);
      withTransaction(first, () => {
        expect(getDb({ path: path.join(dir, "gigs.db") })).toBe(first);
      });
    } finally {
      closeDb();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("owner confirmation (PANT-3135)", () => {
  const agentSave = (topic: string, answer: string) =>
    rememberAnswer({ topic, question: `${topic} question?`, answer, source: "owner said so in the thread", savedBy: "agent" }, { db, now: NOW });

  it("lists unconfirmed answers before confirmed ones and leaves career-tree rules out", () => {
    rememberAnswer({ topic: "alpha", question: "Alpha?", answer: "A", savedBy: "owner" }, { db, now: NOW });
    agentSave("zulu", "Z");
    rememberAnswer({ topic: "mike", question: "Mike?", answer: "M" }, { db, now: NOW });
    rememberAnswer({ topic: "rule", question: "Rule", answer: "{}", category: "profile-rule", savedBy: "owner" }, { db, now: NOW });

    expect(listAnswersForReview({ db }).map((a) => [a.topic, a.savedBy])).toEqual([
      ["mike", null],
      ["zulu", "agent"],
      ["alpha", "owner"],
    ]);
  });

  it("confirms the answer exactly as the owner saw it", () => {
    agentSave("start-date", "Two weeks notice");

    const saved = confirmAnswer("Start Date", { seen: "Two weeks notice" }, { db, now: "2026-02-01T00:00:00.000Z" });

    expect(saved).toMatchObject({ topic: "start-date", question: "start-date question?", answer: "Two weeks notice", savedBy: "owner", source: "owner (confirmed on /answers)" });
    expect(recallAnswers(undefined, { db })).toEqual([saved]);
  });

  it("refuses to confirm an answer that changed after the owner saw it", () => {
    agentSave("start-date", "Two weeks notice");
    agentSave("start-date", "Immediately");

    expect(() => confirmAnswer("start-date", { seen: "Two weeks notice" }, { db })).toThrow(/changed since it was shown/);
    expect(recallAnswers(undefined, { db })[0]).toMatchObject({ answer: "Immediately", savedBy: "agent" });
  });

  it("saves the owner's edit and confirms it", () => {
    agentSave("day-rate", "1000");

    const saved = confirmAnswer("day-rate", { seen: "1000", edited: "  1200 USD  " }, { db, now: NOW });

    expect(saved).toMatchObject({ answer: "1200 USD", savedBy: "owner", source: "owner (edited on /answers)" });
    expect(recallAnswers(undefined, { db })).toEqual([saved]);
  });

  it("throws for a topic that is not saved", () => {
    expect(() => confirmAnswer("nothing-here", { seen: "x" }, { db })).toThrow(/no saved answer/);
  });

  it("keeps an agent save unconfirmed whatever its source says", () => {
    agentSave("availability", "Monday");
    expect(recallAnswers(undefined, { db })[0]?.savedBy).toBe("agent");
  });
});
