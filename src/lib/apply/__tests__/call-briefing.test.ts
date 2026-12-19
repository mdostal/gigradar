import { describe, expect, it, vi } from "vitest";
import {
  buildGoogleCalendarPrepUrl,
  buildPrivatePrepIcs,
  formatCallBriefing,
  mergeCalendarBriefingDescription,
  patchGoogleCalendarEventDescription,
  sendSelfCallBriefingEmail,
  type CallBriefingInput,
} from "../call-briefing.js";
import { interviewNotes } from "../interview-notes.js";
import type { ContentItem } from "../../content/schema.js";
import type { SourceConfig } from "../../types.js";

vi.mock("../../auth/oauth2.js", () => ({
  loadTokenSet: vi.fn(async () => ({
    accessToken: "tok",
    scope: "https://www.googleapis.com/auth/gmail.send https://www.googleapis.com/auth/userinfo.email",
  })),
  getValidAccessToken: vi.fn(async () => "valid-gmail-token"),
}));

vi.mock("../../auth/oauth-credentials.js", () => ({
  resolveOAuthClientCredentials: vi.fn(() => ({ clientId: "cid", clientSecret: "csec" })),
}));

const item = (text: string): ContentItem => ({
  text,
  id: text,
  title: "Architecture",
  kind: "note",
  source: "library",
  date: "2026-01-01",
  hash: "",
  useFor: "evidence",
  tags: [],
  enabled: true,
  neverQuote: false,
});

function sampleInput(): CallBriefingInput {
  const notes = interviewNotes({
    gig: { title: "Founding CTO", company: "Acme Labs", rate: { min: 220, max: 260, unit: "hour" } },
    type: "hiring-manager",
    prep: { questionsToAsk: ["What is the biggest bottleneck in Q1?"] },
    people: [{ name: "Sam Rivera", title: "CEO", email: "sam@acme.example" }],
    content: [item("Cut API p95 latency by 72% across 14 services.")],
    answers: [],
    terms: { hourlyFloor: 141, annualFloor: 200000, hourlyAsk: 240, availableWeeklyHours: 20 },
  });
  return {
    gigKey: "wellfound:1234",
    roundId: 7,
    title: "Founding CTO",
    company: "Acme Labs",
    type: "hiring-manager",
    startsAt: "2026-12-10T16:00:00.000Z",
    endsAt: "2026-12-10T16:30:00.000Z",
    timeZone: "America/Chicago",
    meetingLink: "https://meet.google.com/abc-defg-hij",
    gigUrl: "https://wellfound.com/jobs/1234",
    people: [{ name: "Sam Rivera", title: "CEO", email: "sam@acme.example" }],
    notes,
    baseUrl: "http://127.0.0.1:3015",
  };
}

describe("call-briefing", () => {
  it("formats openers, cheatsheet, and clickable notes/pre-work links without private floors", () => {
    const text = formatCallBriefing(sampleInput());
    expect(text).toContain("Acme Labs — Founding CTO");
    expect(text).toContain("Cheatsheet & Notes: http://127.0.0.1:3015/gigs/wellfound%3A1234/interview/notes/7");
    expect(text).toContain("Round Workspace & Pre-Work: http://127.0.0.1:3015/gigs/wellfound%3A1234/interview#round-7");
    expect(text).toContain("CALL OPENERS");
    expect(text).toContain("Sam");
    expect(text).toContain("Cut API p95 latency by 72%");
    expect(text).toContain("What is the biggest bottleneck in Q1?");
    expect(text).not.toContain("141");
  });

  it("builds a private Google Calendar prep URL with time window, details, and zero guests", () => {
    const url = new URL(buildGoogleCalendarPrepUrl(sampleInput()));
    expect(url.origin).toBe("https://calendar.google.com");
    expect(url.searchParams.get("action")).toBe("TEMPLATE");
    expect(url.searchParams.get("text")).toContain("[Prep] Acme Labs — Founding CTO");
    expect(url.searchParams.get("dates")).toBe("20261210T160000Z/20261210T163000Z");
    expect(url.searchParams.get("location")).toBe("https://meet.google.com/abc-defg-hij");
    expect(url.searchParams.get("details")).toContain("CALL OPENERS");
    expect(url.searchParams.get("add")).toBeNull();
  });

  it("builds a private RFC 5545 .ics file with no ATTENDEE lines", () => {
    const ics = buildPrivatePrepIcs(sampleInput(), new Date("2026-12-07T18:00:00.000Z"));
    expect(ics).toContain("BEGIN:VCALENDAR");
    expect(ics).toContain("BEGIN:VEVENT");
    expect(ics).toContain("CLASS:PRIVATE");
    expect(ics).toContain("DTSTART:20261210T160000Z");
    expect(ics).toContain("DTEND:20261210T163000Z");
    expect(ics).not.toContain("ATTENDEE");
    expect(ics).toContain("DESCRIPTION:");
  });

  it("merges and idempotently replaces calendar briefing blocks", () => {
    const existing = "Join via Meet: https://meet.google.com/abc-defg-hij";
    const first = mergeCalendarBriefingDescription(existing, "Opener v1");
    expect(first).toContain(existing);
    expect(first).toContain("Opener v1");

    const second = mergeCalendarBriefingDescription(first, "Opener v2");
    expect(second).toContain(existing);
    expect(second).toContain("Opener v2");
    expect(second).not.toContain("Opener v1");
  });

  it("patches a Google Calendar event description with sendUpdates=none", async () => {
    const calls: Array<{ url: string; method: string; body?: string }> = [];
    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      calls.push({ url, method: init?.method ?? "GET", body: typeof init?.body === "string" ? init.body : undefined });
      if ((init?.method ?? "GET") === "GET") {
        return new Response(JSON.stringify({ id: "evt-42", description: "Original invite note" }), { status: 200 });
      }
      return new Response(JSON.stringify({ id: "evt-42", htmlLink: "https://calendar.google.com/event?eid=42" }), { status: 200 });
    });

    const result = await patchGoogleCalendarEventDescription({
      accessToken: "cal-token",
      calendarId: "primary",
      eventId: "evt-42",
      briefingText: "CALL OPENERS\n- Open: Hi Sam",
      fetchImpl: fetchMock as typeof fetch,
    });

    expect(result).toEqual({ eventId: "evt-42", htmlLink: "https://calendar.google.com/event?eid=42" });
    expect(calls[1]?.method).toBe("PATCH");
    expect(calls[1]?.url).toContain("sendUpdates=none");
    expect(calls[1]?.body).toContain("Original invite note");
    expect(calls[1]?.body).toContain("CALL OPENERS");
  });

  it("refuses a damaged briefing before the send request", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(Response.json({ email: "owner@example.com", verified_email: true }));
    await expect(sendSelfCallBriefingEmail({
      source: { id: "gmail-main", kind: "gmail-digest", enabled: true },
      briefing: { ...sampleInput(), title: "Role â€” details" }, fetchImpl,
    })).rejects.toThrow("mojibake");
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("emails the call cheatsheet strictly to the verified operator mailbox", async () => {
    const sentPayloads: string[] = [];
    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("userinfo")) {
        return new Response(JSON.stringify({ email: "owner@example.com", verified_email: true }), { status: 200 });
      }
      const parsed = JSON.parse(String(init?.body)) as { raw: string };
      sentPayloads.push(Buffer.from(parsed.raw, "base64url").toString("utf8"));
      return new Response(JSON.stringify({ id: "msg-99" }), { status: 200 });
    });

    const source: SourceConfig = { id: "gmail-main", kind: "gmail-digest", enabled: true };
    const res = await sendSelfCallBriefingEmail({
      source,
      briefing: sampleInput(),
      fetchImpl: fetchMock as typeof fetch,
    });

    expect(res).toEqual({ deliveredTo: "owner@example.com", messageId: "msg-99" });
    expect(sentPayloads[0]).toContain("From: owner@example.com");
    expect(sentPayloads[0]).toContain("To: owner@example.com");
    expect(sentPayloads[0]).not.toContain("sam@acme.example");
  });
});
