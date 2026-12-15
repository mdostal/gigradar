import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { openIsolatedDb } from "../../store/db.js";
import { getEpisodeCursor, listEpisodes, upsertEpisode } from "../../store/episodes.js";
import { nextLink, renderMeetingMarkdown, syncCircleback, type CirclebackMeeting } from "../circleback.js";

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

  it("skips the transcript call for a short meeting and keeps the cursor when a detail call fails", async () => {
    const api = fakeApi([[meeting("short", "2026-12-01T10:00:00Z", { duration: 5 })]]);
    await syncCircleback({ apiKey: KEY, db, fetchFn: api.fetchFn, sleep: noSleep });
    expect(api.calls.some((call) => call.endsWith("/transcript"))).toBe(false);

    const failing = (async (input: string | URL) =>
      String(input).includes("/meetings")
        ? new Response(JSON.stringify([meeting("m9", "2026-12-05T10:00:00Z")]), { status: 200 })
        : new Response("nope", { status: 500 })) as typeof fetch;
    const result = await syncCircleback({ apiKey: KEY, db, fetchFn: failing, sleep: noSleep });
    expect(result.errors).toEqual(["meeting m9: Circleback /api/meeting/m9 returned HTTP 500"]);
    expect(getEpisodeCursor("circleback", { db })).toBe("2026-12-01T10:00:00Z");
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
