import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Config, Gig, MatchResult } from "../../types.js";
import { registerSource } from "../../sources/source.js";
import { closeDb, getDb } from "../../store/index.js";
import { runRadar } from "../runner.js";
import { assessGig } from "../assess.js";

// a-assess-gig-check-submit (PANT-3102): assessGig() was extracted from
// runRadar()'s per-gig body. The snapshot below was captured from the runner
// BEFORE the extraction; every scan after it must give the same gate, tier,
// band and group results for every gig, field by field.
let nextGigs: Gig[] = [];
registerSource({
  id: "assess-fixture",
  label: "Assess fixture (test double)",
  auth: "none",
  async fetch(): Promise<Gig[]> {
    return nextGigs;
  },
});

// The same listings through a source scoped to the score-tiered groups, so
// the primary group's flat tier comes from computeTier(), not tier().
registerSource({
  id: "assess-fixture-scoped",
  label: "Assess fixture, scoped (test double)",
  auth: "none",
  async fetch(): Promise<Gig[]> {
    return nextGigs.map((g) => ({ ...g, sourceId: "assess-fixture-scoped" }));
  },
});

let tmpDir: string;
let db: DatabaseSync;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gigradar-assess-regression-"));
  db = getDb({ path: path.join(tmpDir, "gigs.db") });
  nextGigs = [];
});

afterEach(() => {
  closeDb();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

const roleArea = {
  coreTitles: ["Fractional CTO", "Platform Engineer"],
  keywords: ["kubernetes", "typescript"],
  redKeywords: ["Sales", "Nurse"],
};

const needs = {
  engagementProfiles: [
    { id: "hourly", label: "Hourly", types: ["contract", "fractional", "contract-to-hire"] as const, minRate: 100, highRate: 180, maxHours: 30, maxHoursAtHighRate: 40, rateUnit: "hour" as const },
    { id: "salaried", label: "Salaried", types: ["full-time"] as const, minRate: 150_000, highRate: 250_000, rateUnit: "year" as const },
  ],
  freshStageOnly: false,
  remoteOnly: true,
};

function fixtureConfig(): Config {
  return {
    profile: { name: "Fixture", roles: ["Platform Engineer"], skills: ["TypeScript", "Kubernetes"], timezone: "UTC" },
    groups: [
      { id: "kw", label: "Keyword", needs: structuredClone(needs) as Config["groups"][number]["needs"], roleArea },
      { id: "thr", label: "Threshold", needs: structuredClone(needs) as Config["groups"][number]["needs"], roleArea, tierScoring: { kind: "score-threshold", green: 0.6, yellow: 0.3 } },
      { id: "pct", label: "Percentile", needs: structuredClone(needs) as Config["groups"][number]["needs"], tierScoring: { kind: "percentile", greenPercentile: 75, yellowPercentile: 40 } },
    ],
    sources: [{ id: "assess-fixture", enabled: true }, { id: "assess-fixture-scoped", enabled: true, groupIds: ["pct", "thr"] }],
  } as Config;
}

function fixtureGigs(): Gig[] {
  const base = (id: string, title: string, extra: Partial<Gig> = {}): Gig => ({
    sourceId: "assess-fixture", externalId: id, title, url: `https://example.test/jobs/${id}`, ...extra,
  });
  return [
    base("1", "Fractional CTO", { rate: { min: 150, max: 200, unit: "hour" }, employmentType: "fractional", remote: true, weeklyHours: 20, description: "Lead a TypeScript platform team." }),
    base("2", "Senior Platform Engineer", { rate: { min: 120, unit: "hour" }, employmentType: "contract", remote: true, description: "Kubernetes and TypeScript." }),
    base("3", "Sales Director", { rate: { min: 90, unit: "hour" }, employmentType: "contract", remote: true }),
    base("4", "Backend Engineer", { rate: { min: 200_000, max: 230_000, unit: "year" }, employmentType: "full-time", remote: true, description: "Node services on kubernetes." }),
    base("5", "Staff Engineer", { rate: { min: 60, unit: "hour" }, employmentType: "contract", remote: true }),
    base("6", "Platform Engineer (onsite)", { rate: { min: 160, unit: "hour" }, employmentType: "contract", remote: false, description: "Onsite only." }),
    base("7", "Engineering Manager", { employmentType: "full-time", remote: true }),
    base("8", "Nurse Practitioner", { rate: { min: 110, unit: "hour" }, employmentType: "contract", remote: true }),
    base("9", "Closed Platform Engineer", { closed: true }),
    base("10", "Fractional CTO", { rate: { min: 100, max: 175, unit: "hour" }, employmentType: "fractional", remote: true, weeklyHours: 45, description: "Typescript heavy." }),
  ];
}

function pinned(results: MatchResult[]) {
  return results.map((r) => ({
    key: `${r.gig.sourceId}:${r.gig.externalId}`,
    pass: r.pass,
    score: r.score,
    tier: r.tier,
    matchBand: r.matchBand,
    reasons: r.reasons,
    matchedProfiles: r.matchedProfiles,
    gigTier: r.gig.tier,
    matchScore: r.gig.matchScore,
    matchBandOnGig: r.gig.matchBand,
    matchedProfileIds: r.gig.matchedProfileIds,
    matchedGroupIds: r.gig.matchedGroupIds,
    matchedGroupTiers: r.gig.matchedGroupTiers,
    matchedGroupScores: r.gig.matchedGroupScores,
    matchedGroupBands: r.gig.matchedGroupBands,
    matchedGroupProfileIds: r.gig.matchedGroupProfileIds,
  }));
}

describe("scan output around assessGig", () => {
  it("is identical to the pre-extraction runner, gig by gig, over two scans", async () => {
    nextGigs = fixtureGigs();
    const first = await runRadar(fixtureConfig(), { db, now: "2026-12-01T00:00:00.000Z" });
    // A second scan reads the first one's scores as the percentile population.
    nextGigs = fixtureGigs();
    const second = await runRadar(fixtureConfig(), { db, now: "2026-12-02T00:00:00.000Z" });
    expect(first.errors).toEqual([]);
    await expect(JSON.stringify({ first: pinned(first.results), second: pinned(second.results) }, null, 2))
      .toMatchFileSnapshot("__snapshots__/assess-regression.scan.json");
  });

  it("assessGig gives the gate, tier, band and group tiers the scan stored", async () => {
    nextGigs = fixtureGigs();
    await runRadar(fixtureConfig(), { db, now: "2026-12-01T00:00:00.000Z" });
    const config = fixtureConfig();
    // Same population the second scan reads, so the percentile group agrees.
    nextGigs = fixtureGigs();
    const scan = await runRadar(config, { db, now: "2026-12-02T00:00:00.000Z" });
    for (const r of scan.results.filter((m) => !m.gig.closed)) {
      const input = fixtureGigs().find((g) => g.externalId === r.gig.externalId)!;
      const a = assessGig(input, config, { db });
      expect({ tier: a.tier, band: a.band, groupTiers: a.groupTiers, score: a.score, pass: a.gate.pass })
        .toEqual({ tier: r.tier, band: r.matchBand, groupTiers: r.gig.matchedGroupTiers, score: r.gig.matchScore, pass: r.gate?.pass ?? a.gate.pass });
      expect(a.assessment).toBe(input.description ? "full" : "title-only");
    }
  });
});
