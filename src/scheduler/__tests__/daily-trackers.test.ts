// The scheduler's once-a-day application-status sync (#289). The trackers
// here are made up and registered for the test; nothing opens a browser.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { BrowserAttachError, SessionAuthError } from "../../lib/auth/browser-session.js";
import { listNotificationEvents } from "../../lib/notify/events.js";
import { listIssues } from "../../lib/notify/issues.js";
import { VerificationChallengeError } from "../../lib/sources/verification-challenge.js";
import { closeDb, getDb, listApplicationLedger } from "../../lib/store/index.js";
import { latestTrackerRuns, recordTrackerRun } from "../../lib/store/tracker-runs.js";
import { TrackerCountGap, TrackerParseFailed } from "../../lib/trackers/count-gap.js";
import { registerTracker, type StatusTracker, type TrackerRow } from "../../lib/trackers/tracker.js";
import type { Config } from "../../lib/types.js";
import { seedGig } from "../../lib/trackers/__tests__/tracker-test-helpers.js";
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
  it.each([
    ["sign-in", new SessionAuthError("Signed out"), "Sign in or complete verification"],
    ["checkpoint", new VerificationChallengeError("daily-messages", "https://daily-messages.example.com/messages"), "Sign in or complete verification"],
    ["unreadable inbox", undefined, "No readable message threads found"],
  ] as const)("reports %s separately from successful application sync", async (scenario, error, warning) => {
    const trackerId = `daily-messages-${scenario.replaceAll(" ", "-")}`;
    const pageUrls = ["https://daily-messages.example.com/messages"];
    registerTracker({
      ...fake(trackerId),
      fetchApplications: async () => [{ company: "Juniper Freight", title: "Staff Engineer", stageLabel: "Open" }],
      threads: {
        pageUrls,
        extractorScript: "[]",
        parse: () => [],
        fetch: async () => {
          if (error) throw error;
          return [];
        },
      },
    });
    const only = { ...config, sources: [{ ...config.sources[0]!, id: trackerId }] };

    const summary = await runDailyTrackerSync({ config: only, timezone: "UTC", now: "2026-12-04T15:00:00Z" });
    expect(summary).toMatchObject({ new: 1, synced: [trackerId], failed: [], needsSignIn: error ? [trackerId] : [] });
    expect(summary?.needsHuman).toEqual(error ? [expect.objectContaining({
      trackerId, pageUrls, importCommand: expect.stringContaining("--threads --rows rows.json"),
    })] : []);
    expect(latestTrackerRuns()).toMatchObject([{ last: { outcome: "ok" } }]);
    expect(listIssues().find((issue) => issue.title === "Application status sync summary")?.message).toContain(warning);
  });

  it("names the candidate gig keys of an ambiguous row in the summary", async () => {
    const first = seedGig({ sourceId: "daily-a", externalId: "dup-1", title: "Staff Engineer", company: "Juniper Freight" });
    const second = seedGig({ sourceId: "daily-a", externalId: "dup-2", title: "Staff Engineer", company: "Juniper Freight" });
    behaviour["daily-a"] = async () => [{ company: "Juniper Freight", title: "Staff Engineer", stageLabel: "Open" }];
    const only = { ...config, sources: config.sources.slice(0, 1) };

    const summary = await runDailyTrackerSync({ config: only, timezone: "America/Chicago", now: "2026-12-04T15:00:00.000Z" });

    const keys = [first, second].sort();
    expect(summary?.ambiguous).toEqual([{ trackerId: "daily-a", candidateGigKeys: keys }]);
    expect(listIssues().find((issue) => issue.title === "Application status sync summary")?.message).toContain(`Ambiguous daily-a row fits ${keys.join(", ")}.`);
    expect(latestTrackerRuns().find((run) => run.trackerId === "daily-a")?.last.summary?.ambiguous).toEqual([keys]);
  });

  it("reports the known count gap when neither scheduled browser fetch succeeds", async () => {
    const source = config.sources[0]!;
    const only = { ...config, sources: [{ ...source, settings: { ...source.settings, cdpUrl: "http://127.0.0.1:9222" } }] };
    behaviour["daily-a"] = async (attempt) => {
      if (attempt.settings?.cdpUrl) throw new TrackerCountGap(2, 3, "Read two of three invented rows");
      throw new SessionAuthError("Saved session signed out.");
    };
    const summary = await runDailyTrackerSync({ config: only, timezone: "UTC", now: "2026-12-04T15:00:00Z" });
    expect(summary).toMatchObject({ partial: [{ trackerId: "daily-a", read: 2, reported: 3 }], synced: [] });
    expect(latestTrackerRuns()).toMatchObject([{ last: { outcome: "partial", summary: { rows: 2, reportedRows: 3 } } }]);
    expect(listApplicationLedger()).toEqual([]);
  });

  it("reports a page whose job rows could not be read as parse-failed with its address, never as an empty sync (PANT-1939)", async () => {
    const source = config.sources[0]!;
    const only = { ...config, sources: [{ ...source, settings: { ...source.settings, cdpUrl: "http://127.0.0.1:9222" } }] };
    behaviour["daily-a"] = async (attempt) => {
      if (attempt.settings?.cdpUrl) throw new TrackerParseFailed("https://daily-a.example.com/applications", 4, "daily-a: 4 job rows, none read");
      throw new BrowserAttachError("no saved session window");
    };
    const summary = await runDailyTrackerSync({ config: only, timezone: "UTC", now: "2026-12-05T15:00:00Z" });
    expect(summary).toMatchObject({ parseFailed: [{ trackerId: "daily-a", pageUrl: "https://daily-a.example.com/applications", jobRows: 4 }], synced: [], failed: [] });
    expect(latestTrackerRuns()).toMatchObject([{ last: { outcome: "parse-failed", error: "daily-a: 4 job rows, none read", summary: { rows: 0 } } }]);
    expect(listApplicationLedger()).toEqual([]);
    const issue = listIssues().find((i) => i.title === "Application status sync summary");
    expect(issue).toMatchObject({ severity: "warning" });
    expect(issue?.message).toContain("Parse failed daily-a: https://daily-a.example.com/applications shows 4 job rows and none could be read.");
  });

  it("runs every enabled tracker once and raises one summary", async () => {
    const summary = await runDailyTrackerSync({ config, timezone: "America/Chicago", now: "2026-12-04T15:00:00.000Z" });

    expect(summary).toMatchObject({
      day: "2026-12-04",
      moved: 0,
      new: 2,
      unmatched: 1,
      needsSignIn: ["daily-b", "daily-c"],
      needsHuman: [{ trackerId: "daily-b" }, { trackerId: "daily-c" }],
      failed: [{ trackerId: "daily-d", message: "page shape changed" }],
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
      ["daily-d", "failed"],
    ]);
    // A failing board is counted as an outage; the summary holds only what changed.
    expect(getDb().prepare("SELECT source_id, signin_failures FROM source_outages ORDER BY source_id").all()).toEqual([
      { source_id: "daily-b", signin_failures: 1 }, { source_id: "daily-c", signin_failures: 1 }, { source_id: "daily-d", signin_failures: 0 },
    ]);
    expect(listNotificationEvents()).toMatchObject([{ kind: "activity", title: "Application statuses: 2 new, 1 to match" }]);
    expect(issues[0]).toMatchObject({ severity: "warning", message: expect.stringContaining("Failed: daily-d.") });
  });

  it("a sync that changed nothing is stored as a warning and says nothing", async () => {
    behaviour["daily-a"] = async () => [];
    await runDailyTrackerSync({ config: { ...config, sources: config.sources.slice(0, 1) }, timezone: "UTC", now: "2026-12-04T15:00:00.000Z" });
    expect(listIssues()).toMatchObject([{ title: "Application status sync summary", severity: "warning" }]);
    expect(listNotificationEvents()).toEqual([]);
  });

  it("the same rows that match no gig are told once, not after every sync", async () => {
    const only = { ...config, sources: config.sources.slice(0, 1) };
    const pair = (company: string) => ["1", "2"].map((n) => seedGig({ sourceId: "daily-a", externalId: `${company}-${n}`, title: "Staff Engineer", company }));
    pair("Juniper Freight"); pair("Harbor Mills");
    const row = (company: string) => ({ company, title: "Staff Engineer", stageLabel: "Open" });
    const sync = async (day: number) => {
      await runDailyTrackerSync({ config: only, timezone: "UTC", now: `2026-12-0${day}T15:00:00.000Z` });
      return listNotificationEvents().map((e) => e.title);
    };
    behaviour["daily-a"] = async () => [row("Juniper Freight")];
    expect(await sync(4)).toEqual(["Application statuses: 1 to match"]);
    expect(await sync(5)).toHaveLength(1);
    behaviour["daily-a"] = async () => [row("Harbor Mills")];
    expect(await sync(6)).toHaveLength(2);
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

describe("what is recorded when no way of reading the board works", () => {
  const withCdp = {
    ...config,
    sources: [{ id: "daily-a", enabled: true, settings: { sessionStatePath: "/invented/session.json", cdpUrl: "http://127.0.0.1:9222" } }],
  } as unknown as Config;
  const outcome = async (attached: Error, saved: Error) => {
    behaviour["daily-a"] = async (source) => {
      throw source.settings?.cdpUrl ? attached : saved;
    };
    const summary = await runDailyTrackerSync({ config: withCdp, timezone: "UTC", now: "2026-12-04T15:00:00Z" });
    return { summary, run: latestTrackerRuns()[0]!.last };
  };

  it("no browser to attach to and a signed-out saved session is needs-sign-in", async () => {
    const { summary, run } = await outcome(new BrowserAttachError("could not attach"), new SessionAuthError("signed out"));
    expect(run).toMatchObject({ outcome: "needs-sign-in", error: "Attached browser: could not attach Saved session: signed out" });
    expect(summary).toMatchObject({ needsSignIn: ["daily-a"], needsHuman: [{ trackerId: "daily-a" }], failed: [] });
  });

  it("no browser to attach to and a broken page read is failed, with both reasons", async () => {
    const { summary, run } = await outcome(new BrowserAttachError("could not attach"), new Error("page shape changed"));
    expect(run).toMatchObject({ outcome: "failed", error: "Attached browser: could not attach Saved session: page shape changed" });
    expect(summary).toMatchObject({ needsSignIn: [], needsHuman: [], failed: [{ trackerId: "daily-a" }] });
  });

  it("a sign-in wall in the attached browser is needs-sign-in even when the saved session breaks another way", async () => {
    const { run } = await outcome(new SessionAuthError("signed out"), new Error("page shape changed"));
    expect(run.outcome).toBe("needs-sign-in");
  });

  it("only an unreachable browser, with no saved session, asks for a snapshot", async () => {
    const cdpOnly = { ...config, sources: [{ id: "daily-a", enabled: true, settings: { cdpUrl: "http://127.0.0.1:9222" } }] } as unknown as Config;
    behaviour["daily-a"] = async () => {
      throw new BrowserAttachError("could not attach");
    };
    expect(await runDailyTrackerSync({ config: cdpOnly, timezone: "UTC" })).toMatchObject({ needsSignIn: [], needsHuman: [{ trackerId: "daily-a" }], failed: [] });
    expect(latestTrackerRuns()[0]?.last.outcome).toBe("needs-human");
  });
});

it.each(["portunus", "pantheon"])("counts a %s-backed session, which has no path, as a saved session to try", async (sessionBackend) => {
  const vault = { ...config, sources: [{ id: "daily-a", enabled: true, settings: { sessionBackend } }] } as unknown as Config;
  const seen: unknown[] = [];
  behaviour["daily-a"] = async (source) => {
    seen.push(source.settings?.sessionBackend);
    return [];
  };
  expect(await runDailyTrackerSync({ config: vault, timezone: "UTC" })).toMatchObject({ synced: ["daily-a"], needsHuman: [] });
  expect(seen).toEqual([sessionBackend]);
});

describe("a tracker whose source works without signing in", () => {
  beforeAll(() => {
    registerTracker({ ...fake("daily-search"), isConfigured: (cfg) => typeof cfg.settings?.sessionStatePath === "string" });
  });
  const searchOnly = { ...config, sources: [{ id: "daily-search", enabled: true, settings: {} }] } as unknown as Config;

  it("is left out of the daily run while it has no way to sign in and no snapshot was imported", async () => {
    expect(await runDailyTrackerSync({ config: searchOnly, timezone: "UTC", now: "2026-12-04T15:00:00Z" })).toBeUndefined();
    expect(latestTrackerRuns()).toEqual([]);
    expect(listIssues()).toEqual([]);
  });

  it("is asked for a snapshot once one has been imported before", async () => {
    recordTrackerRun({ trackerId: "daily-search", outcome: "ok", ranAt: "2026-12-01T15:00:00Z" });
    expect(await runDailyTrackerSync({ config: searchOnly, timezone: "UTC", now: "2026-12-04T15:00:00Z" })).toMatchObject({
      needsHuman: [{ trackerId: "daily-search" }],
    });
    expect(latestTrackerRuns()[0]).toMatchObject({ last: { outcome: "needs-human" }, lastOk: { ranAt: "2026-12-01T15:00:00.000Z" } });
  });
});
