// The scheduler's once-a-day application-status sync (#289). The trackers
// here are made up and registered for the test; nothing opens a browser.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { listIssues } from "../../lib/notify/issues.js";
import { VerificationChallengeError } from "../../lib/sources/verification-challenge.js";
import { closeDb, listApplicationLedger } from "../../lib/store/index.js";
import { latestTrackerRuns } from "../../lib/store/tracker-runs.js";
import { registerTracker, type StatusTracker, type TrackerRow } from "../../lib/trackers/tracker.js";
import type { Config } from "../../lib/types.js";
import { seedGig } from "../../lib/trackers/__tests__/tracker-test-helpers.js";
import { runDailyTrackerSync } from "../daily-trackers.js";

const behaviour: Record<string, () => Promise<TrackerRow[]>> = {};

function fake(id: string): StatusTracker {
  return {
    id,
    label: id,
    auth: "browser-session",
    listUrl: `https://${id}.example.com/applications`,
    labels: { open: { stage: "applied" }, declined: { stage: "rejected" } },
    fetchApplications: () => behaviour[id]!(),
  };
}

beforeAll(() => {
  for (const id of ["daily-a", "daily-b", "daily-c", "daily-d", "daily-off"]) registerTracker(fake(id));
});

let tmpDir: string;
beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gigradar-daily-trackers-test-"));
  process.env.GIGRADAR_DB_PATH = path.join(tmpDir, "gigs.db");
  behaviour["daily-a"] = async () => [
    { company: "Northwind Robotics", title: "Fractional CTO", stageLabel: "Open", jobId: "1" },
    { company: "Lakeshore Analytics", title: "VP Engineering", stageLabel: "Declined", jobId: "2" },
    { company: "Harbor Labs", title: "", stageLabel: "Open" },
  ];
  behaviour["daily-b"] = async () => {
    throw new Error('gigradar: session expired/invalid for source "daily-b", re-authenticate');
  };
  behaviour["daily-c"] = async () => {
    throw new VerificationChallengeError("daily-c", "https://daily-c.example.com/applications");
  };
  behaviour["daily-d"] = async () => {
    throw new Error("page shape changed");
  };
  behaviour["daily-off"] = async () => {
    throw new Error("a disabled source's tracker must never run");
  };
});
afterEach(() => {
  closeDb();
  delete process.env.GIGRADAR_DB_PATH;
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

const config = {
  profile: { timezone: "America/Chicago" },
  sources: [
    { id: "daily-a", enabled: true, settings: {} },
    { id: "daily-b", enabled: true, settings: {} },
    { id: "daily-c", enabled: true, settings: {} },
    { id: "daily-d", enabled: true, settings: {} },
    { id: "daily-off", enabled: false, settings: {} },
  ],
} as unknown as Config;

describe("runDailyTrackerSync", () => {
  it("names the candidate gig keys of an ambiguous row in the summary", async () => {
    const first = seedGig({ sourceId: "daily-a", externalId: "dup-1", title: "Staff Engineer", company: "Juniper Freight" });
    const second = seedGig({ sourceId: "daily-a", externalId: "dup-2", title: "Staff Engineer", company: "Juniper Freight" });
    behaviour["daily-a"] = async () => [{ company: "Juniper Freight", title: "Staff Engineer", stageLabel: "Open" }];
    const only = { ...config, sources: [{ id: "daily-a", enabled: true, settings: {} }] } as unknown as Config;

    const summary = await runDailyTrackerSync({ config: only, timezone: "America/Chicago", now: "2026-12-04T15:00:00.000Z" });

    const keys = [first, second].sort();
    expect(summary?.ambiguous).toEqual([{ trackerId: "daily-a", candidateGigKeys: keys }]);
    expect(listIssues().find((issue) => issue.title === "Application status sync summary")?.message).toContain(`Ambiguous daily-a row fits ${keys.join(", ")}.`);
    expect(latestTrackerRuns().find((run) => run.trackerId === "daily-a")?.last.summary?.ambiguous).toEqual([keys]);
  });

  it("runs every enabled tracker once and raises one summary", async () => {
    const summary = await runDailyTrackerSync({ config, timezone: "America/Chicago", now: "2026-12-04T15:00:00.000Z" });

    expect(summary).toMatchObject({
      day: "2026-12-04",
      moved: 0,
      new: 2,
      unmatched: 1,
      needsSignIn: ["daily-b"],
      needsHuman: [{ trackerId: "daily-c", url: "https://daily-c.example.com/applications" }],
      failed: [{ trackerId: "daily-d", message: "page shape changed" }],
      synced: ["daily-a"],
    });
    expect(listApplicationLedger()).toHaveLength(2);

    const issues = listIssues({ open: true });
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({
      title: "Application status sync summary",
      source: "tracker-sync:2026-12-04",
      message: "Moved: 0. New: 2. Unmatched: 1. Needs sign-in: daily-b. Needs human: daily-c (https://daily-c.example.com/applications). Failed: daily-d.",
    });
    expect(latestTrackerRuns().map((r) => [r.trackerId, r.last.outcome])).toEqual([
      ["daily-a", "ok"],
      ["daily-b", "needs-sign-in"],
      ["daily-c", "needs-human"],
      ["daily-d", "failed"],
    ]);
  });

  it("does nothing on a second call the same local day, and runs again the next day", async () => {
    await runDailyTrackerSync({ config, timezone: "America/Chicago", now: "2026-12-04T15:00:00.000Z" });
    // 03:00Z on the 5th is still the 4th in Chicago.
    expect(await runDailyTrackerSync({ config, timezone: "America/Chicago", now: "2026-12-05T03:00:00.000Z" })).toBeUndefined();

    behaviour["daily-a"] = async () => [{ company: "Northwind Robotics", title: "Fractional CTO", stageLabel: "Declined", jobId: "1" }];
    const next = await runDailyTrackerSync({ config, timezone: "America/Chicago", now: "2026-12-05T15:00:00.000Z" });
    expect(next).toMatchObject({ day: "2026-12-05", moved: 1, new: 0 });
    expect(latestTrackerRuns().find((r) => r.trackerId === "daily-b")).toMatchObject({ last: { outcome: "needs-sign-in" }, lastOk: null });
  });

  it("claims nothing and raises nothing when no tracker's source is enabled", async () => {
    const none = { ...config, sources: [{ id: "daily-off", enabled: false, settings: {} }] } as unknown as Config;
    expect(await runDailyTrackerSync({ config: none, timezone: "UTC", now: "2026-12-04T15:00:00.000Z" })).toBeUndefined();
    expect(listIssues()).toEqual([]);
  });
});
