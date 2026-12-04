import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { closeDb, getDb } from "../../store/db.js";
import { buildSavedAnswersBlock, forgetAnswer, normalizeTopic, recallAnswers, rememberAnswer } from "../answer-memory.js";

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
      { topic: "Work Authorization", question: "Are you legally authorized to work in the United States?", answer: "Yes", category: "eligibility", source: "owner" },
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
      updatedAt: NOW,
    });
  });

  it("replaces the answer when the same topic is saved again, under any spelling of the topic", () => {
    rememberAnswer({ topic: "day-rate", question: "Standard day rate", answer: "1000" }, { db, now: NOW });
    rememberAnswer({ topic: "Day Rate", question: "Standard day rate", answer: "2000" }, { db, now: "2026-02-01T00:00:00.000Z" });

    expect(recallAnswers(undefined, { db })).toEqual([
      { topic: "day-rate", question: "Standard day rate", answer: "2000", category: null, source: null, updatedAt: "2026-02-01T00:00:00.000Z" },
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

  it("builds a prompt block listing each question with its answer, and none when nothing is saved", () => {
    rememberAnswer({ topic: "sponsorship", question: "Will you require visa sponsorship?", answer: "No" }, { db, now: NOW });

    expect(buildSavedAnswersBlock(recallAnswers(undefined, { db }))).toBe(
      "The applicant's own confirmed answers to common application questions follow. Use them verbatim where a question matches; they are facts, not suggestions:\n" +
        "- Will you require visa sponsorship? => No",
    );
    expect(buildSavedAnswersBlock([])).toBeUndefined();
  });
});
