// Tests for the interview-round Server Actions (#298,
// ../gigs/[key]/interview/round-actions.ts). Real store and real config
// against isolated temp dirs; only the LLM call (generateRoundPrep's
// transport, via prepareRound) is mocked.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

const mockPrepareRound = vi.fn();
vi.mock("@/lib/apply/round-prep", () => ({ prepareRound: (...args: unknown[]) => mockPrepareRound(...args) }));

import { revalidatePath } from "next/cache";
import { recallAnswers } from "@/lib/apply/answer-memory";
import { setEnvVar } from "@/lib/config/env-store";
import { saveConfig } from "@/lib/config/save";
import { closeDb, gigKey, listApplicationLedger, listInterviewRounds, recordApplication, recordScan } from "@/lib/store";
import {
  deleteRoundAction, generateRoundPrepAction, ingestInviteAction, recordDebriefAction, saveRoundAction,
} from "../gigs/[key]/interview/round-actions";

const KEY = gigKey("braintrust", "r1");
const NOT_APPLIED = gigKey("braintrust", "r2");
let tmp: string;
const saved: Record<string, string | undefined> = {};

function saveBaseConfig(): void {
  const result = saveConfig({
    profile: { name: "Jane Doe", roles: ["Fractional CTO"], skills: ["TypeScript"], timezone: "America/Chicago" },
    groups: [{
      id: "g1", label: "Group 1",
      needs: {
        engagementProfiles: [{ id: "any", label: "Any", types: ["contract"], minRate: 0, highRate: 999_999, maxHours: 999, maxHoursAtHighRate: 999, rateUnit: "hour" }],
        freshStageOnly: false, remoteOnly: false,
      },
    }],
    sources: [{ id: "braintrust", enabled: true }],
    applyProfile: { email: "jane@example.test" },
  } as never);
  if (!result.ok) throw new Error(result.error);
}

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "gigradar-round-actions-"));
  for (const name of ["GIGRADAR_DB_PATH", "XDG_DATA_HOME", "XDG_CONFIG_HOME"]) saved[name] = process.env[name];
  process.env.GIGRADAR_DB_PATH = path.join(tmp, "db", "gigs.db");
  process.env.XDG_DATA_HOME = path.join(tmp, "data");
  process.env.XDG_CONFIG_HOME = path.join(tmp, "config");
  fs.mkdirSync(path.join(tmp, "db"));
  mockPrepareRound.mockReset();
  vi.mocked(revalidatePath).mockClear();
  recordScan([{ sourceId: "braintrust", gigs: [
    { sourceId: "braintrust", externalId: "r1", title: "Fractional CTO", company: "Acme", url: "https://example.test/r1", tier: "green" },
    { sourceId: "braintrust", externalId: "r2", title: "Staff Engineer", company: "Northwind", url: "https://example.test/r2", tier: "green" },
  ] }]);
  recordApplication({ gigKey: KEY, channel: "manual", resumeUsed: null, answersUsed: null, confirmation: null, submittedAt: "2026-12-01T12:00:00.000Z" });
});

afterEach(() => {
  closeDb();
  for (const [name, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  fs.rmSync(tmp, { recursive: true, force: true });
});

const INVITE = [
  "BEGIN:VCALENDAR", "METHOD:REQUEST", "BEGIN:VEVENT", "UID:evt-1@example.test",
  "SUMMARY:Technical interview with Acme", "DTSTART;TZID=America/New_York:20261215T140000", "DTEND;TZID=America/New_York:20261215T150000",
  "ORGANIZER;CN=Pat Lee:mailto:pat@acme.example", "ATTENDEE;CN=Jane Doe:mailto:jane@example.test",
  "LOCATION:https://meet.google.com/abc-defg-hij", "END:VEVENT", "END:VCALENDAR",
].join("\r\n");

describe("saveRoundAction", () => {
  it("adds a round whose time is stored as an instant with its zone, and moves the application to screen", async () => {
    const result = await saveRoundAction(KEY, null, {
      type: "recruiter", startsAt: "2026-12-10T09:30", timeZone: "America/Chicago",
      people: [{ name: "Pat Lee", email: "pat@acme.example", title: "Recruiter" }], link: "https://zoom.us/j/1",
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data).toHaveLength(1);
    expect(result.data[0]).toMatchObject({
      type: "recruiter", startsAt: "2026-12-10T15:30:00.000Z", timeZone: "America/Chicago", link: "https://zoom.us/j/1", source: "manual",
      people: [{ name: "Pat Lee", email: "pat@acme.example", title: "Recruiter" }],
    });
    expect(listApplicationLedger().find((a) => a.gigKey === KEY)?.stage).toBe("screen");
    expect(revalidatePath).toHaveBeenCalledWith("/pipeline");
    expect(revalidatePath).toHaveBeenCalledWith("/today");
    expect(revalidatePath).toHaveBeenCalledWith(`/gigs/${encodeURIComponent(KEY)}/interview`);
  });

  it("changes a round, and drops the zone when the time is cleared", async () => {
    const added = await saveRoundAction(KEY, null, { type: "recruiter", startsAt: "2026-12-10T09:30", timeZone: "America/Chicago", people: [], link: null });
    if (!added.ok) throw new Error(added.error);
    const id = added.data[0]!.id;
    const moved = await saveRoundAction(KEY, id, { type: "technical", startsAt: "2026-12-11T16:00", timeZone: "Europe/Berlin", people: [], link: null });
    expect(moved.ok && moved.data[0]).toMatchObject({ id, type: "technical", startsAt: "2026-12-11T15:00:00.000Z", timeZone: "Europe/Berlin" });
    const cleared = await saveRoundAction(KEY, id, { type: "technical", startsAt: null, timeZone: "Europe/Berlin", people: [], link: null });
    expect(cleared.ok && cleared.data[0]).toMatchObject({ startsAt: null, timeZone: null });
  });

  it("refuses a time with no zone, and a gig with no recorded application", async () => {
    const noZone = await saveRoundAction(KEY, null, { type: "panel", startsAt: "2026-12-10T09:30", timeZone: null, people: [], link: null });
    expect(noZone.ok).toBe(false);
    if (!noZone.ok) expect(noZone.error).toMatch(/time zone/);
    const notApplied = await saveRoundAction(NOT_APPLIED, null, { type: "panel", startsAt: null, timeZone: null, people: [], link: null });
    expect(notApplied.ok).toBe(false);
    if (!notApplied.ok) expect(notApplied.error).toMatch(/No application recorded/);
    expect(listInterviewRounds({})).toHaveLength(0);
  });
});

describe("ingestInviteAction", () => {
  it("creates the round from an invite, leaves the applicant out of its people, and updates it when the invite is sent again", async () => {
    saveBaseConfig();
    const first = await ingestInviteAction(KEY, INVITE);
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(first.data).toHaveLength(1);
    expect(first.data[0]).toMatchObject({
      type: "technical", startsAt: "2026-12-15T19:00:00.000Z", endsAt: "2026-12-15T20:00:00.000Z", timeZone: "America/New_York",
      link: "https://meet.google.com/abc-defg-hij", source: "calendar", people: [{ name: "Pat Lee", email: "pat@acme.example" }],
    });
    const again = await ingestInviteAction(KEY, INVITE.replace("20261215T140000", "20261216T100000").replace("20261215T150000", "20261216T110000"));
    expect(again.ok && again.data).toHaveLength(1);
    expect(again.ok && again.data[0]).toMatchObject({ id: first.data[0]!.id, startsAt: "2026-12-16T15:00:00.000Z", timeZone: "America/New_York" });
  });

  it("refuses a file with no event and one too large to be an invite", async () => {
    const empty = await ingestInviteAction(KEY, "hello");
    expect(empty.ok).toBe(false);
    const huge = await ingestInviteAction(KEY, "x".repeat(300_001));
    expect(huge.ok).toBe(false);
    expect(listInterviewRounds({ gigKey: KEY })).toHaveLength(0);
  });
});

describe("recordDebriefAction", () => {
  it("stores the write-up and questions on the round and saves answered questions to answer memory", async () => {
    const added = await saveRoundAction(KEY, null, { type: "recruiter", startsAt: null, timeZone: null, people: [], link: null });
    if (!added.ok) throw new Error(added.error);
    const result = await recordDebriefAction(added.data[0]!.id, {
      notes: "Went well; they want a systems design round next.", outcome: "advanced",
      questions: [
        { question: "Why are you leaving your current contract?", answer: "It ends in January." },
        { question: "What is your rate?", answer: null },
      ],
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const round = result.data[0]!;
    expect(round).toMatchObject({ notes: "Went well; they want a systems design round next.", outcome: "advanced" });
    expect(round.debriefedAt).not.toBeNull();
    expect(round.questions.map((q) => [q.question, q.answer])).toEqual([
      ["Why are you leaving your current contract?", "It ends in January."],
      ["What is your rate?", null],
    ]);
    const remembered = recallAnswers().filter((a) => a.category === "interview");
    expect(remembered).toHaveLength(1);
    expect(remembered[0]).toMatchObject({ question: "Why are you leaving your current contract?", answer: "It ends in January.", topic: round.questions[0]!.answerTopic });
  });

  it("reports a round that does not exist", async () => {
    const result = await recordDebriefAction(999, { notes: "x", outcome: null, questions: [] });
    expect(result.ok).toBe(false);
  });
});

describe("generateRoundPrepAction", () => {
  async function oneRound(): Promise<number> {
    const added = await saveRoundAction(KEY, null, { type: "technical", startsAt: null, timeZone: null, people: [], link: null });
    if (!added.ok) throw new Error(added.error);
    return added.data[0]!.id;
  }

  it("asks for an LLM key when none is set, without calling the generator", async () => {
    saveBaseConfig();
    const result = await generateRoundPrepAction(await oneRound());
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toMatch(/no LLM key is set/);
    expect(mockPrepareRound).not.toHaveBeenCalled();
  });

  it("generates prep for that round with the saved profile", async () => {
    saveBaseConfig();
    setEnvVar("ANTHROPIC_API_KEY", "sk-ant-test-key");
    const id = await oneRound();
    mockPrepareRound.mockResolvedValue(undefined);
    const result = await generateRoundPrepAction(id);
    expect(result.ok).toBe(true);
    expect(mockPrepareRound).toHaveBeenCalledTimes(1);
    const [roundId, config] = mockPrepareRound.mock.calls[0] as [number, { profile: { name: string } }];
    expect(roundId).toBe(id);
    expect(config.profile.name).toBe("Jane Doe");
  });

  it("returns the generator's error, and never the key", async () => {
    saveBaseConfig();
    setEnvVar("ANTHROPIC_API_KEY", "sk-ant-test-key");
    mockPrepareRound.mockRejectedValue(new Error("LLM request failed"));
    const result = await generateRoundPrepAction(await oneRound());
    expect(result.ok).toBe(false);
    expect(JSON.stringify(result)).not.toContain("sk-ant-test-key");
  });

  it("reports a round that does not exist", async () => {
    expect((await generateRoundPrepAction(999)).ok).toBe(false);
  });
});

describe("deleteRoundAction", () => {
  it("removes the round", async () => {
    const added = await saveRoundAction(KEY, null, { type: "panel", startsAt: null, timeZone: null, people: [], link: null });
    if (!added.ok) throw new Error(added.error);
    const result = await deleteRoundAction(added.data[0]!.id);
    expect(result.ok && result.data).toEqual([]);
    expect((await deleteRoundAction(added.data[0]!.id)).ok).toBe(false);
  });
});
