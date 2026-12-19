// Per-round prep (#298). The model is mocked; no network.
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { TextPart } from "ai";

const { mockGenerateText, mockGenerateHarnessObject } = vi.hoisted(() => ({ mockGenerateText: vi.fn(), mockGenerateHarnessObject: vi.fn() }));

vi.mock("ai", async (importOriginal) => ({ ...(await importOriginal<typeof import("ai")>()), generateText: mockGenerateText }));
vi.mock("@ai-sdk/anthropic", () => ({ createAnthropic: vi.fn(() => vi.fn((modelId: string) => ({ modelId }))) }));
vi.mock("../../config/llm-client.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../config/llm-client.js")>()),
  generateHarnessObject: mockGenerateHarnessObject,
}));

import { NoOutputGeneratedError } from "ai";
import { getInterviewRound, listInterviewRounds, recordApplication, recordScan, saveRoundPrep } from "../../store/index.js";
import { at, useTempDb } from "../../store/__tests__/apply-store-helpers.js";
import type { Gig, Profile } from "../../types.js";
import { addRound } from "../interview-rounds.js";
import { recordDebrief } from "../round-debrief.js";
import { carryForward, generateRoundPrep, type RoundPrepContent } from "../round-prep.js";

const temp = useTempDb("round-prep");
const KEY = "exampleboard:platform-lead";
const GIG: Gig = { sourceId: "exampleboard", externalId: "platform-lead", title: "Platform Lead", company: "Northwind Robotics", url: "https://northwind.example/jobs/platform-lead", description: "Lead the platform team." };
const PROFILE: Profile = { name: "Jane Doe", roles: ["Platform Lead"], skills: ["TypeScript"], timezone: "America/Chicago" };
const CREDENTIAL = { kind: "api-key", provider: "anthropic", value: "fake-api-key" } as const;
const MODEL_OUTPUT = {
  focus: "System design depth.",
  likelyQuestions: ["How would you rebalance shards?"],
  talkingPoints: ["Led a platform team."],
  followUps: ["Come back to the on-call question."],
  questionsToAsk: ["How is on-call shared?"],
};

function seed() {
  const db = temp.db();
  recordScan([{ sourceId: "exampleboard", isFullScan: false, gigs: [GIG] }], { db });
  recordApplication({ gigKey: KEY, channel: "manual", resumeUsed: null, answersUsed: null, confirmation: null, submittedAt: at(0) }, { db, learnedFrom: "manual" });
  const first = addRound(KEY, { type: "recruiter", startsAt: "2026-12-01T10:00", timeZone: "America/Chicago", outcome: "advanced" }, {}, { db }).round;
  recordDebrief(first.id, {
    notes: "They worry about on-call load.",
    questions: [{ question: "Why are you leaving your current role?", answer: "The contract is ending." }, { question: "What rate do you expect?" }],
  }, { db });
  addRound(KEY, { type: "panel", startsAt: "2026-12-03T10:00", timeZone: "America/Chicago", outcome: "cancelled", notes: "Called off." }, {}, { db });
  const second = addRound(KEY, { type: "technical", startsAt: "2026-12-10T09:30", timeZone: "America/Chicago", people: [{ name: "Dana Whitfield", title: "Staff Engineer" }] }, {}, { db }).round;
  const later = addRound(KEY, { type: "hiring-manager", startsAt: "2026-12-15T09:30", timeZone: "America/Chicago" }, {}, { db }).round;
  return { db, first, second, later };
}

function promptText(): string {
  const call = mockGenerateText.mock.calls[0]?.[0] as { messages: Array<{ content: TextPart[] }> };
  return call.messages[0]!.content.map((b) => b.text).join("\n\n");
}

beforeEach(() => {
  mockGenerateText.mockReset();
  mockGenerateHarnessObject.mockReset();
  mockGenerateText.mockResolvedValue({ output: MODEL_OUTPUT });
});

describe("generateRoundPrep", () => {
  it("carries the earlier rounds' notes and questions forward, from the store and into the prompt", async () => {
    const { db, first, second } = seed();
    const rounds = listInterviewRounds({ gigKey: KEY }, { db });
    const prep = await generateRoundPrep(GIG, getInterviewRound(second.id, { db })!, rounds, PROFILE, undefined, CREDENTIAL);
    expect(prep).toEqual({
      ...MODEL_OUTPUT,
      carriedForward: [{
        roundId: first.id, type: "recruiter", startsAt: "2026-12-01T16:00:00.000Z", timeZone: "America/Chicago", outcome: "advanced",
        notes: "They worry about on-call load.",
        questions: [{ question: "Why are you leaving your current role?", answer: "The contract is ending." }, { question: "What rate do you expect?", answer: null }],
      }],
    } satisfies RoundPrepContent);
    const prompt = promptText();
    expect(prompt).toContain("Type: technical");
    expect(prompt).toContain("When: Thu, Dec 10, 2026, 9:30 AM CST");
    expect(prompt).toContain("With: Dana Whitfield, Staff Engineer");
    expect(prompt).toContain("Round 1: recruiter, Tue, Dec 1, 2026, 10:00 AM CST, outcome: advanced");
    expect(prompt).toContain("Notes: They worry about on-call load.");
    expect(prompt).toContain("Asked: Why are you leaving your current role?\n    Answered: The contract is ending.");
    expect(prompt).toContain("Asked: What rate do you expect?\n    Answered: (no answer recorded)");
    // Neither the cancelled round nor the later one is carried into this round.
    expect(prompt).not.toContain("Called off.");
    expect(prompt).not.toContain("hiring manager");
  });

  it("each round gets its own packet: a later round carries more, the first carries nothing", async () => {
    const { db, first, second, later } = seed();
    const rounds = listInterviewRounds({ gigKey: KEY }, { db });
    expect(carryForward(getInterviewRound(later.id, { db })!, rounds).map((r) => r.roundId)).toEqual([first.id, second.id]);
    const firstPrep = await generateRoundPrep(GIG, getInterviewRound(first.id, { db })!, rounds, PROFILE, undefined, CREDENTIAL);
    expect(firstPrep.carriedForward).toEqual([]);
    // With nothing carried forward, follow-ups the model returned anyway are dropped.
    expect(firstPrep.followUps).toEqual([]);
    expect(promptText()).toContain("EARLIER ROUNDS: none recorded.");

    saveRoundPrep(first.id, firstPrep, { db, now: at(5) });
    saveRoundPrep(second.id, { ...firstPrep, focus: "Second." }, { db, now: at(6) });
    expect(getInterviewRound(first.id, { db })).toMatchObject({ prep: { focus: "System design depth." }, prepGeneratedAt: at(5) });
    expect(getInterviewRound(second.id, { db })).toMatchObject({ prep: { focus: "Second." }, prepGeneratedAt: at(6) });
    expect(getInterviewRound(later.id, { db })?.prep).toBeNull();
  });

  it("an unscheduled round carries forward the rounds recorded before it", () => {
    const { db, first, second, later } = seed();
    const unscheduled = addRound(KEY, { type: "other" }, {}, { db }).round;
    expect(carryForward(unscheduled, listInterviewRounds({ gigKey: KEY }, { db })).map((r) => r.roundId)).toEqual([first.id, second.id, later.id]);
  });

  it("uses the harness for a claude-code-harness credential, and throws when the model returns no result", async () => {
    const { db, second } = seed();
    const rounds = listInterviewRounds({ gigKey: KEY }, { db });
    mockGenerateHarnessObject.mockResolvedValue(MODEL_OUTPUT);
    const prep = await generateRoundPrep(GIG, getInterviewRound(second.id, { db })!, rounds, PROFILE, undefined, { kind: "claude-code-harness" });
    expect(prep.focus).toBe("System design depth.");
    expect(mockGenerateText).not.toHaveBeenCalled();
    mockGenerateText.mockResolvedValueOnce({ get output() { throw new NoOutputGeneratedError(); } });
    await expect(generateRoundPrep(GIG, getInterviewRound(second.id, { db })!, rounds, PROFILE, undefined, CREDENTIAL)).rejects.toThrow(/expected structured round-prep result/);
  });
});
