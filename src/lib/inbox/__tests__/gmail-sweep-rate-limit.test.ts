// #454, #463: a Gmail sweep reads a bounded window since the mailbox's last
// complete read, spends what is left of its time on older mail, skips
// messages read in the last day, and retries Gmail's rate-limit answers.
// Gmail's REST API is mocked; no live network.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { closeDb, getDb } from "../../store/index.js";
import { getMailboxCursor, mailWindowDays, saveMailboxCursor } from "../../store/mailbox-runs.js";
import { GmailApiError, gmailApiFetch, gmailApiPost, gmailErrorReason } from "../../sources/gmail-digest-source.js";
import type { SourceConfig } from "../../types.js";

const getValidAccessTokenMock = vi.fn();
vi.mock("../../auth/oauth2.js", () => ({
  getValidAccessToken: (...args: unknown[]) => getValidAccessTokenMock(...args),
}));

import { gmailHistoryDays, sweepGmailFollowups } from "../gmail-sweep.js";

const DAY = 86_400_000;
const NOW = Date.parse("2026-12-16T12:00:00Z");
const SOURCE: SourceConfig = {
  id: "gmail-me",
  enabled: true,
  kind: "gmail-digest",
  settings: { gmailClientId: "client-id", gmailClientSecret: "client-secret" },
};

let tmpDir: string;
let db: DatabaseSync;
let originalFetch: typeof fetch;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gigradar-gmail-sweep-rate-limit-"));
  vi.stubEnv("GIGRADAR_DB_PATH", path.join(tmpDir, "gigs.db"));
  db = getDb();
  getValidAccessTokenMock.mockReset().mockResolvedValue("access-token-1");
  originalFetch = global.fetch;
});

afterEach(() => {
  closeDb();
  vi.unstubAllEnvs();
  global.fetch = originalFetch;
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

function addApplication(submittedAt: string): void {
  db.exec("PRAGMA foreign_keys = OFF");
  db.prepare("INSERT INTO applications (gig_key, channel, submitted_at) VALUES (?, 'manual', ?)").run(`app-${submittedAt}`, submittedAt);
  db.exec("PRAGMA foreign_keys = ON");
}

const MAILBOX = "owner@example.test";
const iso = (ms: number) => new Date(ms).toISOString();

describe("mailWindowDays()", () => {
  it("is 3 days for an account never read, or read recently", () => {
    expect(mailWindowDays(undefined, NOW)).toBe(3);
    expect(mailWindowDays({ readThrough: iso(NOW - 15 * 60_000) }, NOW)).toBe(3);
  });

  it("covers the gap since the last complete read, at most 30 days", () => {
    expect(mailWindowDays({ readThrough: iso(NOW - 20 * DAY) }, NOW)).toBe(21);
    expect(mailWindowDays({ readThrough: iso(NOW - 90 * DAY) }, NOW)).toBe(30);
  });
});

describe("gmailHistoryDays()", () => {
  it("reaches the oldest application, and at least 120 days", () => {
    expect(gmailHistoryDays({ db, now: NOW })).toBe(120);
    addApplication(iso(NOW - 280 * DAY));
    expect(gmailHistoryDays({ db, now: NOW })).toBe(281);
  });
});

/** `undated`: messages the sweep cannot read (no date), so they are never linked and only the seen-id cache stops a re-fetch. */
function fakeGmail(ids: string[], { undated = false } = {}) {
  const fetchMock = vi.fn(async (url: string | URL) => {
    const u = String(url);
    if (u.endsWith("/profile")) return Response.json({ emailAddress: "owner@example.test" });
    const parsed = new URL(u);
    if (parsed.searchParams.get("q")?.startsWith("newer_than:")) {
      return Response.json({ messages: ids.map((id) => ({ id, threadId: `t-${id}` })) });
    }
    const id = decodeURIComponent(parsed.pathname.split("/").at(-1)!);
    return Response.json({
      id,
      threadId: `t-${id}`,
      internalDate: undated ? undefined : String(NOW - DAY),
      payload: {
        headers: [{ name: "Subject", value: "Weekly newsletter" }, { name: "From", value: "news@example.test" }],
        mimeType: "text/plain",
        body: { data: Buffer.from("Nothing about a role.").toString("base64url") },
      },
    });
  });
  global.fetch = fetchMock as unknown as typeof fetch;
  return fetchMock;
}

const messageReads = (fetchMock: ReturnType<typeof vi.fn>) =>
  fetchMock.mock.calls.map(([url]) => String(url)).filter((u) => /\/messages\/[^/?]+\?format=full/.test(u));
/** The window of each list request, in order. */
const windows = (fetchMock: ReturnType<typeof vi.fn>) =>
  fetchMock.mock.calls.flatMap(([url]) => /^newer_than:(\d+)d /.exec(new URL(String(url)).searchParams.get("q") ?? "")?.[1] ?? []).map(Number);

describe("sweepGmailFollowups() (#454, #463)", () => {
  it("reads new mail first, then the history once, then only new mail", async () => {
    addApplication(iso(NOW - 280 * DAY));
    const first = fakeGmail([]);
    await sweepGmailFollowups(SOURCE, new Set(), { db, now: NOW });
    expect(windows(first)).toEqual([3, 281]);
    expect(getMailboxCursor(MAILBOX, "followups", { db })).toEqual({ readThrough: iso(NOW), historyReadAt: iso(NOW) });

    const recurring = fakeGmail([]);
    await sweepGmailFollowups(SOURCE, new Set(), { db, now: NOW + 5 * DAY });
    expect(windows(recurring)).toEqual([6]);

    const backfill = fakeGmail([]);
    await sweepGmailFollowups(SOURCE, new Set(), { db, now: NOW + 5 * DAY, fullHistory: true });
    expect(windows(backfill)).toEqual([286]);
  });

  it("keeps a cursor per mailbox", async () => {
    saveMailboxCursor("someone-else@example.test", "followups", { readThrough: iso(NOW - 10 * DAY), historyReadAt: iso(NOW) }, { db });
    saveMailboxCursor(MAILBOX, "followups", { readThrough: iso(NOW - 5 * DAY), historyReadAt: iso(NOW) }, { db });
    const fetchMock = fakeGmail([]);
    await sweepGmailFollowups(SOURCE, new Set(), { db, now: NOW });
    expect(windows(fetchMock)).toEqual([6]);
    expect(getMailboxCursor("someone-else@example.test", "followups", { db })?.readThrough).toBe(iso(NOW - 10 * DAY));
  });

  it("reads the history again after a gap longer than the widest window", async () => {
    saveMailboxCursor(MAILBOX, "followups", { readThrough: iso(NOW - 45 * DAY), historyReadAt: iso(NOW - 45 * DAY) }, { db });
    const fetchMock = fakeGmail([]);
    await sweepGmailFollowups(SOURCE, new Set(), { db, now: NOW });
    expect(windows(fetchMock)).toEqual([30, 120]);
  });

  /** Gmail with one new message and five old ones; reading `old-2` or later fails while `limited()` is true. */
  function gmailWithHistory(limited: () => boolean) {
    const fetchMock = fakeGmail([]);
    const plain = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (url: string | URL) => {
      const parsed = new URL(String(url));
      const days = /^newer_than:(\d+)d /.exec(parsed.searchParams.get("q") ?? "")?.[1];
      if (days) {
        const ids = days === "3" ? ["new-1"] : ["new-1", "old-0", "old-1", "old-2", "old-3", "old-4"];
        return Response.json({ messages: ids.map((id) => ({ id, threadId: `t-${id}` })) });
      }
      if (limited() && /\/messages\/old-[2-4]/.test(parsed.pathname)) return new Response("{}", { status: 403 });
      return plain(url);
    });
    return fetchMock;
  }
  const idsRead = (fetchMock: ReturnType<typeof vi.fn>) => messageReads(fetchMock).map((u) => new URL(u).pathname.split("/").at(-1)!);

  it("succeeds on the new mail when the history cannot be finished, and resumes the history next time", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    let limited = true;
    const first = gmailWithHistory(() => limited);
    await expect(sweepGmailFollowups(SOURCE, new Set(), { db, now: NOW })).resolves.toBe(MAILBOX);
    expect(idsRead(first)[0]).toBe("new-1");
    expect(getMailboxCursor(MAILBOX, "followups", { db })).toEqual({ readThrough: iso(NOW), historyReadAt: null });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("older mail"));

    limited = false;
    const second = gmailWithHistory(() => limited);
    await sweepGmailFollowups(SOURCE, new Set(), { db, now: NOW + 2 * 60 * 60_000 });
    const resumed = idsRead(second);
    expect(resumed).toEqual(expect.arrayContaining(["old-2", "old-3", "old-4"]));
    expect(resumed).not.toContain("new-1");
    expect(resumed).not.toContain("old-0");
    expect(getMailboxCursor(MAILBOX, "followups", { db })?.historyReadAt).toBe(iso(NOW + 2 * 60 * 60_000));
    warn.mockRestore();
  });

  it("fails, and leaves the cursor, when the new mail itself cannot be read", async () => {
    const fetchMock = fakeGmail(["n-1"]);
    const plain = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (url: string | URL) => (/\/messages\/n-1/.test(String(url)) ? new Response("{}", { status: 403 }) : plain(url)));
    await expect(sweepGmailFollowups(SOURCE, new Set(), { db, now: NOW })).rejects.toThrow("(403)");
    expect(getMailboxCursor(MAILBOX, "followups", { db })).toBeUndefined();
  });

  it("starts no further reads after one fails", async () => {
    const ids = Array.from({ length: 40 }, (_, i) => `m-${i}`);
    const fetchMock = fakeGmail(ids);
    const plain = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (url: string | URL) => (/\/messages\/m-/.test(String(url)) ? new Response("{}", { status: 403 }) : plain(url)));
    await expect(sweepGmailFollowups(SOURCE, new Set(), { db, now: NOW })).rejects.toThrow("(403)");
    expect(messageReads(fetchMock)).toHaveLength(4);
  });

  it("does not fetch a message again within a day of reading it, unless backfilling", async () => {
    const first = fakeGmail(["n-1", "n-2"], { undated: true });
    await sweepGmailFollowups(SOURCE, new Set(), { db, now: NOW });
    expect(messageReads(first)).toHaveLength(2);

    const second = fakeGmail(["n-1", "n-2", "n-3"], { undated: true });
    await sweepGmailFollowups(SOURCE, new Set(), { db, now: NOW + 15 * 60_000 });
    expect(messageReads(second)).toEqual([expect.stringContaining("/messages/n-3?")]);

    const nextDay = fakeGmail(["n-1", "n-2", "n-3"], { undated: true });
    await sweepGmailFollowups(SOURCE, new Set(), { db, now: NOW + DAY + 10 * 60_000 });
    expect(messageReads(nextDay)).toHaveLength(2);

    const backfill = fakeGmail(["n-1", "n-2", "n-3"], { undated: true });
    await sweepGmailFollowups(SOURCE, new Set(), { db, now: NOW + DAY + 45 * 60_000, fullHistory: true });
    expect(messageReads(backfill)).toHaveLength(3);
  });

  it("reads at most four messages at once", async () => {
    let inFlight = 0;
    let peak = 0;
    const ids = Array.from({ length: 12 }, (_, i) => `m-${i}`);
    const fetchMock = fakeGmail(ids);
    const plain = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (url: string | URL) => {
      const u = String(url);
      if (!/\/messages\/m-/.test(u)) return plain(url);
      inFlight++;
      peak = Math.max(peak, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 5));
      inFlight--;
      const id = new URL(u).pathname.split("/").at(-1)!;
      return Response.json({ id, threadId: `t-${id}`, internalDate: String(NOW), payload: { headers: [], mimeType: "text/plain", body: { data: "" } } });
    });
    await sweepGmailFollowups(SOURCE, new Set(), { db, now: NOW });
    expect(peak).toBe(4);
    expect(messageReads(fetchMock)).toHaveLength(12);
  });
});

describe("gmailApiFetch() rate-limit retry (#454)", () => {
  const rateLimited = (status: number) => new Response(JSON.stringify({ error: { errors: [{ reason: "rateLimitExceeded" }] } }), { status });

  it("retries a 403 rateLimitExceeded and a 429 with backoff, then succeeds", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(rateLimited(403))
      .mockResolvedValueOnce(rateLimited(429))
      .mockResolvedValueOnce(Response.json({ ok: 1 }));
    global.fetch = fetchMock as unknown as typeof fetch;
    await expect(gmailApiFetch("/messages/x", "token", undefined, { baseDelayMs: 1 })).resolves.toEqual({ ok: 1 });
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("does not retry a 403 that is not a rate limit, and says Google's reason (#487)", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ error: { code: 403, message: "invented server text", errors: [{ reason: "insufficientPermissions" }], status: "PERMISSION_DENIED" } }), { status: 403 }));
    global.fetch = fetchMock as unknown as typeof fetch;
    const error = await gmailApiFetch("/messages/x", "token", undefined, { baseDelayMs: 1 }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(GmailApiError);
    expect(error).toMatchObject({ httpStatus: 403, reason: "insufficientPermissions", rateLimited: false });
    expect((error as Error).message).toBe("gigradar gmail-digest-source: Gmail API request failed (403 insufficientPermissions).");
    expect((error as Error).message).not.toMatch(/invented server text|token/);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("says the reason of a refused write too, without the body or the token (#487)", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ error: { message: "invented server text", errors: [{ reason: "insufficientPermissions" }] } }), { status: 403 }));
    global.fetch = fetchMock as unknown as typeof fetch;
    await expect(gmailApiPost("/labels", "invented-token", { name: "x" })).rejects.toThrow(/^gigradar gmail-digest-source: Gmail API request failed \(403 insufficientPermissions\)\.$/);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("reads the reason from errors[0], then status, and only when it is a bare code", () => {
    expect(gmailErrorReason(JSON.stringify({ error: { errors: [{ reason: "forbidden" }], status: "PERMISSION_DENIED" } }))).toBe("forbidden");
    expect(gmailErrorReason(JSON.stringify({ error: { status: "UNAUTHENTICATED" } }))).toBe("UNAUTHENTICATED");
    expect(gmailErrorReason(JSON.stringify({ error: { errors: [{ reason: "has spaces and a token ya29.x" }] } }))).toBeUndefined();
    expect(gmailErrorReason("<html>not json</html>")).toBeUndefined();
    expect(gmailErrorReason("null")).toBeUndefined();
  });

  it("gives up after its retries with the status and Google's reason", async () => {
    const fetchMock = vi.fn().mockImplementation(async () => rateLimited(429));
    global.fetch = fetchMock as unknown as typeof fetch;
    await expect(gmailApiFetch("/messages/x", "token", undefined, { retries: 2, baseDelayMs: 1 })).rejects.toThrow(/^gigradar gmail-digest-source: Gmail API request failed \(429 rateLimitExceeded\)\.$/);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("stops waiting when the sweep's signal aborts", async () => {
    global.fetch = vi.fn().mockImplementation(async () => rateLimited(429)) as unknown as typeof fetch;
    const controller = new AbortController();
    const pending = gmailApiFetch("/messages/x", "token", controller.signal, { baseDelayMs: 60_000 });
    setTimeout(() => controller.abort(new Error("aborted")), 5);
    await expect(pending).rejects.toThrow("aborted");
  });
});
