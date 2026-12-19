// Tests for src/lib/sources/gmail-digest-source.ts (email-digest-ingestion
// epic, gmail-digest-source story; migrated to the Vercel AI SDK by
// llm-provider-harness's custom-llm-source-credential-migration story).
// Covers:
//   1. fetch() with a mocked Gmail API (2 emails, one with 3 listings, one
//      with 1) returns 4 Gig objects total, each with a real url/externalId
//      sourced from the mocked model's structured output.
//   2. A listing with no discoverable real URL is dropped, never assigned
//      a fabricated one.
//   3. digestSenders defaults to a real sender list when unset, and a
//      user-supplied list overrides it entirely.
//   4. A getValidAccessToken() failure throws a specific error.
//   5. runner.ts routes kind:"gmail-digest" to gmailDigestSource.
// The LLM and Gmail's REST API (global.fetch) are both mocked -- no real
// network, no real OAuth token.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SourceConfig } from "../../types.js";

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

const sessionBackendFromMock = vi.fn();
vi.mock("../../auth/session-backend.js", () => ({
  sessionBackendFrom: (...args: unknown[]) => sessionBackendFromMock(...args),
}));

import { gmailDigestSource } from "../gmail-digest-source.js";

import { listApplications, recordApplication } from "../../store/applications.js";
import { closeDb } from "../../store/db.js";
import { recordScan } from "../../store/gigs.js";
import { getMailboxCursor, saveMailboxCursor } from "../../store/mailbox-runs.js";
import { PartialSourceFetchError } from "../source.js";

const BASE_CFG: SourceConfig = {
  id: "gmail-digest",
  enabled: true,
  kind: "gmail-digest",
  settings: { gmailClientId: "client-id", gmailClientSecret: "client-secret" },
};
const PROFILE = { name: "t", roles: [], skills: [], timezone: "UTC" };
const FAKE_CREDENTIAL = { kind: "api-key" as const, provider: "anthropic" as const, value: "sk-ant-fake" };

let originalFetch: typeof fetch;
let dataHome: string;

beforeEach(() => {
  dataHome = fs.mkdtempSync(path.join(os.tmpdir(), "gigradar-confirmation-test-"));
  vi.stubEnv("XDG_DATA_HOME", dataHome);
  mockGenerateText.mockReset();
  mockCreateAnthropic.mockClear();
  mockAnthropicModel.mockClear();
  getValidAccessTokenMock.mockReset().mockResolvedValue("access-token-1");
  sessionBackendFromMock.mockReset().mockReturnValue("local");
  originalFetch = global.fetch;
});

afterEach(() => {
  global.fetch = originalFetch;
  closeDb();
  vi.unstubAllEnvs();
  fs.rmSync(dataHome, { recursive: true, force: true });
});

function base64url(s: string): string {
  return Buffer.from(s, "utf8").toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function mockGmailAndAnthropic(messageIds: string[], listingsPerMessage: Record<string, Array<{ title: string; url: string }>>) {
  const fetchMock = vi.fn(async (url: string | URL) => {
    const u = String(url);
    if (u.includes("/messages?")) {
      return { ok: true, status: 200, json: async () => ({ messages: messageIds.map((id) => ({ id, threadId: id })) }) };
    }
    const match = u.match(/\/messages\/([^/?]+)/);
    const id = match?.[1] ?? "";
    return {
      ok: true,
      status: 200,
      json: async () => ({
        id,
        payload: { mimeType: "text/html", body: { data: base64url(`<html>digest for ${id}</html>`) } },
      }),
    };
  });
  global.fetch = fetchMock as unknown as typeof fetch;

  mockGenerateText.mockImplementation(async (params: { prompt?: string }) => {
    const idMatch = params.prompt?.match(/digest for ([\w-]+)/);
    const id = idMatch?.[1] ?? "";
    return { output: { listings: listingsPerMessage[id] ?? [] } };
  });

  return fetchMock;
}

describe("fetch(): multi-email, multi-listing extraction", () => {
  it("returns 4 Gig objects total from 2 emails (3 listings + 1 listing), each with a real url/externalId", async () => {
    mockGmailAndAnthropic(
      ["msg-1", "msg-2"],
      {
        "msg-1": [
          { title: "Fractional CTO", url: "https://linkedin.com/jobs/1" },
          { title: "Principal Engineer", url: "https://linkedin.com/jobs/2" },
          { title: "Staff Architect", url: "https://linkedin.com/jobs/3" },
        ],
        "msg-2": [{ title: "VP Engineering", url: "https://indeed.com/jobs/9" }],
      },
    );

    const gigs = await gmailDigestSource.fetch(BASE_CFG, PROFILE, FAKE_CREDENTIAL);

    expect(gigs).toHaveLength(4);
    expect(gigs.map((g) => g.url)).toEqual([
      "https://linkedin.com/jobs/1",
      "https://linkedin.com/jobs/2",
      "https://linkedin.com/jobs/3",
      "https://indeed.com/jobs/9",
    ]);
    expect(gigs.every((g) => g.externalId === g.url)).toBe(true);
    expect(gigs.every((g) => g.sourceId === "gmail-digest")).toBe(true);
  });

  it("drops a listing with no url rather than fabricating one", async () => {
    mockGmailAndAnthropic(["msg-1"], {
      "msg-1": [
        { title: "Has a URL", url: "https://linkedin.com/jobs/1" },
        // @ts-expect-error -- deliberately missing url, simulating a listing the LLM couldn't find a real link for
        { title: "No URL found" },
      ],
    });

    const gigs = await gmailDigestSource.fetch(BASE_CFG, PROFILE, FAKE_CREDENTIAL);

    expect(gigs).toHaveLength(1);
    expect(gigs[0]!.title).toBe("Has a URL");
  });

  it("throws without ever calling Anthropic when no BYOK apiKey is provided", async () => {
    mockGmailAndAnthropic(["msg-1"], { "msg-1": [] });

    await expect(gmailDigestSource.fetch(BASE_CFG, PROFILE)).rejects.toThrow(/needs an LLM credential/);
    expect(mockGenerateText).not.toHaveBeenCalled();
  });
});

describe("fetch(): bounded, incremental digest reads (#463)", () => {
  const listing = (n: number) => [{ title: `Role ${n}`, url: `https://jobs.example/${n}` }];
  const digestWindow = (fetchMock: ReturnType<typeof vi.fn>) =>
    fetchMock.mock.calls.map(([url]) => new URL(String(url)).searchParams.get("q")).find((q) => q?.startsWith("(from:"));

  it("asks for the last 3 days, or since the last complete pass after a gap, per source", async () => {
    const first = mockGmailAndAnthropic([], {});
    await gmailDigestSource.fetch(BASE_CFG, PROFILE, FAKE_CREDENTIAL);
    expect(digestWindow(first)).toMatch(/\) newer_than:3d$/);
    expect(getMailboxCursor("gmail-digest", "digest")).toBeDefined();

    saveMailboxCursor("gmail-digest", "digest", { readThrough: new Date(Date.now() - 8.5 * 86_400_000).toISOString() });
    const afterGap = mockGmailAndAnthropic([], {});
    await gmailDigestSource.fetch(BASE_CFG, PROFILE, FAKE_CREDENTIAL);
    expect(digestWindow(afterGap)).toMatch(/\) newer_than:10d$/);

    const other = mockGmailAndAnthropic([], {});
    await gmailDigestSource.fetch({ ...BASE_CFG, id: "gmail-other" }, PROFILE, FAKE_CREDENTIAL);
    expect(digestWindow(other)).toMatch(/\) newer_than:3d$/);
  });

  it("reads and extracts each email once, and gives the same listings on the next scan", async () => {
    mockGmailAndAnthropic(["msg-1", "msg-2"], { "msg-1": listing(1), "msg-2": listing(2) });
    const first = await gmailDigestSource.fetch(BASE_CFG, PROFILE, FAKE_CREDENTIAL);
    const again = mockGmailAndAnthropic(["msg-3", "msg-1", "msg-2"], { "msg-3": listing(3) });
    mockGenerateText.mockClear();
    const second = await gmailDigestSource.fetch(BASE_CFG, PROFILE, FAKE_CREDENTIAL);
    expect(first.map((g) => g.title)).toEqual(["Role 1", "Role 2"]);
    expect(second.map((g) => g.title)).toEqual(["Role 3", "Role 1", "Role 2"]);
    expect(mockGenerateText).toHaveBeenCalledTimes(1);
    expect(again.mock.calls.filter(([url]) => /\/messages\/msg-/.test(String(url)))).toHaveLength(1);
  });

  it("works on at most three emails at once", async () => {
    const ids = Array.from({ length: 10 }, (_, i) => `msg-${i}`);
    mockGmailAndAnthropic(ids, {});
    let inFlight = 0;
    let peak = 0;
    mockGenerateText.mockImplementation(async () => {
      peak = Math.max(peak, ++inFlight);
      await new Promise((resolve) => setTimeout(resolve, 5));
      inFlight--;
      return { output: { listings: [] } };
    });
    await gmailDigestSource.fetch(BASE_CFG, PROFILE, FAKE_CREDENTIAL);
    expect(mockGenerateText).toHaveBeenCalledTimes(10);
    expect(peak).toBe(3);
  });

  it("hands over what it read when an email fails, and picks up the rest next time", async () => {
    mockGmailAndAnthropic(["msg-1", "msg-2"], {});
    mockGenerateText.mockImplementation(async ({ prompt }: { prompt: string }) => {
      if (prompt.includes("digest for msg-2")) throw new Error("model unavailable");
      return { output: { listings: listing(1) } };
    });
    const error = await gmailDigestSource.fetch(BASE_CFG, PROFILE, FAKE_CREDENTIAL).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(PartialSourceFetchError);
    expect(error).toMatchObject({ message: expect.stringMatching(/read 1 of 2 digest emails.*model unavailable/) });
    expect((error as PartialSourceFetchError).gigs.map((g) => g.title)).toEqual(["Role 1"]);
    expect(getMailboxCursor("gmail-digest", "digest")).toBeUndefined();

    mockGmailAndAnthropic(["msg-1", "msg-2"], { "msg-2": listing(2) });
    await expect(gmailDigestSource.fetch(BASE_CFG, PROFILE, FAKE_CREDENTIAL)).resolves.toHaveLength(2);
  });

  it("reads the emails after one the model cannot extract", async () => {
    const ids = Array.from({ length: 8 }, (_, i) => `msg-${i}`);
    mockGmailAndAnthropic(ids, {});
    mockGenerateText.mockImplementation(async ({ prompt }: { prompt: string }) => {
      if (prompt.includes("digest for msg-0")) throw new Error("no structured result");
      return { output: { listings: [] } };
    });
    await expect(gmailDigestSource.fetch(BASE_CFG, PROFILE, FAKE_CREDENTIAL)).rejects.toThrow(/read 7 of 8 digest emails.*no structured result/);
    expect(mockGenerateText).toHaveBeenCalledTimes(8);
  });

  it("stops itself before the runner's 60s deadline, keeping what it read", async () => {
    mockGmailAndAnthropic(["msg-1", "msg-2"], {});
    const timeouts: { ms: number; controller: AbortController }[] = [];
    const timeoutSpy = vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
      const controller = new AbortController();
      timeouts.push({ ms, controller });
      return controller.signal;
    });
    mockGenerateText.mockImplementation(({ prompt }: { prompt: string }) => prompt.includes("digest for msg-1")
      ? Promise.resolve({ output: { listings: listing(1) } })
      : new Promise(() => setTimeout(() => timeouts[0]!.controller.abort(new Error("out of time")), 20)));
    await expect(gmailDigestSource.fetch(BASE_CFG, PROFILE, FAKE_CREDENTIAL)).rejects.toThrow(/read 1 of 2 digest emails.*out of time/);
    expect(timeouts[0]!.ms).toBeLessThan(60_000);
    timeoutSpy.mockRestore();
  });

  it("still reads the digests when the confirmation-email pass fails", async () => {
    recordScan([{ sourceId: "linkedin", gigs: [{ sourceId: "linkedin", externalId: "1", title: "Engineer", url: "https://www.linkedin.com/jobs/view/1" }] }]);
    recordApplication({ gigKey: "linkedin:1", channel: "browser", resumeUsed: null, answersUsed: null, confirmation: null });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const fetchMock = mockGmailAndAnthropic(["msg-1"], { "msg-1": listing(1) });
    const plain = fetchMock.getMockImplementation()!;
    let confirmationReads = 0;
    fetchMock.mockImplementation(async (url: string | URL) => {
      if (new URL(String(url)).searchParams.get("q")?.startsWith("newer_than:")) {
        confirmationReads += 1;
        throw new Error("slow");
      }
      return plain(url);
    });
    await expect(gmailDigestSource.fetch(BASE_CFG, PROFILE, FAKE_CREDENTIAL)).resolves.toHaveLength(1);
    expect(confirmationReads).toBe(1);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("confirmation emails"));
    warn.mockRestore();
  });
});

describe("digestSenders", () => {
  it("defaults to a real sender list (query includes linkedin/indeed/ziprecruiter) when settings.digestSenders is unset", async () => {
    const fetchMock = mockGmailAndAnthropic([], {});
    await gmailDigestSource.fetch(BASE_CFG, PROFILE, FAKE_CREDENTIAL);

    const listUrl = String(fetchMock.mock.calls[0]![0]);
    const query = decodeURIComponent(listUrl);
    expect(query).toContain("linkedin.com");
    expect(query).toContain("indeed.com");
    expect(query).toContain("ziprecruiter.com");
  });

  it("a user-supplied digestSenders list REPLACES the default entirely, not merges", async () => {
    const cfg: SourceConfig = { ...BASE_CFG, settings: { ...BASE_CFG.settings, digestSenders: ["alerts@monster.com"] } };
    const fetchMock = mockGmailAndAnthropic([], {});
    await gmailDigestSource.fetch(cfg, PROFILE, FAKE_CREDENTIAL);

    const listUrl = String(fetchMock.mock.calls[0]![0]);
    const query = decodeURIComponent(listUrl);
    expect(query).toContain("monster.com");
    expect(query).not.toContain("linkedin.com");
  });
});

describe("credential/token failures", () => {
  it("propagates a getValidAccessToken() failure with a specific error, without ever calling the Gmail API", async () => {
    getValidAccessTokenMock.mockRejectedValue(new Error("gigradar oauth2: no gmail connection found"));
    const fetchMock = vi.fn();
    global.fetch = fetchMock as unknown as typeof fetch;

    await expect(gmailDigestSource.fetch(BASE_CFG, PROFILE, FAKE_CREDENTIAL)).rejects.toThrow(/no gmail connection found/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("throws a specific error when the source has no Gmail client id/secret configured", async () => {
    const cfg: SourceConfig = { id: "gmail-digest", enabled: true, kind: "gmail-digest", settings: {} };
    await expect(gmailDigestSource.fetch(cfg, PROFILE, FAKE_CREDENTIAL)).rejects.toThrow(/no Gmail OAuth client id\/secret configured/);
  });
});


it("links a confirmation to a sent application once and ignores unrelated or ambiguous mail", async () => {
  const jobUrl = "https://www.linkedin.com/jobs/view/123";
  const otherJobUrl = "https://www.linkedin.com/jobs/view/456";
  recordScan([{ sourceId: "linkedin", gigs: [
    { sourceId: "linkedin", externalId: "123", title: "Engineer", url: jobUrl },
    { sourceId: "linkedin", externalId: "456", title: "Manager", url: otherJobUrl },
  ] }]);
  for (const id of ["123", "456"]) {
    recordApplication({
      gigKey: `linkedin:${id}`, channel: "browser", resumeUsed: null, answersUsed: null, confirmation: null,
      submittedAt: new Date(Date.now() - 60_000).toISOString(),
    });
  }

  const messages = {
    confirmed: { subject: "Your application was submitted", body: "https://www.linkedin.com/jobs/view/engineer-123/?trk=email" },
    rejection: { subject: "An update on your application", body: otherJobUrl },
    ambiguous: { subject: "Thank you for applying", body: `${jobUrl} ${otherJobUrl}` },
    unrelated: { subject: "Application received", body: "https://www.linkedin.com/jobs/view/999" },
  };
  global.fetch = vi.fn(async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    if (url.pathname.endsWith("/messages")) {
      const query = url.searchParams.get("q") ?? "";
      return Response.json({ messages: query.startsWith("newer_than:") ? Object.keys(messages).map((id) => ({ id })) : [] });
    }
    const id = url.pathname.split("/").at(-1) as keyof typeof messages;
    const message = messages[id];
    return Response.json({
      id,
      internalDate: String(Date.now()),
      payload: {
        mimeType: "text/plain",
        headers: [{ name: "Subject", value: message.subject }],
        body: { data: base64url(message.body) },
      },
    });
  });

  await gmailDigestSource.fetch(BASE_CFG, PROFILE, FAKE_CREDENTIAL);
  await gmailDigestSource.fetch(BASE_CFG, PROFILE, FAKE_CREDENTIAL);
  const records = listApplications();
  expect(records.find((record) => record.gigKey === "linkedin:123")?.emails).toEqual([
    expect.objectContaining({ subject: messages.confirmed.subject }),
  ]);
  expect(records.find((record) => record.gigKey === "linkedin:456")?.emails).toEqual([]);
  expect(mockGenerateText).not.toHaveBeenCalled();
});

describe("fetch(): Ladders alert emails (PANT-1960)", () => {
  it("parses a Ladders alert with the deterministic parser, never the LLM, keyed by the canonical Ladders job URL", async () => {
    const ladders = fs.readFileSync(path.join(path.dirname(new URL(import.meta.url).pathname), "fixtures", "ladders-email-new-match.html"), "utf8");
    global.fetch = vi.fn(async (url: string | URL) => {
      const u = String(url);
      if (u.includes("/messages?")) return { ok: true, status: 200, json: async () => ({ messages: [{ id: "lad-1", threadId: "lad-1" }] }) };
      return { ok: true, status: 200, json: async () => ({ id: "lad-1", payload: { mimeType: "text/html", body: { data: base64url(ladders) } } }) };
    }) as unknown as typeof fetch;

    const gigs = await gmailDigestSource.fetch(
      { ...BASE_CFG, settings: { ...BASE_CFG.settings, excludeTitleTerms: ["cio"] } },
      PROFILE,
      FAKE_CREDENTIAL,
    );

    expect(mockGenerateText).not.toHaveBeenCalled();
    expect(gigs.map((g) => [g.sourceId, g.title, g.url])).toEqual([
      ["gmail-digest", "Director of Platform Engineering", "https://www.theladders.com/job/director-platform-initech-remote_7770001"],
    ]);
  });
});
