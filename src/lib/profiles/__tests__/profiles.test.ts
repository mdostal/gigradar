// Search profiles (#660): each person's search keeps its own config, keys,
// sessions, resumes, answers and store, and nothing of one profile reaches
// another. All names and values here are invented fixtures.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { evaluateAutoFire } from "../../apply/autofire.js";
import { recallAnswers, rememberAnswer } from "../../apply/answer-memory.js";
import { getConfigPath, getEnvPath, loadConfig, resolveEnvString } from "../../config/load.js";
import { readRawConfig, saveConfig } from "../../config/save.js";
import { sessionStatePathFor } from "../../auth/session-capture.js";
import { getResumeDir, saveResume } from "../../documents/resume-store.js";
import { closeDb, getDb, getGig, listGigs, recordScan } from "../../store/index.js";
import { getDefaultDataDir } from "../../store/path.js";
import { activeProfileId, DEFAULT_PROFILE_ID, pinProfile, runInProfile, setProcessProfile } from "../../store/profile-context.js";
import type { Gig, SourceConfig } from "../../types.js";
import { addProfile, isProfilePaused, listProfiles, pauseProfile, removeProfile, resumeProfile, shareableSources } from "../registry.js";
import { suggestProfileMatches } from "../suggest.js";
import { installFakePortunus, fakePortunusEnv } from "../../auth/__tests__/helpers/fake-portunus.js";
import { storeTokenSet, type OAuthProvider } from "../../auth/oauth2.js";
import { openSessionBackend } from "../../auth/session-store.js";

let tmpData: string;
let originalXdg: string | undefined;

beforeEach(() => {
  tmpData = fs.mkdtempSync(path.join(os.tmpdir(), "gigradar-profiles-test-"));
  originalXdg = process.env.XDG_DATA_HOME;
  process.env.XDG_DATA_HOME = tmpData;
  // Removal asks Portunus for the profile's entries; never reach the host's own vault.
  vi.stubEnv("PATH", path.join(tmpData, "no-host-binaries"));
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
  closeDb();
  if (originalXdg === undefined) delete process.env.XDG_DATA_HOME;
  else process.env.XDG_DATA_HOME = originalXdg;
  delete process.env.FIXTURE_OWNER_TOKEN;
  delete process.env.FIXTURE_FRIEND_TOKEN;
  fs.rmSync(tmpData, { recursive: true, force: true });
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

function group(minRate: number, id = "g1") {
  return {
    id,
    label: "Contract",
    needs: {
      engagementProfiles: [
        { id: "contract", label: "Contract", types: ["contract", "fractional"], minRate, highRate: minRate * 2, maxHours: 40, maxHoursAtHighRate: 40, rateUnit: "hour" },
      ],
      freshStageOnly: false,
      remoteOnly: false,
    },
  };
}

const ownerSources: SourceConfig[] = [
  { id: "fixture-board", enabled: true },
  { id: "fixture-signed-in", enabled: true },
  { id: "fixture-keyed", enabled: true, settings: { apiKey: "env:FIXTURE_OWNER_TOKEN" } },
  { id: "fixture-mail", kind: "imap-mailbox", enabled: true },
];
const auth: Record<string, string> = { "fixture-board": "none", "fixture-signed-in": "session", "fixture-keyed": "none", "fixture-mail": "none" };
const authOf = (id: string) => auth[id];

function saveOwnerConfig(minRate = 150): void {
  const saved = saveConfig({
    profile: { name: "Owner Fixture", roles: ["Fractional CTO"], skills: ["TypeScript"], timezone: "UTC" },
    groups: [group(minRate)],
    sources: ownerSources,
    researchGate: { applicationsMode: "off", fundingOutreachMode: "off" },
  });
  if (!saved.ok) throw new Error(saved.error);
}

function addFriend(minRate = 60) {
  return addProfile({
    label: "Robin Example",
    person: { name: "Robin Example", roles: ["Data engineer"], skills: ["Python"], timezone: "UTC" },
    groups: [group(minRate)],
    consent: { mayShare: ["name", "resume", "rate"], note: "agreed in writing (fixture)" },
    authOf,
  });
}

function gig(externalId: string, rate: number, overrides: Partial<Gig> = {}): Gig {
  return {
    sourceId: "fixture-board",
    externalId,
    title: "Contract engineer",
    url: `https://example.com/jobs/${externalId}`,
    rate: { min: rate, max: rate, unit: "hour" },
    employmentType: "contract",
    remote: true,
    description: "A remote contract role with Python and TypeScript, invented for tests.",
    ...overrides,
  };
}

describe("adding a profile", () => {
  it("starts in manual mode with no auto-fire rules and records the consent", () => {
    saveOwnerConfig();
    const friend = addFriend();
    expect(friend).toMatchObject({ id: "robin-example", label: "Robin Example", status: "active", isDefault: false });
    expect(friend.consent).toMatchObject({ recordedBy: "owner", mayShare: ["name", "resume", "rate"], note: "agreed in writing (fixture)" });
    const raw = runInProfile(friend.id, () => readRawConfig());
    expect(raw.submitPolicy).toEqual({ default: "manual" });
    expect(raw.autoFire).toEqual({ killSwitch: false, rules: [] });
    expect(raw.profile).toMatchObject({ name: "Robin Example" });
    expect(listProfiles().map((p) => p.id)).toEqual([DEFAULT_PROFILE_ID, "robin-example"]);
  });

  it("copies only the owner's public, sign-in-free, keyless sources", () => {
    saveOwnerConfig();
    const friend = addFriend();
    const raw = runInProfile(friend.id, () => readRawConfig());
    expect((raw.sources as { id: string }[]).map((s) => s.id)).toEqual(["fixture-board"]);
    expect(shareableSources(ownerSources, authOf).map((s) => s.id)).toEqual(["fixture-board"]);
  });

  it("refuses a profile without a consent record, a duplicate id, or the owner's id", () => {
    saveOwnerConfig();
    expect(() => addProfile({ label: "No Consent", person: { name: "X", roles: [], skills: [], timezone: "UTC" }, groups: [group(50)], consent: { mayShare: [" "] }, authOf })).toThrow(/mayShare/);
    addFriend();
    expect(() => addFriend()).toThrow(/already exists/);
    expect(() => addProfile({ id: "owner", label: "Owner", person: { name: "X", roles: [], skills: [], timezone: "UTC" }, groups: [group(50)], consent: { mayShare: ["name"] }, authOf })).toThrow(/install's own/);
  });

  it("leaves the default profile's paths unchanged", () => {
    saveOwnerConfig();
    expect(activeProfileId()).toBe(DEFAULT_PROFILE_ID);
    expect(getDefaultDataDir()).toBe(path.join(tmpData, "gigradar"));
    const friend = addFriend();
    expect(runInProfile(friend.id, () => getConfigPath())).toBe(path.join(tmpData, "gigradar", "profiles", friend.id, "config.json"));
  });
});

describe("isolation between profiles", () => {
  it("never lets one profile resolve another's keys, and never puts a profile's .env into process.env", () => {
    saveOwnerConfig();
    const friend = addFriend();
    process.env.FIXTURE_OWNER_TOKEN = "owner-fixture-value";
    runInProfile(friend.id, () => fs.writeFileSync(getEnvPath(), "FIXTURE_FRIEND_TOKEN=friend-fixture-value\n", { mode: 0o600 }));

    expect(runInProfile(friend.id, () => resolveEnvString("env:FIXTURE_FRIEND_TOKEN", "test"))).toBe("friend-fixture-value");
    expect(process.env.FIXTURE_FRIEND_TOKEN).toBeUndefined();
    expect(() => resolveEnvString("env:FIXTURE_FRIEND_TOKEN", "test")).toThrow(/FIXTURE_FRIEND_TOKEN/);
    expect(() => runInProfile(friend.id, () => resolveEnvString("env:FIXTURE_OWNER_TOKEN", "test"))).toThrow(/FIXTURE_OWNER_TOKEN/);
  });

  it("keeps answers, resumes and sessions in each profile's own directory", () => {
    saveOwnerConfig();
    const friend = addFriend();
    rememberAnswer({ topic: "salary expectation", question: "What rate do you expect?", answer: "owner fixture answer" });
    const ownerResume = saveResume(Buffer.from("owner fixture resume"), "text/plain");

    runInProfile(friend.id, () => {
      expect(recallAnswers()).toEqual([]);
      expect(fs.existsSync(path.join(getResumeDir(), `${ownerResume.id}.enc`))).toBe(false);
      expect(sessionStatePathFor("fixture-board")).toBe(path.join(tmpData, "gigradar", "profiles", friend.id, "fixture-board-session.json"));
      rememberAnswer({ topic: "notice period", question: "When can you start?", answer: "friend fixture answer" });
      saveResume(Buffer.from("friend fixture resume"), "text/plain");
    });

    expect(recallAnswers().map((a) => a.answer)).toEqual(["owner fixture answer"]);
    expect(fs.readdirSync(getResumeDir())).toEqual([`${ownerResume.id}.enc`]);
    expect(sessionStatePathFor("fixture-board")).toBe(path.join(tmpData, "gigradar", "fixture-board-session.json"));
  });

  it("stores the same gig once per profile, deduplicated within each", () => {
    saveOwnerConfig();
    const friend = addFriend();
    recordScan([{ sourceId: "fixture-board", gigs: [gig("one", 200)] }]);
    runInProfile(friend.id, () => {
      expect(listGigs()).toEqual([]);
      recordScan([{ sourceId: "fixture-board", gigs: [gig("one", 200)] }]);
      recordScan([{ sourceId: "fixture-board", gigs: [gig("one", 200)] }]);
      expect(listGigs()).toHaveLength(1);
    });
    expect(listGigs()).toHaveLength(1);
  });

  it("refuses every submission for a paused profile and allows the decision again once resumed", () => {
    saveOwnerConfig();
    const friend = addFriend();
    pauseProfile(friend.id);
    expect(isProfilePaused(friend.id)).toBe(true);
    const decision = runInProfile(friend.id, () => {
      recordScan([{ sourceId: "fixture-board", gigs: [gig("one", 200)] }]);
      return evaluateAutoFire("fixture-board:one", loadConfig());
    });
    expect(decision.fired).toBe(false);
    expect(decision.reasons.join(" ")).toMatch(/paused/);
    resumeProfile(friend.id);
    const after = runInProfile(friend.id, () => evaluateAutoFire("fixture-board:one", loadConfig()));
    expect(after.reasons.join(" ")).not.toMatch(/paused/);
    expect(() => pauseProfile(DEFAULT_PROFILE_ID)).toThrow(/cannot be paused/);
  });
});

describe("removing a profile", () => {
  it("deletes that person's data and needs the id repeated", () => {
    saveOwnerConfig();
    const friend = addFriend();
    const dir = runInProfile(friend.id, () => {
      recordScan([{ sourceId: "fixture-board", gigs: [gig("one", 200)] }]);
      rememberAnswer({ topic: "notice period", question: "When can you start?", answer: "friend fixture answer" });
      return getDefaultDataDir();
    });
    expect(fs.existsSync(path.join(dir, "gigs.db"))).toBe(true);

    expect(() => removeProfile(friend.id, "wrong")).toThrow(/confirm/);
    expect(() => runInProfile(friend.id, () => removeProfile(friend.id, friend.id))).toThrow(/active/);
    expect(removeProfile(friend.id, friend.id)).toEqual({ id: friend.id, deletedDir: dir, removedVaultSessions: [] });
    expect(fs.existsSync(dir)).toBe(false);
    expect(listProfiles().map((p) => p.id)).toEqual([DEFAULT_PROFILE_ID]);
    expect(() => removeProfile(DEFAULT_PROFILE_ID, DEFAULT_PROFILE_ID)).toThrow(/cannot be removed/);
  });
  it("deletes the person's Portunus sign-ins and mail tokens, and keeps the owner's", async () => {
    const fake = installFakePortunus(tmpData);
    for (const [k, v] of Object.entries(fakePortunusEnv(fake))) vi.stubEnv(k, v);
    saveOwnerConfig();
    const friend = addFriend();
    const state = { cookies: [], origins: [] };
    await openSessionBackend("fixture-signed-in", "portunus").write(state);
    await runInProfile(friend.id, () => openSessionBackend("fixture-signed-in", "portunus").write(state));
    await runInProfile(friend.id, () =>
      storeTokenSet({ id: "fixtureprov" } as OAuthProvider, "fixture-mail", { accessToken: "friend-fixture", refreshToken: "r", expiresAt: 0, scope: "" }, "portunus"));

    const result = removeProfile(friend.id, friend.id);
    expect(result.removedVaultSessions.sort()).toEqual(["fixture-signed-in", "oauth-fixtureprov-fixture-mail"]);
    expect(fake.entries()).toEqual(["fixture-signed-in gigradar"]);
  });
  function breakPortunus(): void {
    const binDir = path.join(tmpData, "broken-bin");
    fs.mkdirSync(binDir);
    fs.writeFileSync(path.join(binDir, "portunus"), "#!/bin/sh\nexit 3\n", { mode: 0o755 });
    vi.stubEnv("PATH", binDir);
  }
  function setSources(id: string, sources: SourceConfig[]): string {
    return runInProfile(id, () => {
      const saved = saveConfig({ ...readRawConfig(), sources } as Parameters<typeof saveConfig>[0]);
      if (!saved.ok) throw new Error(saved.error);
      return getDefaultDataDir();
    });
  }
  it.each([
    ["sets Portunus", { id: "fixture-signed-in", enabled: true, settings: { sessionBackend: "portunus" } }],
    ["signs in without naming where", { id: "fixture-signed-in", enabled: true }],
  ])("deletes nothing when Portunus cannot be asked and a source %s, so the owner can retry", (_, source) => {
    breakPortunus();
    saveOwnerConfig();
    const friend = addFriend();
    const dir = setSources(friend.id, [source as SourceConfig]);

    expect(() => removeProfile(friend.id, friend.id)).toThrow(/could not list Portunus sessions/);
    expect(fs.existsSync(dir)).toBe(true);
    expect(listProfiles().map((p) => p.id)).toContain(friend.id);
  });
  it("removes a person whose sign-ins are all kept elsewhere even when Portunus cannot be asked", () => {
    breakPortunus();
    saveOwnerConfig();
    const friend = addFriend();
    const dir = setSources(friend.id, [
      { id: "fixture-signed-in", enabled: true, settings: { sessionBackend: "local" } },
      { id: "fixture-vaulted", enabled: true, settings: { sessionBackend: "pantheon" } },
    ]);

    expect(removeProfile(friend.id, friend.id).removedVaultSessions).toEqual([]);
    expect(fs.existsSync(dir)).toBe(false);
    expect(listProfiles().map((p) => p.id)).not.toContain(friend.id);
  });
  it("forgets the removed person's keys and never recreates their folder", () => {
    saveOwnerConfig();
    const friend = addFriend();
    const dir = runInProfile(friend.id, () => {
      fs.writeFileSync(getEnvPath(), "FIXTURE_FRIEND_TOKEN=friend-fixture-value\n", { mode: 0o600 });
      expect(resolveEnvString("env:FIXTURE_FRIEND_TOKEN", "test")).toBe("friend-fixture-value");
      return getDefaultDataDir();
    });
    removeProfile(friend.id, friend.id);

    expect(() => runInProfile(friend.id, () => getDb())).toThrow(/does not exist/);
    expect(fs.existsSync(dir)).toBe(false);

    const again = addFriend();
    expect(again.id).toBe(friend.id);
    expect(() => runInProfile(again.id, () => resolveEnvString("env:FIXTURE_FRIEND_TOKEN", "test"))).toThrow(/FIXTURE_FRIEND_TOKEN/);
  });
});

describe("switching profiles on the dashboard", () => {
  it("does not move work already under way", async () => {
    saveOwnerConfig();
    const friend = addFriend();
    try {
      const seen = pinProfile(async () => {
        await new Promise((resolve) => setTimeout(resolve, 5));
        return activeProfileId();
      });
      setProcessProfile(friend.id);
      expect(await seen).toBe(DEFAULT_PROFILE_ID);
      expect(activeProfileId()).toBe(friend.id);
    } finally {
      setProcessProfile(DEFAULT_PROFILE_ID);
    }
  });
});

describe("suggesting a gig to another profile", () => {
  it("names the profiles a gig fits better, with only their verdict", () => {
    saveOwnerConfig(150);
    const friend = addFriend(60);
    recordScan([{ sourceId: "fixture-board", gigs: [gig("mid", 90)] }]);
    const report = suggestProfileMatches("fixture-board:mid");
    expect(report.current).toMatchObject({ profileId: DEFAULT_PROFILE_ID, pass: false });
    expect(report.suggestions).toHaveLength(1);
    expect(report.suggestions[0]).toMatchObject({ profileId: friend.id, label: "Robin Example", pass: true, fitsBetter: true });
    expect(Object.keys(report.suggestions[0]!).sort()).toEqual(["fitsBetter", "label", "pass", "profileId", "score", "tier"]);
    // Suggesting stores nothing in the other profile.
    expect(runInProfile(friend.id, () => getGig("fixture-board:mid"))).toBeUndefined();
  });

  it("skips paused profiles", () => {
    saveOwnerConfig(150);
    const friend = addFriend(60);
    pauseProfile(friend.id);
    recordScan([{ sourceId: "fixture-board", gigs: [gig("mid", 90)] }]);
    expect(suggestProfileMatches("fixture-board:mid").suggestions).toEqual([]);
  });
});
