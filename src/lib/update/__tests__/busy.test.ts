import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { DatabaseSync } from "node:sqlite";
import { openIsolatedDb } from "../../store/db.js";
import { createAdapterRun } from "../../store/adapter-runs.js";
import { createInterviewSession } from "../../store/career-interviews.js";
import { beginWork, endWork, listWorkInProgress, withWorkInProgress } from "../../store/work-in-progress.js";
import { findBusyWork } from "../busy.js";

let db: DatabaseSync;
const NOW = new Date("2026-12-10T12:00:00.000Z");
const alive = () => true;

beforeEach(() => {
  db = openIsolatedDb();
});
afterEach(() => db.close());

function runningApplyItem(leaseExpiresAt: string) {
  db.prepare(
    `INSERT INTO apply_queue (gig_key, platform, url, role, state, lease_owner, lease_expires_at, claimed_at, created_at, updated_at)
     VALUES ('example:1', 'greenhouse', 'https://jobs.example.com/1', 'Fractional CTO', 'running', 'lane-1', ?, ?, ?, ?)`,
  ).run(leaseExpiresAt, NOW.toISOString(), NOW.toISOString(), NOW.toISOString());
}

describe("work a restart would cut off", () => {
  it("is empty on an idle install", () => {
    expect(findBusyWork({ db, now: NOW, alive })).toEqual([]);
  });

  it("sees a scan and a mail sweep while they run, and not after", async () => {
    let during: string[] = [];
    await withWorkInProgress("scan", async () => {
      await withWorkInProgress("mail-sweep", async () => {
        during = findBusyWork({ db, alive }).map((work) => work.kind);
      }, { db });
    }, { db });
    expect(during).toEqual(["scan", "mail-sweep"]);
    expect(findBusyWork({ db, alive })).toEqual([]);
  });

  it("drops a mark whose program is gone or whose time ran out", () => {
    beginWork("scan", { db, now: NOW });
    expect(listWorkInProgress({ db, now: NOW, alive: () => false })).toEqual([]);
    beginWork("scan", { db, now: NOW, ttlMs: 1000 });
    expect(listWorkInProgress({ db, now: new Date(NOW.getTime() + 1000), alive })).toEqual([]);
    expect(db.prepare("SELECT COUNT(*) AS n FROM work_in_progress").get()).toEqual({ n: 0 });
  });

  it("removes a mark by id, and a failing mark never stops the work", async () => {
    const id = beginWork("mail-sweep", { db, now: NOW });
    endWork(id, { db });
    expect(listWorkInProgress({ db, now: NOW, alive })).toEqual([]);
    const closed = openIsolatedDb();
    closed.close();
    await expect(withWorkInProgress("scan", async () => "done", { db: closed })).resolves.toBe("done");
  });

  it("sees an application being filled in while its lease holds", () => {
    runningApplyItem(new Date(NOW.getTime() + 60_000).toISOString());
    expect(findBusyWork({ db, now: NOW, alive }).map((work) => work.kind)).toEqual(["apply"]);
    expect(findBusyWork({ db, now: new Date(NOW.getTime() + 61_000), alive })).toEqual([]);
  });

  it("sees a run started from the dashboard, until it is two hours old", () => {
    createAdapterRun("run-1", { db, now: NOW.toISOString() });
    expect(findBusyWork({ db, now: NOW, alive }).map((work) => work.kind)).toEqual(["scan"]);
    expect(findBusyWork({ db, now: new Date(NOW.getTime() + 2 * 3_600_000), alive })).toEqual([]);
  });

  it("sees an interview touched in the last half hour", () => {
    createInterviewSession({ topic: "Example role", focusNodeIds: [], origin: "owner" }, { db, now: NOW.toISOString() });
    const [work] = findBusyWork({ db, now: NOW, alive });
    expect(work).toMatchObject({ kind: "interview", label: "a career interview is being recorded" });
    expect(findBusyWork({ db, now: new Date(NOW.getTime() + 31 * 60_000), alive })).toEqual([]);
  });
});
