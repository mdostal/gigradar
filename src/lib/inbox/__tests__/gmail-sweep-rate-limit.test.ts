// #454: recurring Gmail sweeps read a bounded window, skip messages read
// in the last day, and retry Gmail's rate-limit answers instead of
// failing the mailbox. Gmail's REST API is mocked; no live network.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { closeDb, getDb } from "../../store/index.js";
import { recordMailboxRun } from "../../store/mailbox-runs.js";
import { gmailApiFetch } from "../../sources/gmail-digest-source.js";
import type { SourceConfig } from "../../types.js";

const getValidAccessTokenMock = vi.fn();
vi.mock("../../auth/oauth2.js", () => ({
  getValidAccessToken: (...args: unknown[]) => getValidAccessTokenMock(...args),
}));

import { gmailLookbackDays, sweepGmailFollowups } from "../gmail-sweep.js";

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

describe("gmailLookbackDays()", () => {
  it("reads back to the oldest application on a mailbox's first sweep", () => {
    addApplication(new Date(NOW - 280 * DAY).toISOString());
    expect(gmailLookbackDays(SOURCE.id, { db, now: NOW })).toBe(281);
  });

  it("reads at least 120 days on a first sweep with no applications", () => {
    expect(gmailLookbackDays(SOURCE.id, { db, now: NOW })).toBe(120);
  });

  it("reads 14 days once the mailbox was read without error recently", () => {
    addApplication(new Date(NOW - 280 * DAY).toISOString());
    recordMailboxRun({ sourceId: SOURCE.id, outcome: "ok", ranAt: new Date(NOW - 15 * 60_000).toISOString() }, { db });
    expect(gmailLookbackDays(SOURCE.id, { db, now: NOW })).toBe(14);
  });

  it("covers the gap since the last good read, at most 30 days", () => {
    recordMailboxRun({ sourceId: SOURCE.id, outcome: "ok", ranAt: new Date(NOW - 20 * DAY).toISOString() }, { db });
    expect(gmailLookbackDays(SOURCE.id, { db, now: NOW })).toBe(22);
    recordMailboxRun({ sourceId: "other", outcome: "ok", ranAt: new Date(NOW - 90 * DAY).toISOString() }, { db });
    expect(gmailLookbackDays("other", { db, now: NOW })).toBe(30);
  });

  it("ignores failed reads and is overridden by an explicit full-history backfill", () => {
    addApplication(new Date(NOW - 200 * DAY).toISOString());
    recordMailboxRun({ sourceId: SOURCE.id, outcome: "failed", error: "x", ranAt: new Date(NOW - DAY).toISOString() }, { db });
    expect(gmailLookbackDays(SOURCE.id, { db, now: NOW })).toBe(201);
    recordMailboxRun({ sourceId: SOURCE.id, outcome: "ok", ranAt: new Date(NOW - DAY).toISOString() }, { db });
    expect(gmailLookbackDays(SOURCE.id, { db, now: NOW, fullHistory: true })).toBe(201);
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
const listQuery = (fetchMock: ReturnType<typeof vi.fn>) =>
  fetchMock.mock.calls.map(([url]) => new URL(String(url)).searchParams.get("q")).find((q) => q?.startsWith("newer_than:"));

describe("sweepGmailFollowups() (#454)", () => {
  it("asks Gmail for the bounded window on a recurring sweep", async () => {
    addApplication(new Date(NOW - 280 * DAY).toISOString());
    recordMailboxRun({ sourceId: SOURCE.id, outcome: "ok", ranAt: new Date(NOW - 15 * 60_000).toISOString() }, { db });
    const fetchMock = fakeGmail([]);
    await sweepGmailFollowups(SOURCE, new Set(), { db, now: NOW });
    expect(listQuery(fetchMock)).toMatch(/^newer_than:14d /);

    const backfill = fakeGmail([]);
    await sweepGmailFollowups(SOURCE, new Set(), { db, now: NOW, fullHistory: true });
    expect(listQuery(backfill)).toMatch(/^newer_than:281d /);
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

  it("does not retry a 403 that is not a rate limit", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ error: { errors: [{ reason: "insufficientPermissions" }] } }), { status: 403 }));
    global.fetch = fetchMock as unknown as typeof fetch;
    await expect(gmailApiFetch("/messages/x", "token", undefined, { baseDelayMs: 1 })).rejects.toThrow("Gmail API request failed (403).");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("gives up after its retries with the status only", async () => {
    const fetchMock = vi.fn().mockImplementation(async () => rateLimited(429));
    global.fetch = fetchMock as unknown as typeof fetch;
    await expect(gmailApiFetch("/messages/x", "token", undefined, { retries: 2, baseDelayMs: 1 })).rejects.toThrow(/^gigradar gmail-digest-source: Gmail API request failed \(429\)\.$/);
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
