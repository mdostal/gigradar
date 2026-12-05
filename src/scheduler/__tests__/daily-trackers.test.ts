// The scheduler's once-a-day application-status sync (#289). The trackers
// here are made up and registered for the test; nothing opens a browser.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { SessionAuthError } from "../../lib/auth/browser-session.js";
import { listIssues } from "../../lib/notify/issues.js";
import { VerificationChallengeError } from "../../lib/sources/verification-challenge.js";
import { closeDb, listApplicationLedger } from "../../lib/store/index.js";
import { latestTrackerRuns } from "../../lib/store/tracker-runs.js";
import { registerTracker, type StatusTracker, type TrackerRow } from "../../lib/trackers/tracker.js";
import type { Config } from "../../lib/types.js";
import { runDailyTrackerSync } from "../daily-trackers.js";

const behaviour: Record<string, (source: Config["sources"][number]) => Promise<TrackerRow[]>> = {};

function fake(id: string): StatusTracker {
  return {
    id,
    label: id,
    auth: "browser-session",
    listUrl: `https://${id}.example.com/applications`,
    labels: { open: { stage: "applied" }, declined: { stage: "rejected" } },
    fetchApplications: (source) => behaviour[id]!(source),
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
    throw new SessionAuthError('gigradar: session expired/invalid for source "daily-b", re-authenticate');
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
    { id: "daily-a", enabled: true, settings: { sessionStatePath: "/invented/session.json" } },
    { id: "daily-b", enabled: true, settings: { sessionStatePath: "/invented/session.json" } },
    { id: "daily-c", enabled: true, settings: { sessionStatePath: "/invented/session.json" } },
    { id: "daily-d", enabled: true, settings: { sessionStatePath: "/invented/session.json" } },
    { id: "daily-off", enabled: false, settings: {} },
  ],
} as unknown as Config;

describe("runDailyTrackerSync", () => {
  it("runs every enabled tracker once and raises one summary", async () => {
    const summary = await runDailyTrackerSync({ config, timezone: "America/Chicago", now: "2026-12-04T15:00:00.000Z" });

    expect(summary).toMatchObject({
      day: "2026-12-04",
      moved: 0,
      new: 2,
      unmatched: 1,
      needsSignIn: ["daily-b", "daily-c"],
      needsHuman: [{ trackerId: "daily-b" }, { trackerId: "daily-c" }, { trackerId: "daily-d" }],
      failed: [],
      synced: ["daily-a"],
    });
    expect(listApplicationLedger()).toHaveLength(2);

    const issues = listIssues({ open: true });
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({
      title: "Application status sync summary",
      source: "tracker-sync:2026-12-04",
      message: expect.stringContaining("https://daily-c.example.com/applications"),
    });
    expect(latestTrackerRuns().map((r) => [r.trackerId, r.last.outcome])).toEqual([
      ["daily-a", "ok"],
      ["daily-b", "needs-sign-in"],
      ["daily-c", "needs-sign-in"],
      ["daily-d", "needs-human"],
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

it("tries CDP, then the saved session, and stops after the first successful fetch", async () => {
  const options = {
    config: { ...config, sources: config.sources.slice(0, 1).map((source) => ({
      ...source, settings: { ...source.settings, cdpUrl: "http://127.0.0.1:9222" },
    })) },
    timezone: "UTC",
  };
  const attempts: string[] = [];
  behaviour["daily-a"] = async (source) => {
    attempts.push(source.settings?.cdpUrl ? "attached" : "saved");
    if (source.settings?.cdpUrl) throw new SessionAuthError("Signed out.");
    expect(source.settings?.sessionStatePath).toBe("/invented/session.json");
    return [];
  };
  expect(await runDailyTrackerSync({ ...options, now: "2026-12-04T15:00:00Z" })).toMatchObject({ synced: ["daily-a"], needsHuman: [] });
  expect(attempts).toEqual(["attached", "saved"]);
  behaviour["daily-a"] = async (source) => {
    attempts.push(source.settings?.cdpUrl ? "attached" : "saved");
    return [];
  };
  await runDailyTrackerSync({ ...options, now: "2026-12-05T15:00:00Z" });
  expect(attempts).toEqual(["attached", "saved", "attached"]);
});

it("names the board, page and snapshot command when there is no usable session", async () => {
  const missing = { ...config, sources: [{ id: "daily-a", enabled: true }] };
  expect(await runDailyTrackerSync({ config: missing, timezone: "UTC" })).toMatchObject({
    needsHuman: [{
      board: "daily-a",
      pageUrls: ["https://daily-a.example.com/applications"],
      importCommand: "npm run trackers:import -- --tracker 'daily-a' --rows rows.json",
    }],
    synced: [],
  });
  expect(latestTrackerRuns()[0]?.last.outcome).toBe("needs-human");
});
