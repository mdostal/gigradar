// Owner decision (#657): unknown pay must not lower a job. The queue ranks it
// on the rest of its fit, so a right-fit role with no posted pay goes ahead of
// the same role at a known low rate. Pure scoring on invented gigs.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { closeDb, getDb } from "../../store/db.js";
import { getPostingDetails, recordScan, updateGigPosting, withStoredPostingDetails } from "../../store/gigs.js";
import type { StoredGig } from "../../store/types.js";
import type { Config, Gig } from "../../types.js";
import { scoreQueueCandidate } from "../pacing.js";
import { queueRanking } from "../queue-ranking.js";

const NOW = "2026-12-10T15:00:00.000Z";

function config(privateFloor?: number): Config {
  return {
    profile: { roles: [], skills: [] },
    sources: [{ id: "src", enabled: true }],
    groups: [{
      id: "main", label: "Main",
      needs: {
        freshStageOnly: false, remoteOnly: false,
        engagementProfiles: [{
          id: "ft", label: "Full-time", types: ["full-time"], rateUnit: "year",
          minRate: 150_000, highRate: 300_000, maxHours: 40, maxHoursAtHighRate: 40,
          ...(privateFloor !== undefined && { privateFloor }),
        }],
      },
    }],
  } as unknown as Config;
}

function gig(externalId: string, rate?: StoredGig["rate"]): StoredGig {
  return {
    sourceId: "src", externalId, key: `src:${externalId}`, title: "Staff Engineer", url: `https://example.test/${externalId}`,
    firstSeen: NOW, lastSeen: NOW, status: "new", outcomeReason: null, outcomeNote: null, unavailableSince: null, reappearedAt: null,
    tier: "green", matchBand: "in-band", matchScore: 0.9, employmentType: "full-time", ...(rate && { rate }),
  } as StoredGig;
}

const score = (g: StoredGig, cfg: Config) =>
  scoreQueueCandidate({ payTop: g.rate?.max ?? null, hasDraft: false, createdAt: NOW, needsCheck: false }, g, cfg, Date.parse(NOW));

describe("unknown pay in the queue ranking", () => {
  const unknown = gig("unknown");
  const low = gig("low", { min: 155_000, max: 160_000, unit: "year" });

  it("with no private floor, ranks a right-fit role with no posted pay ahead of the same role at a known low rate", () => {
    expect(score(unknown, config())).toBeGreaterThan(score(low, config()));
  });

  it("under a private floor, stands with the jobs that clear it, ahead of a known rate under the floor", () => {
    const cfg = config(200_000);
    expect(score(unknown, cfg)).toBeGreaterThan(score(low, cfg));
    expect(score(unknown, cfg)).toBeGreaterThanOrEqual(100);
  });

  it("is not counted as zero pay: it scores as the same role whose pay matches the rest of its fit", () => {
    const cfg = config();
    // Fit 0.9 in-band caps at 1, freshness 1: unknown pay sits at the top of the weighted range.
    const top = gig("top", { min: 900_000, max: 1_000_000, unit: "year" });
    expect(score(unknown, cfg)).toBeCloseTo(score(top, cfg), 5);
  });

  it("under a private floor, ranks ahead of the same role at a known rate just above the floor", () => {
    const cfg = config(200_000);
    const above = gig("above", { min: 200_000, max: 205_000, unit: "year" });
    expect(score(unknown, cfg)).toBeGreaterThan(score(above, cfg));
  });

  it("apply.unknownPay lowest keeps the earlier ranking: unknown pay counts as zero (#749)", () => {
    const lowest = (floor?: number) => ({ ...config(floor), apply: { unknownPay: "lowest" } }) as Config;
    expect(score(unknown, lowest())).toBeLessThan(score(low, lowest()));
    expect(score(unknown, lowest(200_000))).toBeLessThan(100);
  });

  it("a known figure under every floor is still left out", () => {
    const below = gig("below", { min: 90_000, max: 100_000, unit: "year" });
    expect(score(below, config(200_000))).toBe(-1000);
  });
});

describe("unknown pay with only a private floor configured (no levels, no ranking)", () => {
  let tmpDir: string;
  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gigradar-unknown-pay-rank-"));
    vi.stubEnv("GIGRADAR_DB_PATH", path.join(tmpDir, "gigs.db"));
    vi.stubEnv("XDG_DATA_HOME", tmpDir);
    getDb();
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    closeDb();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("gives unknown pay the same queue priority as a known rate that clears the floor", () => {
    const base: Gig = { sourceId: "src", externalId: "x", title: "Staff Engineer", url: "https://example.test/x", employmentType: "full-time", tier: "green" };
    recordScan([{ sourceId: "src", gigs: [
      { ...base, externalId: "unknown", url: "https://example.test/unknown" },
      { ...base, externalId: "above", url: "https://example.test/above", rate: { min: 210_000, max: 230_000, unit: "year" } },
      { ...base, externalId: "below", url: "https://example.test/below", rate: { min: 90_000, max: 100_000, unit: "year" } },
    ] }]);
    const { priority } = queueRanking(config(200_000), {});
    expect(priority!("src:unknown", false)).toBe(1);
    expect(priority!("src:above", false)).toBe(1);
    expect(priority!("src:below", false)).toBe(-1);
    const lowest = queueRanking({ ...config(200_000), apply: { unknownPay: "lowest" } } as Config, {}).priority!;
    expect(lowest("src:unknown", false)).toBe(0);
    expect(lowest("src:above", false)).toBe(1);
  });
});

describe("pay an agent read on the page outlives a scan that shows none", () => {
  let tmpDir: string;
  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gigradar-posting-pay-"));
    vi.stubEnv("GIGRADAR_DB_PATH", path.join(tmpDir, "gigs.db"));
    vi.stubEnv("XDG_DATA_HOME", tmpDir);
    getDb();
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    closeDb();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("is stored apart from the board's columns, and fills a later scanned gig only where the listing posts nothing", () => {
    const scanned: Gig = { sourceId: "src", externalId: "p", title: "Staff Engineer", url: "https://example.test/p" };
    recordScan([{ sourceId: "src", gigs: [scanned] }]);
    updateGigPosting("src:p", { pay: { min: 220_000, unit: "year" }, engagementType: "full-time" }, { config: config() });
    const details = getPostingDetails("src:p");
    expect(details).toEqual({ pay: { min: 220_000, unit: "year" }, engagementType: "full-time" });
    expect(withStoredPostingDetails(scanned, details)).toMatchObject({ rate: { min: 220_000, unit: "year" }, employmentType: "full-time" });
    // A figure the listing does post wins.
    const posted = { ...scanned, rate: { min: 150, unit: "hour" as const }, employmentType: "contract" as const };
    expect(withStoredPostingDetails(posted, details)).toEqual(posted);
  });
});
