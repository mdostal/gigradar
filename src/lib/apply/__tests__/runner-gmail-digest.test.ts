// Tests for runRadar()'s gmail-digest routing fallback (email-digest-
// ingestion epic, gmail-digest-source story): `getSource(sc.id) ??
// (sc.kind === "custom-llm" ? customLlmSource : sc.kind === "gmail-digest"
// ? gmailDigestSource : undefined)`. Deliberately SEPARATE from
// runner-custom-source.test.ts and gmail-digest-source.test.ts (which
// tests extraction logic in isolation, never through runRadar()) -- this
// file's only job is proving the actual end-to-end wiring: a source id
// with NO hand-written adapter and NO registerSource() call still
// produces real gigs when runRadar() is called, purely via config
// (`kind: "gmail-digest"`). The LLM (via the Vercel AI SDK,
// llm-provider-harness's custom-llm-source-credential-migration story) and
// Gmail's REST API (global.fetch) are both mocked -- no live network, no
// real OAuth token.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { parseHTML } from "linkedom";
import { withBrowserSession } from "../../auth/browser-session.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { closeDb, getDb, gigKey, importApplications, listApplications, listApplyQueue, listGigs, recordApplication, resolveGigKey } from "../../store/index.js";
import { listInboxFollowups, listInboxLeads, listInboxOutcomes, listMailOutcomeHistory, listUnmatchedMailOutcomes, recordInboxMessages } from "../../store/inbox-followups.js";
import { sweepGmailFollowups } from "../../inbox/gmail-sweep.js";
import { listNetworkingOpportunities } from "../../store/networking.js";
import { getGigView, statusSummary } from "../../../mcp/tools/gigs.js";
import type { Config } from "../../types.js";

const { mockGenerateText, mockCreateAnthropic, mockAnthropicModel } = vi.hoisted(() => {
  const mockAnthropicModel = vi.fn((modelId: string) => ({ modelId, provider: "anthropic" }));
  return {
    mockGenerateText: vi.fn(),
    mockCreateAnthropic: vi.fn(() => mockAnthropicModel),
    mockAnthropicModel,
  };
});

vi.mock("ai", async (importOriginal) => {
  const actual = await importOriginal<typeof import("ai")>();
  return { ...actual, generateText: mockGenerateText };
});

vi.mock("@ai-sdk/anthropic", () => ({ createAnthropic: mockCreateAnthropic }));

const getValidAccessTokenMock = vi.fn();
vi.mock("../../auth/oauth2.js", () => ({
  getValidAccessToken: (...args: unknown[]) => getValidAccessTokenMock(...args),
}));

vi.mock("../../auth/browser-session.js", async (load) => ({
  ...await load<typeof import("../../auth/browser-session.js")>(),
  withBrowserSession: vi.fn(),
}));

import { findDuplicateApplication } from "../dedupe.js";
import { runRadar } from "../runner.js";

const FAKE_CREDENTIAL = { kind: "api-key" as const, provider: "anthropic" as const, value: "fake-api-key" };

function base64url(s: string): string {
  return Buffer.from(s, "utf8").toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

type FollowupFixture = { subject: string; body: string; threadId: string; sender?: string };

function setUpFakeGmailAndAnthropic(listings: Array<{ title: string; url: string; company?: string }>, followups: FollowupFixture[] = []) {
  getValidAccessTokenMock.mockResolvedValue("access-token-1");

  const fetchMock = vi.fn(async (url: string | URL) => {
    const u = String(url);
    if (u.endsWith("/profile")) return Response.json({ emailAddress: "owner@example.test" });
    const query = new URL(u).searchParams;
    if (query.get("q")?.startsWith("newer_than:")) {
      const offset = query.has("pageToken") ? 1 : 0;
      const fixtures = offset ? followups.slice(1) : followups.slice(0, 1);
      return Response.json({
        messages: fixtures.map((fixture, index) => ({ id: `followup-${index + offset}`, threadId: fixture.threadId })),
        nextPageToken: offset === 0 && followups.length > 1 ? "next" : undefined,
      });
    }
    const followupMatch = u.match(/\/messages\/followup-(\d+)/);
    if (followupMatch) {
      const index = Number(followupMatch[1]);
      const fixture = followups[index]!;
      return Response.json({
        id: `followup-${index}`,
        threadId: fixture.threadId,
        internalDate: String(1700000000000 + index),
        payload: {
          headers: [
            { name: "Subject", value: fixture.subject },
            { name: "From", value: fixture.sender ?? "jobs@example.test" },
          ],
          mimeType: "text/plain",
          body: { data: base64url(fixture.body) },
        },
      });
    }
    if (u.includes("/messages?")) {
      return { ok: true, status: 200, json: async () => ({ messages: [{ id: "msg-1", threadId: "msg-1" }] }) };
    }
    return {
      ok: true,
      status: 200,
      json: async () => ({ id: "msg-1", payload: { mimeType: "text/html", body: { data: base64url("<html>digest</html>") } } }),
    };
  });
  global.fetch = fetchMock as unknown as typeof fetch;

  mockGenerateText.mockResolvedValue({ output: { listings } });
  return fetchMock;
}

let tmpDir: string;
let dbPath: string;
let db: DatabaseSync;
let originalFetch: typeof fetch;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gigradar-runner-gmail-digest-test-"));
  dbPath = path.join(tmpDir, "gigs.db");
  vi.stubEnv("GIGRADAR_DB_PATH", dbPath);
  db = getDb();
  mockGenerateText.mockReset();
  mockCreateAnthropic.mockClear();
  mockAnthropicModel.mockClear();
  getValidAccessTokenMock.mockReset();
  originalFetch = global.fetch;
});

afterEach(() => {
  closeDb();
  vi.unstubAllEnvs();
  global.fetch = originalFetch;
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

function makeConfig(): Config {
  return {
    profile: { name: "Test User", roles: [], skills: [], timezone: "UTC" },
    groups: [
      { id: "g1", label: "Group 1", needs: { engagementProfiles: [], freshStageOnly: false, remoteOnly: false } },
    ],
    sources: [
      {
        id: "gmail-digest",
        enabled: true,
        kind: "gmail-digest",
        settings: { gmailClientId: "client-id", gmailClientSecret: "client-secret" },
      },
    ],
  };
}

describe('runRadar(): kind:"gmail-digest" routing fallback', () => {
  it("sweeps invented networking notices from a connected Gmail mailbox", async () => {
    const fetchMock = setUpFakeGmailAndAnthropic([], [
      { subject: "Introduction: meet Inez", body: "I'd like to introduce you to Inez.", threadId: "intro-thread", sender: "Ravi Vale <ravi@example.test>" },
      { subject: "Community event invitation", body: "Join the accessibility roundtable.", threadId: "event-thread" },
    ]);
    await expect(sweepGmailFollowups(makeConfig().sources[0]!, new Set(), { db })).resolves.toBe("owner@example.test");
    expect(listNetworkingOpportunities({ db })).toMatchObject([
      { kind: "intro", people: [{ name: "Ravi Vale" }], url: expect.stringContaining("#all/intro-thread") },
      { kind: "event", title: "Community event invitation", url: expect.stringContaining("#all/event-thread") },
    ]);
    const queries = fetchMock.mock.calls.map(([url]) => new URL(url).searchParams.get("q"));
    expect(queries).toContainEqual(expect.stringContaining('"roundtable"'));
  });

  it("lists recruiter requests and outcomes and queues only gated, unique leads across repeated sweeps", async () => {
    const fetchMock = setUpFakeGmailAndAnthropic([], [
      { subject: "Quick question", body: "Could you reply by Thursday?", threadId: "reply-thread", sender: "Sam Recruiter <sam@example.test>" },
      { subject: "Application update", body: "Your application was rejected.", threadId: "outcome-thread" },
      { subject: "New role: Staff Engineer at Acme Inc", body: "Location: Remote\nJob posting: https://jobs.example.test/staff?utm_source=mail", threadId: "lead-thread" },
      { subject: "New role: Staff Engineer at Acme", body: "Location: Remote\nJob posting: https://jobs.example.test/repost", threadId: "duplicate-thread" },
      { subject: "New role: Staff Engineer at Other Corp", body: "Location: Onsite\nJob posting: https://jobs.example.test/onsite", threadId: "filtered-thread" },
      { subject: "New role: CTO at Cold Co", body: "On Monday Recruiter wrote:\nJob posting: https://jobs.example.test/quoted", threadId: "quoted-thread" },
    ]);
    const config = makeConfig();
    config.profile.roles = ["Staff Engineer"];
    config.groups[0]!.needs.remoteOnly = true;
    config.groups[0]!.needs.engagementProfiles = [{
      id: "contract", label: "Contract", types: ["contract"], minRate: 0, highRate: 100,
      maxHours: 40, maxHoursAtHighRate: 40, rateUnit: "hour",
    }];

    const first = await runRadar(config, { db }, { credential: FAKE_CREDENTIAL });
    const second = await runRadar(config, { db }, { credential: FAKE_CREDENTIAL });
    expect(first.errors).toEqual([]);
    expect(second.errors).toEqual([]);
    const leads = listInboxLeads({ db });
    expect(leads.map((lead) => lead.state).sort()).toEqual(["duplicate", "filtered", "queued"]);
    const queued = listApplyQueue({}, { db });
    expect(queued).toHaveLength(1);
    expect(queued[0]?.role).toBe("Staff Engineer");
    expect(first.newlyInsertedKeys).toEqual([queued[0]?.gigKey]);
    expect(second.newlyInsertedKeys).toEqual([]);
    expect(listInboxOutcomes({ db })).toEqual([expect.objectContaining({ outcome: "rejection" })]);
    expect(listInboxFollowups(listGigs({}, { db }), true, { db })).toEqual([
      expect.objectContaining({
        sender: "Sam Recruiter <sam@example.test>",
        receivedAt: new Date(1700000000000).toISOString(),
        gmailUrl: expect.stringContaining("#all/reply-thread"),
      }),
    ]);
    for (const [url, options] of fetchMock.mock.calls as unknown as [string, RequestInit?][]) {
      expect(new URL(url).pathname).toMatch(/\/(?:profile|messages)(?:\/[^/]+)?$/);
      expect(options?.method ?? "GET").toBe("GET");
    }
  });

  it("fetches real gigs for an id with NO registerSource() call at all, purely via config", async () => {
    setUpFakeGmailAndAnthropic([{ title: "Fractional CTO", url: "https://linkedin.com/jobs/1" }]);

    const result = await runRadar(makeConfig(), { db }, { credential: FAKE_CREDENTIAL });

    expect(result.errors).toEqual([]);
    expect(result.results).toHaveLength(1);
    expect(result.results[0]?.gig.title).toBe("Fractional CTO");
    expect(result.results[0]?.gig.sourceId).toBe("gmail-digest");
  });

  it("filters digest noise, preserves prior listings, and recognizes imported applications across sources", async () => {
    const url = "https://jobs.example.test/openings/new";
    const history = [{
      url: "https://old.example.test/openings/42", title: "Fractional CTO", company: "Example Labs",
      channel: "mail", submittedAt: "2026-07-20T09:00:00Z",
    }];
    const imported = importApplications(history, { db })[0]!;
    expect(imported.recorded).toBe(true);
    expect(importApplications(history, { db })[0]?.recorded).toBe(false);

    const fetchMock = setUpFakeGmailAndAnthropic([
      { title: "Fractional CTO", company: "Example Labs Inc", url },
      ...["Radiologist", "Sales Director", "Junior Developer"].map((title, i) =>
        ({ title, url: `https://jobs.example.test/noise/${i}` })),
    ]);
    const config = makeConfig();
    const first = await runRadar(config, { db }, { credential: FAKE_CREDENTIAL });
    expect(first.errors).toEqual([]);
    expect(first.results.map(({ gig }) => gig.title)).toEqual(["Fractional CTO"]);
    const digests = fetchMock.mock.calls.map(([input]) => new URL(input).searchParams.get("q") ?? "");
    for (const sender of ["jobalerts-noreply@linkedin.com", "talenthop.com", "lensa.com", "builtin.com",
      "gofractional", "fractionus", "fractionaljobs.io", "hackajob"]) {
      expect(digests.some((query) => query.includes(`from:${sender}`))).toBe(true);
    }
    const digestKey = gigKey("gmail-digest", url);
    expect(first.newlyInsertedKeys).toEqual([]);
    expect(resolveGigKey(digestKey, { db })).toBe(imported.gigKey);
    expect(findDuplicateApplication({ gigKey: digestKey, company: "Example Labs Inc", role: "Fractional CTO" },
      { db, now: "2026-12-05T00:00:00Z" })?.channel).toBe("mail");

    setUpFakeGmailAndAnthropic([]);
    const second = await runRadar(config, { db }, { credential: FAKE_CREDENTIAL });
    expect(second.errors).toEqual([]);
    expect(listGigs({}, { db })).toMatchObject([{ key: imported.gigKey, url: history[0]!.url, status: "applied" }]);
    expect(resolveGigKey(digestKey, { db })).toBe(imported.gigKey);
  });

  it("reads only matching Gmail threads on the browser fallback without requesting OAuth", async () => {
    const fetchMock = setUpFakeGmailAndAnthropic([{ title: "Fractional CTO", url: "https://jobs.example.test/cto" }]);
    const config = makeConfig();
    config.sources[0]!.settings = { digestAccess: "browser" };
    const { document } = parseHTML(`<main>
      <div class="adn"><span class="gD" email="alerts@talenthop.com"></span><div class="a3s">Fixture opening</div></div>
      <div class="adn"><span class="gD" email="alerts@talenthop.com.example.test"></span><div class="a3s">Ignored mail</div></div>
    </main>`);
    vi.mocked(withBrowserSession).mockImplementationOnce(async (options, callback) => {
      expect(options).toMatchObject({ sourceId: "google", sessionBackend: "portunus" });
      const row = { waitFor: async () => {}, click: async () => {}, or: () => ({ first: () => row }) };
      const page = {
        url: () => options.url,
        getByText: () => ({}),
        getByRole: () => ({
          locator: (selector: string) => ({
            first: () => row, nth: () => row, count: async () => 1,
            evaluateAll: (read: (nodes: Element[]) => unknown) => read([...document.querySelectorAll(selector)]),
          }),
        }),
      };
      return callback(page as unknown as Parameters<typeof callback>[0]);
    });

    const result = await runRadar(config, { db }, { credential: FAKE_CREDENTIAL });
    expect(result.errors).toEqual([]);
    expect(result.results.map(({ gig }) => gig.title)).toEqual(["Fractional CTO"]);
    expect(mockGenerateText).toHaveBeenCalledTimes(1);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(getValidAccessTokenMock).not.toHaveBeenCalled();
  });

  it("paginates follow-ups, links a new gig and reconciles mail outcomes and lists unmatched messages", async () => {
    const listings = [
      { title: "Field CTO", company: "Example Studio", url: "https://example.test/jobs/cto" },
      { title: "Platform Lead", company: "Example Labs", url: "https://example.test/jobs/platform" },
      { title: "Engineering Director", company: "Example Works", url: "https://example.test/jobs/eng" },
    ];
    const fixtures = [
      { subject: "Field CTO at Example Studio", body: "Please complete your application on our careers site.", threadId: "action" },
      { subject: "Platform Lead at Example Labs", body: "Thank you for applying.", threadId: "outcome" },
      { subject: "Platform Lead at Example Labs", body: "We have decided to move forward with other candidates.", threadId: "outcome" },
      { subject: "Your Engineering Director application at Example Works", body: "We received your application.", threadId: "applied" },
      { subject: "Engineering Director at Example Works", body: "Please schedule an interview. Private fixture marker.", threadId: "interview" },
      { subject: "Engineering Director at Example Works", body: "Your application was unsuccessful.", threadId: "unrelated", sender: "jobs@unrelated.test" },
      { subject: "Project invitation", body: "You are invited to review a mission.", threadId: "unlinked" },
      { subject: "Field CTO at Example Studio", body: "Send me your CV.", threadId: "pitch", sender: "Person <random@gmail.com>" },
    ];
    setUpFakeGmailAndAnthropic(listings, fixtures);

    const config = makeConfig();
    const firstSweep = await runRadar(config, { db }, { credential: FAKE_CREDENTIAL });
    expect(firstSweep.errors).toEqual([]);

    for (const result of [
      firstSweep,
      await runRadar({ ...config, sources: [] }, { db }, { inboxSources: config.sources }),
    ]) {
      expect(result.errors).toEqual([]);
      const gigs = listGigs({}, { db });
      expect(gigs.find((gig) => gig.title === "Platform Lead")).toMatchObject({ status: "archived", outcomeReason: "rejected" });
      const director = gigs.find((gig) => gig.title === "Engineering Director")!;
      expect(director.status).toBe("interview");
      expect(listMailOutcomeHistory(director.key, { db })).toEqual([
        expect.objectContaining({ messageId: "followup-3", outcome: "confirmation" }),
        expect.objectContaining({ messageId: "followup-4", outcome: "interview" }),
      ]);
      expect(getGigView(director.key).mailOutcomeHistory).toEqual(listMailOutcomeHistory(director.key, { db }));
      expect(listApplications({ db })).toEqual([
        expect.objectContaining({ gigKey: director.key, channel: "mail" }),
        expect.objectContaining({ channel: "mail", title: "Platform Lead" }),
      ]);
      expect(findDuplicateApplication(
        { gigKey: "other:director", company: "Example Works Inc", role: "Engineering Director" },
        { db, now: "2023-11-15T00:00:00.000Z" },
      )).toMatchObject({ channel: "mail" });
      expect(listUnmatchedMailOutcomes({ db })).toEqual([
        expect.objectContaining({ outcome: "rejection", senderDomain: "unrelated.test" }),
      ]);
      expect(JSON.stringify(db.prepare("SELECT * FROM inbox_followups").all())).not.toContain("Private fixture marker");
      const followups = listInboxFollowups(gigs, true, { db });
      expect(followups).toEqual([
        expect.objectContaining({ gigKey: null, subject: "Project invitation" }),
        expect.objectContaining({ title: "Engineering Director", action: expect.stringContaining("interview") }),
        expect.objectContaining({ title: "Field CTO", action: expect.stringContaining("Complete the application") }),
      ]);
      expect(db.prepare("SELECT COUNT(*) AS count FROM inbox_followups").get()?.count).toBe(fixtures.length);
      expect((await statusSummary()).waitingOnMe).toEqual(followups.map(({ gmailUrl: _gmailUrl, ...item }) => item));
    }
  });

  it("preserves existing submission evidence and the latest decision when old mail arrives", async () => {
    setUpFakeGmailAndAnthropic([{ title: "Tech Lead", company: "Example Labs", url: "https://example.test/jobs/1" }]);
    await runRadar(makeConfig(), { db }, { credential: FAKE_CREDENTIAL });
    const [gig] = listGigs({}, { db });
    recordApplication({
      gigKey: gig!.key, channel: "manual", resumeUsed: null, answersUsed: null,
      confirmation: "Prior evidence", submittedAt: "2023-11-14T00:00:00Z",
    }, { db });

    const base = { threadId: "application", sender: "jobs@example.test", subject: "Tech Lead at Example Labs" };
    recordInboxMessages("owner@example.test", [{
      ...base, id: "newer", receivedAt: 1700000000002, body: "Your application was unsuccessful.",
    }], { db });
    recordInboxMessages("owner@example.test", [
      { ...base, id: "older", receivedAt: 1700000000001, body: "Please book an interview." },
      { ...base, id: "confirmation", receivedAt: 1700000000000, body: "We received your application." },
    ], { db });
    expect(listGigs({}, { db })[0]).toMatchObject({ status: "archived", outcomeReason: "rejected" });
    expect(listApplications({ db })).toEqual([expect.objectContaining({
      channel: "manual", confirmation: "Prior evidence", submittedAt: "2023-11-14T00:00:00.000Z",
    })]);
    expect(listMailOutcomeHistory(gig!.key, { db }).map((event) => event.messageId)).toEqual(["confirmation", "older", "newer"]);
  });

  it("does not access a disabled Gmail connection", async () => {
    const config = makeConfig();
    await runRadar({ ...config, sources: config.sources.map((source) => ({ ...source, enabled: false })) }, { db });
    expect(getValidAccessTokenMock).not.toHaveBeenCalled();
    expect(listUnmatchedMailOutcomes({ db })).toEqual([]);
  });

  it("reports a per-source error (never a thrown exception out of runRadar itself) when the token is invalid/missing", async () => {
    getValidAccessTokenMock.mockRejectedValue(new Error("gigradar oauth2: no gmail connection found for source \"gmail-digest\""));

    const result = await runRadar(makeConfig(), { db }, { credential: FAKE_CREDENTIAL });

    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]?.sourceId).toBe("gmail-digest");
    expect(result.errors[0]?.message).toContain("no gmail connection found");
  });

  it("a plain (non-gmail-digest) source id with no registerSource() entry and no kind still reports 'no such registered source'", async () => {
    const config: Config = {
      ...makeConfig(),
      sources: [{ id: "totally-unregistered", enabled: true, settings: {} }],
    };

    const result = await runRadar(config, { db }, {});

    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]?.message).toBe("no such registered source");
  });
});
