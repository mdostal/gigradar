import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { openIsolatedDb } from "../../store/db.js";
import { getEpisodeCursor, listEpisodes, upsertEpisode } from "../../store/episodes.js";
import { CIRCLEBACK_RETRY_KEY, meetingReadiness, nextLink, renderMeetingMarkdown, retryAfterMs, syncCircleback, type CirclebackMeeting } from "../circleback.js";

// Every name below is invented.
const KEY = "test-key-never-logged";

function meeting(id: string, updatedAt: string, extra: Partial<CirclebackMeeting> = {}): CirclebackMeeting {
  return {
    id,
    name: `Intro call ${id}`,
    createdAt: updatedAt,
    updatedAt,
    duration: 1200,
    status: "READY",
    notes: "We discussed the data platform migration.",
    attendees: [
      { name: "Avery Owner", email: "avery@example.test" },
      { name: "Robin Vale", email: "robin@acme.test", title: "VP Engineering", companyName: "Acme Robotics" },
    ],
    actionItems: [{ id: 1, title: "Send case study", assignee: { name: "Avery Owner" }, status: "PENDING" }],
    ...extra,
  };
}

/** A fake Circleback API: one or two list pages, detail and transcript per meeting; records every call. */
function fakeApi(pages: CirclebackMeeting[][]) {
  const calls: string[] = [];
  const auth = new Set<string>();
  const fetchFn = (async (input: string | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    calls.push(`${url.pathname}${url.search}`);
    auth.add(String((init?.headers as Record<string, string>).Authorization));
    const json = (body: unknown, headers: Record<string, string> = {}) =>
      new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json", ...headers } });
    if (url.pathname === "/api/meetings") {
      const page = Number(url.searchParams.get("page") ?? "0");
      const headers: Record<string, string> = page + 1 < pages.length ? { link: `</api/meetings?ownership=All&page=${page + 1}>; rel="next"` } : {};
      return json({ meetings: pages[page] ?? [] }, headers);
    }
    const transcript = /^\/api\/meeting\/([^/]+)\/transcript$/.exec(url.pathname);
    if (transcript) return json([{ speaker: "Robin Vale", text: "Tell me about the migration.", timestamp: 3 }, { speaker: "Avery Owner", text: "We cut costs by 30% moving to Kafka.", timestamp: 9 }]);
    const detail = /^\/api\/meeting\/([^/]+)$/.exec(url.pathname);
    if (detail) {
      const found = pages.flat().find((m) => String(m.id) === decodeURIComponent(detail[1]!));
      return found ? json(found) : new Response("{}", { status: 404 });
    }
    return new Response("{}", { status: 404 });
  }) as typeof fetch;
  return { fetchFn, calls, auth };
}

let db: DatabaseSync;
let dataDir: string;
const noSleep = async () => {};

beforeEach(() => {
  db = openIsolatedDb();
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "gigradar-episodes-"));
});
afterEach(() => {
  db.close();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

describe("nextLink", () => {
  it("reads a relative rel=next link against the API origin", () => {
    expect(nextLink('</api/meetings?page=2>; rel="next"')).toBe("https://circleback.ai/api/meetings?page=2");
    expect(nextLink('<https://circleback.ai/api/x>; rel="prev"')).toBeNull();
    expect(nextLink(null)).toBeNull();
  });
});

describe("retryAfterMs", () => {
  it("reads seconds or an HTTP date", () => {
    const now = Date.parse("2026-12-01T10:00:00Z");
    expect(retryAfterMs("3", now)).toBe(3000);
    expect(retryAfterMs("Tue, 01 Dec 2026 10:00:05 GMT", now)).toBe(5000);
    expect(retryAfterMs("soon", now)).toBeNull();
    expect(retryAfterMs(null, now)).toBeNull();
  });
});

describe("meetingReadiness", () => {
  const now = Date.parse("2026-12-10T00:00:00Z");
  it("tells pending apart from unavailable", () => {
    expect(meetingReadiness(meeting("a", "2026-12-09T10:00:00Z"), now)).toBe("ready");
    expect(meetingReadiness(meeting("b", "2026-12-09T10:00:00Z", { status: "PROCESSING" }), now)).toBe("pending");
    expect(meetingReadiness(meeting("c", "2026-12-09T10:00:00Z", { status: "FAILED" }), now)).toBe("unavailable");
    expect(meetingReadiness(meeting("d", "2026-12-09T10:00:00Z", { status: "PROCESSING", duration: 3 }), now)).toBe("unavailable");
    expect(meetingReadiness(meeting("e", "2026-11-01T10:00:00Z", { status: "PROCESSING" }), now)).toBe("unavailable");
  });
});

describe("renderMeetingMarkdown", () => {
  it("renders notes, action items and transcript", () => {
    const md = renderMeetingMarkdown(meeting("m1", "2026-12-01T10:00:00Z"), [{ speaker: "Robin Vale", text: "Hello", timestamp: 65 }]);
    expect(md).toContain("# Intro call m1");
    expect(md).toContain("## Notes");
    expect(md).toContain("- Send case study (Avery Owner) [PENDING]");
    expect(md).toContain("- [1:05] **Robin Vale:** Hello");
  });
});

describe("syncCircleback", () => {
  it("stores every meeting once, pages through Link headers and writes copies to the data dir", async () => {
    const api = fakeApi([[meeting("m2", "2026-12-02T10:00:00Z")], [meeting("m1", "2026-12-01T10:00:00Z")]]);
    const result = await syncCircleback({ apiKey: KEY, db, dataDir, fetchFn: api.fetchFn, sleep: noSleep });
    expect(result).toMatchObject({ listed: 2, fetched: 2, inserted: 2, updated: 0, errors: [], cursor: "2026-12-02T10:00:00Z" });
    expect(api.calls.filter((call) => call.startsWith("/api/meetings"))).toHaveLength(2);
    expect(api.auth).toEqual(new Set([`Bearer ${KEY}`]));
    const episodes = listEpisodes({}, { db });
    expect(episodes.map((e) => e.externalId)).toEqual(["m1", "m2"]);
    expect(episodes[0]!.participants.map((p) => p.name)).toEqual(["Avery Owner", "Robin Vale"]);
    expect(episodes[0]!.metadata.transcript).toMatchObject([{ startSec: 3 }, { startSec: 9 }]);
    expect(episodes[0]!.body).toContain("We cut costs by 30% moving to Kafka.");
    const files = fs.readdirSync(path.join(dataDir, "episodes", "circleback")).sort();
    expect(files).toEqual([
      "2026-12-01_intro-call-m1_m1.json",
      "2026-12-01_intro-call-m1_m1.md",
      "2026-12-02_intro-call-m2_m2.json",
      "2026-12-02_intro-call-m2_m2.md",
    ]);
    // The key is never written anywhere.
    for (const file of files) expect(fs.readFileSync(path.join(dataDir, "episodes", "circleback", file), "utf8")).not.toContain(KEY);
    expect(JSON.stringify(result)).not.toContain(KEY);
  });

  it("is incremental and idempotent: a second run with nothing new makes one list call and changes nothing", async () => {
    const pages = [[meeting("m2", "2026-12-02T10:00:00Z")], [meeting("m1", "2026-12-01T10:00:00Z")]];
    await syncCircleback({ apiKey: KEY, db, dataDir, fetchFn: fakeApi(pages).fetchFn, sleep: noSleep });
    const again = fakeApi(pages);
    const result = await syncCircleback({ apiKey: KEY, db, dataDir, fetchFn: again.fetchFn, sleep: noSleep });
    expect(result).toMatchObject({ fetched: 0, inserted: 0, updated: 0 });
    expect(again.calls).toEqual(["/api/meetings?ownership=All"]);
    expect(listEpisodes({}, { db })).toHaveLength(2);
  });

  it("fetches only a meeting updated since the cursor, and re-queues it for consolidation", async () => {
    await syncCircleback({ apiKey: KEY, db, fetchFn: fakeApi([[meeting("m1", "2026-12-01T10:00:00Z")]]).fetchFn, sleep: noSleep });
    const [first] = listEpisodes({}, { db });
    db.prepare("UPDATE episodes SET consolidated_at = '2026-12-01T12:00:00Z'").run();
    const api = fakeApi([[meeting("m1", "2026-12-03T10:00:00Z", { createdAt: "2026-12-01T10:00:00Z", notes: "Follow-up notes added." }), meeting("m0", "2026-11-30T10:00:00Z")]]);
    const result = await syncCircleback({ apiKey: KEY, db, fetchFn: api.fetchFn, sleep: noSleep });
    expect(result).toMatchObject({ fetched: 2, updated: 1, inserted: 1 });
    const updated = listEpisodes({ pending: true }, { db });
    expect(updated.map((e) => e.externalId).sort()).toEqual(["m0", "m1"]);
    expect(updated.find((e) => e.externalId === "m1")!.id).toBe(first!.id);
    expect(getEpisodeCursor("circleback", { db })).toBe("2026-12-03T10:00:00Z");
  });

  it("skips the transcript call for a short meeting, and moves the cursor past a failed meeting it queues for retry", async () => {
    const api = fakeApi([[meeting("short", "2026-12-01T10:00:00Z", { duration: 5 })]]);
    await syncCircleback({ apiKey: KEY, db, fetchFn: api.fetchFn, sleep: noSleep });
    expect(api.calls.some((call) => call.endsWith("/transcript"))).toBe(false);

    const failing = (async (input: string | URL) =>
      String(input).includes("/meetings")
        ? new Response(JSON.stringify([meeting("m9", "2026-12-05T10:00:00Z")]), { status: 200 })
        : new Response("nope", { status: 500 })) as typeof fetch;
    const result = await syncCircleback({ apiKey: KEY, db, fetchFn: failing, sleep: noSleep });
    expect(result.errors).toEqual(["meeting m9: Circleback /api/meeting/m9 returned HTTP 500"]);
    expect(result.failedIds).toEqual(["m9"]);
    expect(getEpisodeCursor("circleback", { db })).toBe("2026-12-05T10:00:00Z");
    expect(JSON.parse(getEpisodeCursor(CIRCLEBACK_RETRY_KEY, { db })!)).toEqual([{ id: "m9", runs: 1 }]);

    // The next run fetches it by id even though the listing no longer reaches it.
    const later = fakeApi([[meeting("m10", "2026-12-06T10:00:00Z")], [meeting("m9", "2026-12-05T10:00:00Z")]]);
    const next = await syncCircleback({ apiKey: KEY, db, fetchFn: later.fetchFn, sleep: noSleep });
    expect(next).toMatchObject({ inserted: 2, failedIds: [], errors: [], cursor: "2026-12-06T10:00:00Z" });
    expect(later.calls).toContain("/api/meeting/m9");
    expect(JSON.parse(getEpisodeCursor(CIRCLEBACK_RETRY_KEY, { db })!)).toEqual([]);
  });

  it("waits out HTTP 429 per Retry-After, then exponential backoff, and stores the meeting in the same run", async () => {
    const api = fakeApi([[meeting("m1", "2026-12-01T10:00:00Z"), meeting("m2", "2026-12-02T10:00:00Z")]]);
    const limited = new Map<string, number>([["/api/meeting/m1", 2]]);
    const fetchFn = (async (input: string | URL, init?: RequestInit) => {
      const left = limited.get(new URL(String(input)).pathname) ?? 0;
      if (left > 0) {
        limited.set(new URL(String(input)).pathname, left - 1);
        return new Response("slow down", { status: 429, headers: left === 2 ? { "retry-after": "7" } : {} });
      }
      return api.fetchFn(input, init);
    }) as typeof fetch;
    const sleeps: number[] = [];
    const result = await syncCircleback({ apiKey: KEY, db, fetchFn, pauseMs: 0, retryBaseMs: 100, sleep: async (ms) => void sleeps.push(ms) });
    expect(result).toMatchObject({ inserted: 2, retries: 2, failedIds: [], errors: [], cursor: "2026-12-02T10:00:00Z" });
    expect(sleeps.filter((ms) => ms > 0)).toEqual([7000, 200]);
  });

  it("gives a meeting still rate limited after every backoff one more pass at the end of the run", async () => {
    const api = fakeApi([[meeting("m1", "2026-12-01T10:00:00Z")]]);
    let refusals = 3; // maxRetries 1: the first pass sees two 429s, the end-of-run pass one more, then 200
    const fetchFn = (async (input: string | URL, init?: RequestInit) => {
      if (new URL(String(input)).pathname === "/api/meeting/m1" && refusals-- > 0) return new Response("", { status: 429 });
      return api.fetchFn(input, init);
    }) as typeof fetch;
    const result = await syncCircleback({ apiKey: KEY, db, fetchFn, maxRetries: 1, sleep: noSleep });
    expect(result).toMatchObject({ inserted: 1, retries: 2, failedIds: [], errors: [] });
  });

  it("caps concurrent detail calls", async () => {
    const api = fakeApi([[1, 2, 3, 4, 5].map((n) => meeting(`m${n}`, `2026-12-0${n}T10:00:00Z`))]);
    let active = 0;
    let peak = 0;
    const fetchFn = (async (input: string | URL, init?: RequestInit) => {
      active++;
      peak = Math.max(peak, active);
      await new Promise((resolve) => setTimeout(resolve, 2));
      active--;
      return api.fetchFn(input, init);
    }) as typeof fetch;
    const result = await syncCircleback({ apiKey: KEY, db, fetchFn, concurrency: 2, sleep: noSleep });
    expect(result.inserted).toBe(5);
    expect(peak).toBe(2);
  });

  it("keeps the cursor on a full run with failures and counts pending apart from unavailable", async () => {
    await syncCircleback({ apiKey: KEY, db, fetchFn: fakeApi([[meeting("m1", "2026-12-01T10:00:00Z")]]).fetchFn, sleep: noSleep });
    const pages = [[
      meeting("m4", "2026-12-04T10:00:00Z", { status: "PROCESSING" }),
      meeting("m3", "2026-12-03T10:00:00Z", { status: "PROCESSING", duration: 4 }),
      meeting("m2", "2026-12-02T10:00:00Z", { status: "FAILED" }),
      meeting("m1", "2026-12-01T10:00:00Z"),
      meeting("m0", "2026-11-30T10:00:00Z"),
    ]];
    const api = fakeApi(pages);
    const fetchFn = (async (input: string | URL, init?: RequestInit) =>
      new URL(String(input)).pathname === "/api/meeting/m0" ? new Response("", { status: 429 }) : api.fetchFn(input, init)) as typeof fetch;
    const result = await syncCircleback({ apiKey: KEY, db, fetchFn, full: true, maxRetries: 0, sleep: noSleep, now: "2026-12-05T00:00:00Z" });
    expect(result).toMatchObject({ pending: 1, unavailable: 2, unchanged: 1, failedIds: ["m0"], cursor: "2026-12-04T10:00:00Z" });
    expect(getEpisodeCursor("circleback", { db })).toBe("2026-12-04T10:00:00Z");
    expect(JSON.parse(getEpisodeCursor(CIRCLEBACK_RETRY_KEY, { db })!).map((e: { id: string }) => e.id).sort()).toEqual(["m0", "m4"]);

    // m4 is READY next time: fetched by id although the listing stops at the cursor.
    pages[0]![0] = meeting("m4", "2026-12-04T10:00:00Z");
    const next = await syncCircleback({ apiKey: KEY, db, fetchFn: api.fetchFn, sleep: noSleep, now: "2026-12-05T00:00:00Z" });
    expect(next).toMatchObject({ inserted: 2, pending: 0, unavailable: 0, failedIds: [] });
    expect(listEpisodes({}, { db }).map((e) => e.externalId).sort()).toEqual(["m0", "m1", "m4"]);
  });

  it("drops a meeting that keeps failing after five runs", async () => {
    const failing = (async (input: string | URL) =>
      String(input).includes("/meetings")
        ? new Response(JSON.stringify([meeting("m9", "2026-12-05T10:00:00Z")]), { status: 200 })
        : new Response("", { status: 404 })) as typeof fetch;
    let result = await syncCircleback({ apiKey: KEY, db, fetchFn: failing, sleep: noSleep });
    for (let run = 2; run <= 5; run++) result = await syncCircleback({ apiKey: KEY, db, fetchFn: failing, sleep: noSleep });
    expect(result.errors.at(-1)).toMatch(/m9: still failing after 5 runs/);
    expect(JSON.parse(getEpisodeCursor(CIRCLEBACK_RETRY_KEY, { db })!)).toEqual([]);
  });

  it("refuses to run without a key", async () => {
    await expect(syncCircleback({ apiKey: " ", db })).rejects.toThrow(/API key/);
  });
});

describe("upsertEpisode", () => {
  it("keys episodes by source and external id", () => {
    const input = { source: "mail", externalId: "msg-1", occurredAt: "2026-12-01", title: "Debrief", body: "Went well." };
    expect(upsertEpisode(input, { db }).status).toBe("inserted");
    expect(upsertEpisode(input, { db }).status).toBe("unchanged");
    expect(upsertEpisode({ ...input, body: "Went very well." }, { db }).status).toBe("updated");
    expect(listEpisodes({}, { db })).toHaveLength(1);
  });
});
