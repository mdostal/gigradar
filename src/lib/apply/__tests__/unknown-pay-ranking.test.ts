// Owner decision (#657): unknown pay must not lower a job. The queue ranks it
// on the rest of its fit, so a right-fit role with no posted pay goes ahead of
// the same role at a known low rate. Pure scoring on invented gigs.
import { describe, expect, it } from "vitest";

import type { StoredGig } from "../../store/types.js";
import type { Config } from "../../types.js";
import { scoreQueueCandidate } from "../pacing.js";

const NOW = "2026-12-10T15:00:00.000Z";

function config(privateFloor?: number): Config {
  return {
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

  it("a known figure under every floor is still left out", () => {
    const below = gig("below", { min: 90_000, max: 100_000, unit: "year" });
    expect(score(below, config(200_000))).toBe(-1000);
  });
});
