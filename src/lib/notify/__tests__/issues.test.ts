import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const sendDesktopNotificationMock = vi.fn(async (_n: { title: string; body: string }) => undefined);
vi.mock("../desktop.js", () => ({ sendDesktopNotification: (n: { title: string; body: string }) => sendDesktopNotificationMock(n) }));

import { closeDb, getDb } from "../../store/db.js";
import { listNotificationEvents } from "../events.js";
import { listIssues, raiseIssue, resolveIssue, resolveIssuesForSource } from "../issues.js";

let tmpDir: string;
let db: DatabaseSync;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gigradar-issues-test-"));
  db = getDb({ path: path.join(tmpDir, "gigs.db") });
  sendDesktopNotificationMock.mockClear();
});

afterEach(() => {
  closeDb();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe("raiseIssue", () => {
  it("persists a real row and returns its id; it records one event and never sends a popup", async () => {
    const id = await raiseIssue(
      { severity: "warning", source: "runRadar:gofractional", title: "Source fetch failed", message: "timeout" },
      { db, now: "2026-01-01T00:00:00.000Z" },
    );

    expect(id).toBeTruthy();
    const all = listIssues({}, { db });
    expect(all).toHaveLength(1);
    expect(all[0]).toEqual({
      id,
      severity: "warning",
      source: "runRadar:gofractional",
      title: "Source fetch failed",
      message: "timeout",
      context: null,
      raisedAt: "2026-01-01T00:00:00.000Z",
      resolvedAt: null,
    });
    expect(listNotificationEvents({ db })).toMatchObject([{ kind: "problem", outcome: "pending" }]);
    expect(sendDesktopNotificationMock).not.toHaveBeenCalled();
  });

  it("persists context as real JSON, round-tripped correctly", async () => {
    const id = await raiseIssue(
      {
        severity: "error",
        source: "autofire-submit:braintrust:1",
        title: "Auto-fire submit failed",
        message: "Cloudflare blocked the form",
        context: { gigKey: "braintrust:1", sourceId: "braintrust" },
      },
      { db, now: "2026-01-01T00:00:00.000Z" },
    );

    expect(listIssues({}, { db }).find((i) => i.id === id)?.context).toEqual({
      gigKey: "braintrust:1",
      sourceId: "braintrust",
    });
  });

  it("dedupes on (source, title) against an already-OPEN issue -- no new row, no new event, returns the existing id", async () => {
    const first = await raiseIssue(
      { severity: "warning", source: "runRadar:gofractional", title: "Source fetch failed", message: "timeout 1" },
      { db, now: "2026-01-01T00:00:00.000Z" },
    );
    const second = await raiseIssue(
      { severity: "warning", source: "runRadar:gofractional", title: "Source fetch failed", message: "timeout 2 (different message)" },
      { db, now: "2026-01-02T00:00:00.000Z" },
    );

    expect(second).toBe(first);
    expect(listIssues({}, { db })).toHaveLength(1);
    expect(listNotificationEvents({ db })).toHaveLength(1);
    // The original row is untouched -- second raise's message/timestamp never overwrote it.
    expect(listIssues({}, { db })[0]?.message).toBe("timeout 1");
    expect(listIssues({}, { db })[0]?.raisedAt).toBe("2026-01-01T00:00:00.000Z");
  });

  it("a RESOLVED issue with the same (source, title) does NOT suppress a fresh raise -- a new row is created", async () => {
    const first = await raiseIssue(
      { severity: "warning", source: "runRadar:gofractional", title: "Source fetch failed", message: "timeout 1" },
      { db, now: "2026-01-01T00:00:00.000Z" },
    );
    resolveIssue(first, { db, now: "2026-01-01T01:00:00.000Z" });

    const second = await raiseIssue(
      { severity: "warning", source: "runRadar:gofractional", title: "Source fetch failed", message: "timeout 2" },
      { db, now: "2026-01-02T00:00:00.000Z" },
    );

    expect(second).not.toBe(first);
    expect(listIssues({}, { db })).toHaveLength(2);
    expect(sendDesktopNotificationMock).not.toHaveBeenCalled();
  });

  it("the same fault raised, resolved and raised again within the hour is told once", async () => {
    for (const minute of ["00", "15", "30"]) {
      const id = await raiseIssue(
        { severity: "error", source: "scheduler", title: "Scan cycle failed", message: "database is locked" },
        { db, now: `2026-01-01T00:${minute}:00.000Z` },
      );
      resolveIssue(id, { db, now: `2026-01-01T00:${minute}:30.000Z` });
    }
    expect(listIssues({}, { db })).toHaveLength(3);
    expect(listNotificationEvents({ db })).toHaveLength(1);
  });

  it("notify: false stores the issue and records no event", async () => {
    await raiseIssue({ severity: "warning", source: "a", title: "X", message: "m", notify: false }, { db });
    expect(listIssues({}, { db })).toHaveLength(1);
    expect(listNotificationEvents({ db })).toEqual([]);
  });

  it("different (source, title) pairs are never deduped against each other", async () => {
    await raiseIssue({ severity: "warning", source: "a", title: "X", message: "m" }, { db, now: "2026-01-01T00:00:00.000Z" });
    await raiseIssue({ severity: "warning", source: "b", title: "X", message: "m" }, { db, now: "2026-01-01T00:00:00.000Z" });
    await raiseIssue({ severity: "warning", source: "a", title: "Y", message: "m" }, { db, now: "2026-01-01T00:00:00.000Z" });

    expect(listIssues({}, { db })).toHaveLength(3);
  });
});

describe("resolveIssue", () => {
  it("sets resolvedAt and removes it from listIssues({open:true})", async () => {
    const id = await raiseIssue({ severity: "error", source: "a", title: "X", message: "m" }, { db, now: "2026-01-01T00:00:00.000Z" });

    resolveIssue(id, { db, now: "2026-01-02T00:00:00.000Z" });

    expect(listIssues({ open: true }, { db })).toHaveLength(0);
    expect(listIssues({ open: false }, { db })).toHaveLength(1);
    expect(listIssues({ open: false }, { db })[0]?.resolvedAt).toBe("2026-01-02T00:00:00.000Z");
  });

  it("throws for a nonexistent id", () => {
    expect(() => resolveIssue("nonexistent-id", { db })).toThrow(/no issue with id/);
  });
});

describe("resolveIssuesForSource", () => {
  it("resolves every open issue whose context.sourceId matches, leaves others untouched", async () => {
    const gofractionalId = await raiseIssue(
      { severity: "warning", source: "runRadar:gofractional", title: "Source fetch failed", message: "m", context: { sourceId: "gofractional" } },
      { db, now: "2026-01-01T00:00:00.000Z" },
    );
    const ateamId = await raiseIssue(
      { severity: "warning", source: "runRadar:ateam", title: "Source fetch failed", message: "m", context: { sourceId: "ateam" } },
      { db, now: "2026-01-01T00:00:00.000Z" },
    );

    const count = resolveIssuesForSource("gofractional", { db, now: "2026-01-02T00:00:00.000Z" });

    expect(count).toBe(1);
    expect(listIssues({ open: true }, { db }).map((i) => i.id)).toEqual([ateamId]);
    expect(listIssues({ open: false }, { db })[0]?.id).toBe(gofractionalId);
  });

  it("resolves multiple open issues for the same source (e.g. a fetch-failed issue AND a needs-verification issue)", async () => {
    await raiseIssue(
      { severity: "warning", source: "runRadar:gofractional", title: "Source fetch failed", message: "m", context: { sourceId: "gofractional" } },
      { db, now: "2026-01-01T00:00:00.000Z" },
    );
    await raiseIssue(
      { severity: "warning", source: "runRadar:gofractional", title: "Needs human verification", message: "m", context: { sourceId: "gofractional" } },
      { db, now: "2026-01-01T00:00:00.000Z" },
    );

    const count = resolveIssuesForSource("gofractional", { db });

    expect(count).toBe(2);
    expect(listIssues({ open: true }, { db })).toHaveLength(0);
  });

  it("is a no-op (never throws) when the source has no open issues", () => {
    expect(resolveIssuesForSource("never-had-an-issue", { db })).toBe(0);
  });

  it("never resolves an issue with no context (context.sourceId is undefined, never matches)", async () => {
    await raiseIssue({ severity: "warning", source: "a", title: "X", message: "m" }, { db, now: "2026-01-01T00:00:00.000Z" });

    expect(resolveIssuesForSource("a", { db })).toBe(0);
    expect(listIssues({ open: true }, { db })).toHaveLength(1);
  });

  it("already-resolved issues for the source are untouched (not double-resolved, not counted)", async () => {
    const id = await raiseIssue(
      { severity: "warning", source: "runRadar:gofractional", title: "Source fetch failed", message: "m", context: { sourceId: "gofractional" } },
      { db, now: "2026-01-01T00:00:00.000Z" },
    );
    resolveIssue(id, { db, now: "2026-01-01T12:00:00.000Z" });

    expect(resolveIssuesForSource("gofractional", { db })).toBe(0);
    expect(listIssues({ open: false }, { db })[0]?.resolvedAt).toBe("2026-01-01T12:00:00.000Z");
  });
});

describe("listIssues", () => {
  it("returns everything, newest-raised-first, when no filter is given", async () => {
    await raiseIssue({ severity: "warning", source: "a", title: "X", message: "m" }, { db, now: "2026-01-01T00:00:00.000Z" });
    await raiseIssue({ severity: "error", source: "b", title: "Y", message: "m" }, { db, now: "2026-01-02T00:00:00.000Z" });

    const all = listIssues({}, { db });
    expect(all.map((i) => i.title)).toEqual(["Y", "X"]);
  });

  it("returns an empty list when nothing has ever been raised", () => {
    expect(listIssues({}, { db })).toEqual([]);
  });
});

it("upgrades an existing issues table and confines keyed dedupe to open rows", async () => {
  const input = { severity: "error", source: "apply", title: "Application stuck", message: "Check" } as const;
  const legacy = await raiseIssue(input, { db });
  db.exec("DROP INDEX idx_issues_open_key; ALTER TABLE issues DROP COLUMN dedupe_key");
  closeDb();
  db = getDb({ path: path.join(tmpDir, "gigs.db") });
  expect(db.prepare("SELECT dedupe_key FROM issues WHERE id = ?").get(legacy)?.dedupe_key).toBeNull();
  const first = await raiseIssue({ ...input, dedupeKey: "one" }, { db });
  expect(first).not.toBe(legacy);
  expect(await raiseIssue({ ...input, title: "Changed", dedupeKey: "one" }, { db })).toBe(first);
  expect(await raiseIssue({ ...input, dedupeKey: "two" }, { db })).not.toBe(first);
  resolveIssue(first, { db });
  expect(await raiseIssue({ ...input, dedupeKey: "one" }, { db })).not.toBe(first);
  expect(sendDesktopNotificationMock).not.toHaveBeenCalled();
});
