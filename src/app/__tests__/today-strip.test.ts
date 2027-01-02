// What the Now/Today strip says (#463, #464), over a real temp store.
import { describe, expect, it } from "vitest";
import { currentStage } from "@/lib/store/application-stages";
import { getDb } from "@/lib/store/db";
import { insertInterviewRound } from "@/lib/store/interview-rounds";
import { recordApplication, recordScan } from "@/lib/store";
import { confirmCalendarPlaceholder, createOrUpdateCalendarPlaceholder } from "@/lib/scheduling/calendar-placeholders";
import { nextCall } from "@/lib/scheduling/next-call";
import { setApplicationStage } from "@/lib/store/applications";
import { POST } from "../api/calendar-placeholders/route";
import { readTodayStrip } from "../today-strip";
import { useIsolatedGigradarHome } from "../../mcp/__tests__/mcp-test-helpers";

useIsolatedGigradarHome();

const NOW = "2026-12-17T10:00:00.000Z";

async function hold(contactName: string, text: string, receivedAt = NOW): Promise<string> {
  const result = await createOrUpdateCalendarPlaceholder({ channel: "dm", contactName, text, receivedAt }, { now: receivedAt });
  if (result.action !== "created") throw new Error(`expected created, got ${result.action}`);
  return result.placeholder.id;
}

function application(id: string, submittedAt = NOW): string {
  recordScan([{ sourceId: "test", gigs: [{ sourceId: "test", externalId: id, title: "Staff Engineer", company: "Example Robotics", url: `https://jobs.example/${id}` }] }]);
  recordApplication({ gigKey: `test:${id}`, channel: "linkedin-easy-apply", resumeUsed: null, answersUsed: null, confirmation: null, submittedAt });
  return `test:${id}`;
}

describe("readTodayStrip()", () => {
  it("counts today's recorded applications against the configured cap and mode", () => {
    application("1");
    application("2");
    application("3", "2026-12-16T23:59:00.000Z");
    expect(readTodayStrip({ submitPolicy: { default: "auto", dailyCap: 500 } }, NOW)).toMatchObject({ appliedToday: 2, dailyCap: 500, submitMode: "auto" });
  });

  it("says manual on a new install with no config yet (PANT-5048)", () => {
    expect(readTodayStrip({}, NOW)).toEqual({
      appliedToday: 0, dailyCap: 3, submitMode: "manual", nextCallLabel: null, placeholders: [], staleHoldCount: 0,
    });
  });

  it("keeps graduated for an existing config with no policy, as the engine decides", () => {
    expect(readTodayStrip({ profile: { name: "Ada" } }, NOW)).toMatchObject({ dailyCap: 3, submitMode: "graduated" });
  });

  it("never names a past hold, counts it as stale, and the dismiss button's route clears it", async () => {
    await hold("Lydia", "I'll call you at 3pm today.", "2026-11-12T10:00:00.000Z");
    expect(readTodayStrip({}, NOW)).toMatchObject({ nextCallLabel: null, placeholders: [], staleHoldCount: 1 });

    const request = (body: unknown) => POST(new Request("http://localhost/api/calendar-placeholders", { method: "POST", body: JSON.stringify(body) }));
    expect((await request({ action: "delete_all" })).status).toBe(400);
    const response = await request({ action: "dismiss_stale" });
    expect(await response.json()).toEqual({ ok: true, dismissed: { expired: 1, automated: 0 } });
    expect(readTodayStrip({}, NOW).staleHoldCount).toBe(0);
  });
});

describe("nextCall()", () => {
  it("prefers a real event to an earlier unconfirmed hold", async () => {
    const guess = await hold("Dana", "I'll call you at 11am today.");
    expect(nextCall({ now: NOW })).toMatchObject({ label: "Dana (at 11am, unconfirmed)", confirmed: false, source: "placeholder" });

    insertInterviewRound(application("1"), { type: "recruiter", source: "calendar", startsAt: "2026-12-18T15:00:00Z", timeZone: "America/Chicago" });
    expect(nextCall({ now: NOW })).toMatchObject({
      who: "Example Robotics", label: "Example Robotics, recruiter (Fri, Dec 18, 2026, 9:00 AM CST)", startsAt: "2026-12-18T15:00:00.000Z", confirmed: true, source: "interview-round",
    });

    await confirmCalendarPlaceholder(guess, { now: NOW });
    expect(nextCall({ now: NOW })).toMatchObject({ label: "Dana (at 11am)", confirmed: true, source: "placeholder" });
  });

  it("still names an interview when the listing was taken down", () => {
    const gigKey = application("1");
    insertInterviewRound(gigKey, { type: "technical", source: "manual", timeZone: "UTC", startsAt: "2026-12-18T09:00:00Z" });
    application("2"); // a full scan that no longer lists gig 1
    expect(currentStage(getDb(), gigKey)).toBe("expired");
    expect(nextCall({ now: NOW })).toMatchObject({ startsAt: "2026-12-18T09:00:00.000Z", confirmed: true });
  });

  it("skips rounds that are over, decided, or at a rejected application", () => {
    const round = { type: "technical" as const, source: "manual" as const, timeZone: "UTC" };
    const open = application("1");
    insertInterviewRound(open, { ...round, startsAt: "2026-12-17T08:00:00Z" });
    insertInterviewRound(open, { ...round, startsAt: "2026-12-18T08:00:00Z", outcome: "cancelled" });
    const closed = application("2");
    insertInterviewRound(closed, { ...round, startsAt: "2026-12-18T09:00:00Z" });
    setApplicationStage(closed, "rejected", { source: "manual", evidence: "test" } as never);
    expect(nextCall({ now: NOW })).toBeNull();

    insertInterviewRound(open, { ...round, startsAt: "2026-12-17T09:30:00Z" });
    expect(nextCall({ now: NOW })).toMatchObject({ startsAt: "2026-12-17T09:30:00.000Z" });
  });
});
