// Search profiles (#660): one scan fetches a public board once and scores
// what it found separately for each active profile, in that profile's own
// store. Invented fixtures only.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { loadConfig } from "../../config/load.js";
import { saveConfig } from "../../config/save.js";
import { addProfile, pauseProfile } from "../../profiles/registry.js";
import { registerSource } from "../../sources/source.js";
import { closeDb, getGig } from "../../store/index.js";
import { runInProfile } from "../../store/profile-context.js";
import type { Gig } from "../../types.js";
import { runRadar, sharedFetchKey } from "../runner.js";

let fetches = 0;
const listing: Gig = {
  sourceId: "fixture-fanout-board",
  externalId: "job-1",
  title: "Contract data engineer",
  url: "https://example.com/jobs/job-1",
  rate: { min: 90, max: 90, unit: "hour" },
  employmentType: "contract",
  remote: true,
  description: "Remote contract work with Python, invented for tests.",
};
registerSource({
  id: "fixture-fanout-board",
  label: "Fan-out board (test double)",
  auth: "none",
  async fetch(): Promise<Gig[]> {
    fetches++;
    return [structuredClone(listing)];
  },
});

let tmpData: string;
let originalXdg: string | undefined;

beforeEach(() => {
  tmpData = fs.mkdtempSync(path.join(os.tmpdir(), "gigradar-runner-profiles-test-"));
  originalXdg = process.env.XDG_DATA_HOME;
  process.env.XDG_DATA_HOME = tmpData;
  fetches = 0;
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "log").mockImplementation(() => {});
});

afterEach(() => {
  closeDb();
  if (originalXdg === undefined) delete process.env.XDG_DATA_HOME;
  else process.env.XDG_DATA_HOME = originalXdg;
  fs.rmSync(tmpData, { recursive: true, force: true });
  vi.restoreAllMocks();
});

function group(minRate: number) {
  return {
    id: "g1",
    label: "Contract",
    needs: {
      engagementProfiles: [
        { id: "contract", label: "Contract", types: ["contract"], minRate, highRate: minRate * 2, maxHours: 40, maxHoursAtHighRate: 40, rateUnit: "hour" },
      ],
      freshStageOnly: false,
      remoteOnly: false,
    },
  };
}

function setUp(): string {
  const saved = saveConfig({
    profile: { name: "Owner Fixture", roles: ["Engineer"], skills: ["Python"], timezone: "UTC" },
    groups: [group(150)],
    sources: [{ id: "fixture-fanout-board", enabled: true }],
    researchGate: { applicationsMode: "off", fundingOutreachMode: "off" },
  });
  if (!saved.ok) throw new Error(saved.error);
  return addProfile({
    label: "Sam Fixture",
    person: { name: "Sam Fixture", roles: ["Engineer"], skills: ["Python"], timezone: "UTC" },
    groups: [group(60)],
    consent: { mayShare: ["name"] },
  }).id;
}

it("fetches a public board once and scores it per profile, each in its own store", async () => {
  const friend = setUp();
  const run = await runRadar(loadConfig());

  expect(fetches).toBe(1);
  expect(run.passed).toHaveLength(0); // below the owner's floor
  expect(run.profileRuns).toEqual([expect.objectContaining({ profileId: friend, label: "Sam Fixture", ok: true, passed: 1, newCount: 1 })]);
  const ownerCopy = getGig("fixture-fanout-board:job-1");
  const friendCopy = runInProfile(friend, () => getGig("fixture-fanout-board:job-1"));
  expect(ownerCopy).toBeDefined();
  expect(friendCopy).toBeDefined();
  expect(friendCopy!.matchedGroupIds).toEqual(["g1"]);
  expect(ownerCopy!.matchedGroupIds ?? []).toEqual([]);
});

it("fans out from the scheduler's cycle, but not from a single-source retry", async () => {
  const friend = setUp();
  const config = loadConfig();
  const retry = await runRadar(config, {}, { fullConfig: config });
  expect(retry.profileRuns ?? []).toEqual([]);
  const cycle = await runRadar(config, {}, { fullConfig: config, fanOut: true });
  expect(cycle.profileRuns).toEqual([expect.objectContaining({ profileId: friend, ok: true, passed: 1 })]);
});

it("skips a paused profile", async () => {
  const friend = setUp();
  pauseProfile(friend);
  const run = await runRadar(loadConfig());
  expect(fetches).toBe(1);
  expect(run.profileRuns ?? []).toEqual([]);
  expect(runInProfile(friend, () => getGig("fixture-fanout-board:job-1"))).toBeUndefined();
});

it("does not share a fetch whose settings carry a key", () => {
  const builtin = { id: "x", label: "x", auth: "none" as const, fetch: async () => [] };
  expect(sharedFetchKey({ id: "x", enabled: true }, builtin)).toEqual(expect.any(String));
  expect(sharedFetchKey({ id: "x", enabled: true, settings: { token: "env:FIXTURE_TOKEN" } }, builtin)).toBeUndefined();
  expect(sharedFetchKey({ id: "x", enabled: true }, { ...builtin, auth: "session" as never })).toBeUndefined();
});
