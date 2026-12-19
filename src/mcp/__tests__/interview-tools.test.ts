import { beforeEach, describe, expect, it, vi } from "vitest";

// The model call and the credential lookup are mocked; these tests pin the
// tools' own behaviour through the real server registration.
const mocks = vi.hoisted(() => ({
  credential: { value: undefined as undefined | { kind: "api-key"; provider: "anthropic"; value: string } },
  generateRoundPrep: vi.fn(),
}));

vi.mock("../../lib/config/env-store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../lib/config/env-store.js")>()),
  resolveLlmCredential: () => mocks.credential.value,
}));
vi.mock("../../lib/apply/round-prep.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../lib/apply/round-prep.js")>();
  return {
    ...actual,
    prepareRound: async (roundId: number) => {
      const store = await import("../../lib/store/index.js");
      store.saveRoundPrep(roundId, await mocks.generateRoundPrep(roundId));
      return store.getInterviewRound(roundId);
    },
  };
});

import { saveConfig } from "../../lib/config/save.js";
import { recallAnswers } from "../../lib/apply/answer-memory.js";
import { recordApplication, recordScan } from "../../lib/store/index.js";
import { MISSING_API_KEY_ERROR } from "../tools/drafts.js";
import { callTool, expectToolError, makeGig, parseJsonResult, useIsolatedGigradarHome, validConfigDoc } from "./mcp-test-helpers.js";

useIsolatedGigradarHome();

const KEY = "exampleboard:platform-lead";

interface Saved { round: { id: number; type: string; startsAt: string | null; timeZone: string | null; outcome: string | null; people: unknown[]; link: string | null; questions: unknown[]; prep: unknown }; created: boolean; stage: { to: string } | null }

beforeEach(() => {
  mocks.credential.value = undefined;
  mocks.generateRoundPrep.mockReset();
  recordScan([{ sourceId: "exampleboard", gigs: [makeGig({ sourceId: "exampleboard", externalId: "platform-lead", title: "Platform Lead", company: "Northwind Robotics" })] }]);
  recordApplication({ gigKey: KEY, channel: "manual", resumeUsed: null, answersUsed: null, confirmation: null, submittedAt: "2026-11-20T10:00:00.000Z" });
});

describe("interview tools", () => {
  it("adds a round with its zone, changes it, and lists it in the pipeline with the next step", async () => {
    const added = parseJsonResult(await callTool("save_interview_round", {
      gigKey: KEY, type: "recruiter", startsAt: "2099-03-10T09:30", timeZone: "America/Chicago", people: [{ name: "Priya Raman" }], link: "https://meet.google.com/abc-defg-hij",
    })) as Saved;
    // A round still to come does not move the stage.
    expect(added).toMatchObject({ created: true, stage: null, round: { type: "recruiter", startsAt: "2099-03-10T14:30:00.000Z", timeZone: "America/Chicago" } });

    const changed = parseJsonResult(await callTool("save_interview_round", { roundId: added.round.id, startsAt: "2099-03-11T10:00", link: null })) as Saved;
    expect(changed.round).toMatchObject({ startsAt: "2099-03-11T15:00:00.000Z", link: null, people: [{ name: "Priya Raman" }] });

    const pipeline = parseJsonResult(await callTool("list_pipeline")) as { gigKey: string; stage: string; nextStep: { kind: string; at: string; timeZone: string; label: string } }[];
    expect(pipeline).toHaveLength(1);
    expect(pipeline[0]).toMatchObject({ gigKey: KEY, stage: "applied", nextStep: { kind: "attend", at: "2099-03-11T15:00:00.000Z", timeZone: "America/Chicago", label: "Attend the recruiter round with Priya Raman" } });

    expect(parseJsonResult(await callTool("list_interview_rounds", { gigKey: KEY }))).toMatchObject({ rounds: [expect.any(Object)], total: 1, nextCursor: null });
    expect(parseJsonResult(await callTool("list_interview_rounds", { gigKey: "exampleboard:none" }))).toEqual({ rounds: [], total: 0, nextCursor: null });
  });

  it("refuses a time with no zone, a new round with no type, and a round for a gig with no application", async () => {
    expect(expectToolError(await callTool("save_interview_round", { gigKey: KEY, type: "panel", startsAt: "2099-03-10T09:30" }))).toContain("needs its time zone");
    expect(expectToolError(await callTool("save_interview_round", { gigKey: KEY }))).toContain("gigKey and type");
    expect(expectToolError(await callTool("save_interview_round", { gigKey: "exampleboard:none", type: "panel" }))).toContain("No application recorded");
    expect(expectToolError(await callTool("save_interview_round", { roundId: 99, notes: "x" }))).toContain("No interview round with id 99");
  });

  it("an invite creates the round and the same invite again updates it; the applicant is not listed as a person", async () => {
    saveConfig(validConfigDoc({ applyProfile: { email: "applicant@mail.example" } }));
    const ics = (start: string) => ["BEGIN:VCALENDAR", "BEGIN:VEVENT", "UID:evt-1@calendar.example", `DTSTART;TZID=Europe/Berlin:${start}`, "SUMMARY:Technical interview",
      "ORGANIZER;CN=Dana Whitfield:mailto:dana@northwind.example", "ATTENDEE:mailto:applicant@mail.example", "END:VEVENT", "END:VCALENDAR"].join("\r\n");
    const created = parseJsonResult(await callTool("ingest_interview_invite", { gigKey: KEY, ics: ics("20990310T160000") })) as Saved;
    expect(created).toMatchObject({ created: true, stage: null, round: { type: "technical", startsAt: "2099-03-10T15:00:00.000Z", timeZone: "Europe/Berlin", people: [{ name: "Dana Whitfield", email: "dana@northwind.example" }] } });
    const moved = parseJsonResult(await callTool("ingest_interview_invite", { gigKey: KEY, ics: ics("20990312T170000") })) as Saved;
    expect(moved).toMatchObject({ created: false, round: { id: created.round.id, startsAt: "2099-03-12T16:00:00.000Z" } });
    expect(expectToolError(await callTool("ingest_interview_invite", { gigKey: KEY, ics: "hello" }))).toContain("no calendar event");
  });

  it("a debrief stores the questions on the round and the answered ones in answer memory", async () => {
    const { round } = parseJsonResult(await callTool("save_interview_round", { gigKey: KEY, type: "technical" })) as Saved;
    const result = parseJsonResult(await callTool("record_interview_debrief", {
      roundId: round.id, notes: "Went well.", outcome: "advanced",
      questions: [{ question: "How would you shard the job queue?", answer: "By tenant id." }, { question: "Describe an incident you led." }],
    })) as Saved & { remembered: string[] };
    expect(result.remembered).toEqual(["interview-would-shard-job-queue"]);
    expect(result.round).toMatchObject({ outcome: "advanced", questions: [{ question: "How would you shard the job queue?", answer: "By tenant id." }, { question: "Describe an incident you led.", answer: null }] });
    expect(recallAnswers("shard job queue")[0]).toMatchObject({ answer: "By tenant id.", category: "interview" });
  });

  it("generate_round_prep needs an LLM key and a real round, then stores the packet on that round", async () => {
    saveConfig(validConfigDoc());
    const { round } = parseJsonResult(await callTool("save_interview_round", { gigKey: KEY, type: "technical" })) as Saved;
    expect(expectToolError(await callTool("generate_round_prep", { roundId: 99 }))).toContain("no interview round with id 99");
    expect(expectToolError(await callTool("generate_round_prep", { roundId: round.id }))).toContain(MISSING_API_KEY_ERROR);
    expect(mocks.generateRoundPrep).not.toHaveBeenCalled();
    mocks.credential.value = { kind: "api-key", provider: "anthropic", value: "fake-api-key" };
    mocks.generateRoundPrep.mockResolvedValue({ focus: "Depth.", likelyQuestions: [], talkingPoints: [], followUps: [], questionsToAsk: [], carriedForward: [] });
    const prepared = parseJsonResult(await callTool("generate_round_prep", { roundId: round.id })) as Saved["round"];
    expect(prepared.prep).toMatchObject({ focus: "Depth." });
    const text = JSON.stringify(prepared);
    expect(text).not.toContain("fake-api-key");
  });
});
