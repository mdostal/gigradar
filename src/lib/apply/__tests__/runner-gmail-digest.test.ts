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
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { closeDb, getDb, getGig, gigKey, listGigs } from "../../store/index.js";
import { listInboxFollowups } from "../../store/inbox-followups.js";
import { statusSummary } from "../../../mcp/tools/gigs.js";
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

const baseConfig = makeConfig;

describe('runRadar(): kind:"gmail-digest" routing fallback', () => {
  it("fetches real gigs for an id with NO registerSource() call at all, purely via config", async () => {
    setUpFakeGmailAndAnthropic([{ title: "Fractional CTO", url: "https://linkedin.com/jobs/1" }]);

    const result = await runRadar(makeConfig(), { db }, { credential: FAKE_CREDENTIAL });

    expect(result.errors).toEqual([]);
    expect(result.results).toHaveLength(1);
    expect(result.results[0]?.gig.title).toBe("Fractional CTO");
    expect(result.results[0]?.gig.sourceId).toBe("gmail-digest");
  });

  it("drops titles with a configured excluded term and preserves gigs absent from a later digest", async () => {
    const firstUrl = "https://jobs.example.com/cto";
    // Which titles are noise is the owner's setting, not a list in the source.
    const makeConfig = (): Config => {
      const config = baseConfig();
      config.sources[0]!.settings = { ...config.sources[0]!.settings, excludeTitleTerms: ["radiologist", "Sales", "junior"] };
      return config;
    };
    setUpFakeGmailAndAnthropic([
      { title: "Fractional CTO", url: firstUrl },
      { title: "Radiologist", url: "https://jobs.example.com/radiology" },
      { title: "Sales Representative", url: "https://jobs.example.com/sales" },
      { title: "Junior Engineer", url: "https://jobs.example.com/junior" },
      { title: "Wholesale Operations Lead", url: "https://jobs.example.com/wholesale" }, // whole words only: not "sales"
    ]);
    const firstScan = await runRadar(makeConfig(), { db }, { credential: FAKE_CREDENTIAL });
    expect(firstScan.results.map((result) => result.gig.title)).toEqual(["Fractional CTO", "Wholesale Operations Lead"]);

    setUpFakeGmailAndAnthropic([{ title: "VP Engineering", url: "https://jobs.example.com/vp" }]);
    const secondScan = await runRadar(makeConfig(), { db }, { credential: FAKE_CREDENTIAL });
    expect(secondScan.errors).toEqual([]);
    expect(getGig(gigKey("gmail-digest", firstUrl), { db })).toMatchObject({
      status: "new",
      unavailableSince: null,
    });
  });

  it("paginates follow-ups, links a new gig and reconciles confirmation and decline in order", async () => {
    const listings = [
      { title: "Field CTO", company: "Example Studio", url: "https://example.test/jobs/cto" },
      { title: "Platform Lead", company: "Example Labs", url: "https://example.test/jobs/platform" },
      { title: "Engineering Director", company: "Example Works", url: "https://example.test/jobs/eng" },
    ];
    const fixtures = [
      { subject: "Field CTO at Example Studio", body: "Please complete your application on our careers site.", threadId: "action" },
      { subject: "Platform Lead at Example Labs", body: "Thank you for applying.", threadId: "outcome" },
      { subject: "An update", body: "We have decided to move forward with other candidates.", threadId: "outcome" },
      { subject: "Your Engineering Director application at Example Works", body: "We received your application.", threadId: "applied" },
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
      expect(gigs.find((gig) => gig.title === "Engineering Director")).toMatchObject({ status: "applied" });
      const followups = listInboxFollowups(gigs, true, { db });
      expect(followups).toEqual([
        expect.objectContaining({ gigKey: null, subject: "Project invitation" }),
        expect.objectContaining({ title: "Field CTO", action: expect.stringContaining("Complete the application") }),
      ]);
      expect(db.prepare("SELECT COUNT(*) AS count FROM inbox_followups").get()?.count).toBe(fixtures.length);
      expect((await statusSummary()).waitingOnMe).toEqual(followups.map(({ gmailUrl: _gmailUrl, ...item }) => item));
    }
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
