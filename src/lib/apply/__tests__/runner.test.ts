import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Config, EngagementProfile, Gig, RoleAreaConfig } from "../../types.js";
import { registerSource } from "../../sources/source.js";
import { VerificationChallengeError } from "../../sources/verification-challenge.js";
import { closeDb, getDb, getGig, listGigs, recordScan } from "../../store/index.js";
import { listSourceRuns } from "../../store/source-runs.js";
import { listIssues } from "../../notify/issues.js";
import { fillApplyQueue, lastQueueFill } from "../queue-fill.js";
import { importSourceSnapshot, runRadar } from "../runner.js";

// Exercises the REAL runner path (runRadar -> gate -> recordScan/store), not
// just the store's own prior unit tests (see src/lib/store/__tests__). The
// registered source below has id "braintrust" and implements the real
// `Source` contract, but its `fetch` is a controllable, network-free test
// double (set via `nextGigs` before each call) — this file never imports the
// real src/lib/sources/braintrust.ts, so there's no duplicate-id collision
// and no live network call.
let nextGigs: Gig[] = [];
registerSource({
  id: "braintrust",
  label: "Braintrust (test double)",
  auth: "none",
  async fetch(): Promise<Gig[]> {
    return nextGigs;
  },
});

// A second registered double that can be told to throw, standing in for a
// source whose session/API key expired (auth: "browser-session" | "api-key"
// in real life) — proves the runner surfaces the throw in errors[] and never
// silently treats it as a zero-result scan for delisting purposes.
let flakyShouldThrow = false;
let flakyGigs: Gig[] = [];
registerSource({
  id: "flaky",
  label: "Flaky (test double)",
  auth: "none",
  async fetch(): Promise<Gig[]> {
    if (flakyShouldThrow) throw new Error("flaky: simulated auth failure (expired session)");
    return flakyGigs;
  },
});

// A third registered double that throws VerificationChallengeError
// (verification-copilot epic) -- proves runner.ts's errors[] entry
// carries needsVerification/blockedUrl, distinct from a generic thrown
// Error (the "flaky" double above), without needing a real
// withBrowserSession() call or a real bot-detection page.
let verificationBlockedShouldThrow = false;
registerSource({
  id: "verification-blocked",
  label: "Verification-blocked (test double)",
  auth: "browser-session",
  async fetch(): Promise<Gig[]> {
    if (verificationBlockedShouldThrow) {
      throw new VerificationChallengeError("verification-blocked", "https://example.com/blocked-page");
    }
    return [];
  },
});

// scan-pipeline-per-source-timeout story (triage t-001, usability-and-
// completeness-audit epic): a fourth registered double whose `fetch()`
// NEVER settles -- neither resolves nor rejects -- standing in for the
// live-confirmed real hang (a bare Node `fetch()` with no `AbortSignal`,
// stalled against a dead TCP connection; see runner.ts's
// SOURCE_FETCH_TIMEOUT_MS doc comment for the controlled local
// reproduction that confirmed this). Proves runRadar()'s own per-source
// deadline (not this test file) is what rescues the cycle.
registerSource({
  id: "hung-source",
  label: "Hung (test double)",
  auth: "none",
  fetch(): Promise<Gig[]> {
    return new Promise<Gig[]>(() => {
      // Deliberately never resolves or rejects.
    });
  },
});

let tmpDir: string;
let dbPath: string;
let db: DatabaseSync;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gigradar-runner-test-"));
  dbPath = path.join(tmpDir, "gigs.db");
  db = getDb({ path: dbPath });
  nextGigs = [];
  flakyShouldThrow = false;
  flakyGigs = [];
  verificationBlockedShouldThrow = false;
});

afterEach(() => {
  closeDb();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

function makeConfig(roleArea?: RoleAreaConfig): Config {
  return {
    profile: { name: "Test User", roles: [], skills: [], timezone: "UTC" },
    groups: [
      {
        id: "g1",
        label: "Group 1",
        needs: {
          engagementProfiles: [
            {
              id: "any-hourly",
              label: "Any (hourly)",
              types: ["contract", "fractional", "contract-to-hire"],
              minRate: 0,
              highRate: 999_999,
              maxHours: 999,
              maxHoursAtHighRate: 999,
              rateUnit: "hour",
            },
            {
              id: "any-salaried",
              label: "Any (salaried)",
              types: ["full-time"],
              minRate: 0,
              highRate: 999_999_999,
              rateUnit: "year",
            },
          ],
          freshStageOnly: false,
          remoteOnly: false,
        },
        roleArea,
      },
    ],
    sources: [{ id: "braintrust", enabled: true }],
  };
}

function makeGig(externalId: string, title = "Senior Backend Engineer", sourceId = "braintrust"): Gig {
  return {
    sourceId,
    externalId,
    title,
    url: `https://app.usebraintrust.com/jobs/${externalId}/`,
  };
}

describe("runRadar + store integration", () => {
  it("run 1 persists every gig the source returns into the store", async () => {
    nextGigs = [makeGig("1", "Senior Backend Engineer"), makeGig("2", "Staff Platform Engineer")];

    const result = await runRadar(makeConfig(), { db });

    expect(result.errors).toEqual([]);
    expect(result.results).toHaveLength(2);
    // gate() applied to every gig (no filters set => everything passes).
    expect(result.passed).toHaveLength(2);

    const stored = listGigs({ sourceId: "braintrust" }, { db });
    expect(stored.map((g) => g.key).sort()).toEqual(["braintrust:1", "braintrust:2"]);
    expect(stored.every((g) => g.status === "new")).toBe(true);
    expect(stored.every((g) => g.unavailableSince === null)).toBe(true);
  });

  it("run 2 with the same data preserves status and firstSeen (not re-flagged new)", async () => {
    nextGigs = [makeGig("1"), makeGig("2")];
    await runRadar(makeConfig(), { db, now: "2026-01-01T00:00:00.000Z" });

    // A real product action between scans — the store must never undo this.
    db.prepare("UPDATE gigs SET status = 'applied' WHERE key = 'braintrust:1'").run();
    const firstSeenBefore = getGig("braintrust:1", { db })?.firstSeen;
    expect(firstSeenBefore).toBe("2026-01-01T00:00:00.000Z");

    // Second scan, same two gigs come back again.
    nextGigs = [makeGig("1"), makeGig("2")];
    const result = await runRadar(makeConfig(), { db, now: "2026-01-08T00:00:00.000Z" });

    expect(result.errors).toEqual([]);
    const after = getGig("braintrust:1", { db });
    expect(after?.status).toBe("applied"); // preserved, not reset to "new"
    expect(after?.firstSeen).toBe("2026-01-01T00:00:00.000Z"); // never moves
    expect(after?.lastSeen).toBe("2026-01-08T00:00:00.000Z"); // bumped
    expect(after?.unavailableSince).toBeNull(); // still available
  });

  it("flags a gig unavailable when Braintrust stops returning it while other Braintrust gigs persist", async () => {
    nextGigs = [makeGig("1", "Will Be Delisted"), makeGig("2", "Still Open")];
    await runRadar(makeConfig(), { db, now: "2026-01-01T00:00:00.000Z" });

    // Next scan: gig 1 is gone from Braintrust, but the source itself is
    // healthy — it still returns gig 2. This is the real-delisting case,
    // distinct from a source outage (which must never flag anything).
    nextGigs = [makeGig("2", "Still Open")];
    const result = await runRadar(makeConfig(), { db, now: "2026-01-02T00:00:00.000Z" });

    expect(result.errors).toEqual([]);
    expect(getGig("braintrust:1", { db })?.unavailableSince).toBe("2026-01-02T00:00:00.000Z");
    expect(getGig("braintrust:2", { db })?.unavailableSince).toBeNull(); // present this scan, untouched
  });

  it("surfaces a fetch throw (auth failure) in errors[] and never flags that source's gigs unavailable", async () => {
    const config = makeConfig();
    config.sources = [{ id: "flaky", enabled: true }];

    flakyGigs = [makeGig("1", "Flaky Gig One", "flaky"), makeGig("2", "Flaky Gig Two", "flaky")];
    await runRadar(config, { db, now: "2026-01-01T00:00:00.000Z" });
    expect(getGig("flaky:1", { db })).toBeDefined();

    // Second scan: the session expired — fetch throws instead of returning [].
    flakyShouldThrow = true;
    const result = await runRadar(config, { db, now: "2026-01-02T00:00:00.000Z" });

    expect(result.errors).toEqual([
      { sourceId: "flaky", message: "flaky: simulated auth failure (expired session)" },
    ]);
    expect(result.results).toEqual([]);
    // Not silently zero: the previously-stored gigs must NOT be flagged
    // unavailable just because this scan's fetch failed.
    expect(getGig("flaky:1", { db })?.unavailableSince).toBeNull();
    expect(getGig("flaky:2", { db })?.unavailableSince).toBeNull();
  });

  it("a VerificationChallengeError throw surfaces in errors[] with needsVerification:true and blockedUrl set (verification-copilot epic)", async () => {
    const config = makeConfig();
    config.sources = [{ id: "verification-blocked", enabled: true }];
    verificationBlockedShouldThrow = true;

    const result = await runRadar(config, { db });

    expect(result.errors).toEqual([
      {
        sourceId: "verification-blocked",
        message: 'gigradar: source "verification-blocked" hit a verification challenge at "https://example.com/blocked-page" — a human needs to clear it before this source can be scanned again.',
        needsVerification: true,
        blockedUrl: "https://example.com/blocked-page",
      },
    ]);
  });

  it("a plain thrown Error (not a VerificationChallengeError) never sets needsVerification/blockedUrl", async () => {
    const config = makeConfig();
    config.sources = [{ id: "flaky", enabled: true }];
    flakyShouldThrow = true;

    const result = await runRadar(config, { db });

    expect(result.errors[0]?.needsVerification).toBeUndefined();
    expect(result.errors[0]?.blockedUrl).toBeUndefined();
  });

  it("a hung source (fetch() never settles) times out and does not block sources scanned after it in the same cycle (scan-pipeline-per-source-timeout, triage t-001)", async () => {
    vi.useFakeTimers();
    try {
      const config = makeConfig();
      // "hung-source" is scanned FIRST -- proves the loop actually moves on
      // to braintrust afterward, rather than merely surfacing an error for
      // the hung one while everything else silently never ran either.
      config.sources = [
        { id: "hung-source", enabled: true },
        { id: "braintrust", enabled: true },
      ];
      nextGigs = [makeGig("1", "Still Reachable After The Hang")];

      const resultPromise = runRadar(config, { db });
      // Advance exactly the story's own documented per-source deadline --
      // proves the runner's OWN timeout fires (not merely that the test
      // waited long enough for something else to happen). Without a real
      // per-source timeout, this promise would never settle and the test
      // itself would hang/timeout.
      await vi.advanceTimersByTimeAsync(60_000);
      const result = await resultPromise;

      const hungError = result.errors.find((e) => e.sourceId === "hung-source");
      expect(hungError?.message).toBe('source "hung-source" timed out after 60000ms');
      // Distinguishable from a real thrown error (e.g. the "flaky" double's
      // auth-failure case above) -- never conflated with it.
      expect(hungError?.needsVerification).toBeUndefined();

      // The source scheduled AFTER the hung one still ran and its results
      // made it all the way through to both the in-memory result and the store.
      expect(result.results.some((r) => r.gig.externalId === "1")).toBe(true);
      expect(getGig("braintrust:1", { db })).toBeDefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it("an unregistered source id surfaces in errors[] without touching the store", async () => {
    nextGigs = [makeGig("1"), makeGig("2")];
    await runRadar(makeConfig(), { db, now: "2026-01-01T00:00:00.000Z" });

    const config = makeConfig();
    config.sources = [{ id: "does-not-exist", enabled: true }];
    const result = await runRadar(config, { db, now: "2026-01-02T00:00:00.000Z" });

    expect(result.errors).toEqual([{ sourceId: "does-not-exist", message: "no such registered source" }]);
    expect(result.results).toEqual([]);
    expect(getGig("braintrust:1", { db })?.unavailableSince).toBeNull();
    expect(getGig("braintrust:2", { db })?.unavailableSince).toBeNull();
  });
});

describe("runRadar: tiering integration", () => {
  const roleArea: RoleAreaConfig = {
    coreTitles: ["fractional cto"],
    keywords: ["kubernetes"],
    redKeywords: ["recruiter"],
  };

  it("computes a gig's tier via tier() and persists it through the full pipeline (gate -> tier -> store)", async () => {
    nextGigs = [
      makeGig("1", "Fractional CTO for a Seed-Stage Startup"), // core title -> green
      makeGig("2", "Technical Recruiter"), // red keyword, no core title -> red
      makeGig("3", "Marketing Copywriter"), // nothing matches -> yellow
    ];

    const result = await runRadar(makeConfig(roleArea), { db });

    expect(result.errors).toEqual([]);

    // In-memory MatchResult carries the tier.
    const byExternalId = new Map(result.results.map((r) => [r.gig.externalId, r]));
    expect(byExternalId.get("1")?.tier).toBe("green");
    expect(byExternalId.get("2")?.tier).toBe("red");
    expect(byExternalId.get("3")?.tier).toBe("yellow");

    // Persisted through the store's recordScan()/upsert path.
    expect(getGig("braintrust:1", { db })?.tier).toBe("green");
    expect(getGig("braintrust:2", { db })?.tier).toBe("red");
    expect(getGig("braintrust:3", { db })?.tier).toBe("yellow");
  });

  it("without a configured roleArea, every persisted gig tiers yellow (do-nothing default, not an error)", async () => {
    nextGigs = [makeGig("1", "Fractional CTO for a Seed-Stage Startup")];

    const result = await runRadar(makeConfig(undefined), { db });

    expect(result.errors).toEqual([]);
    expect(result.results[0]?.tier).toBe("yellow");
    expect(getGig("braintrust:1", { db })?.tier).toBe("yellow");
  });
});

describe("runRadar: engagement-profiles integration", () => {
  it("stamps gate()'s matchedProfiles onto both the in-memory MatchResult.gig and the persisted store row (same pattern as tier)", async () => {
    nextGigs = [makeGig("1", "Fractional CTO for a Seed-Stage Startup")];

    const result = await runRadar(makeConfig(), { db });

    expect(result.errors).toEqual([]);
    // makeConfig()'s Needs fixture (top of this file) has an "any-hourly"
    // profile that any unpriced/hourly gig matches.
    expect(result.results[0]?.gig.matchedProfileIds).toEqual(["any-hourly"]);
    expect(result.results[0]?.matchedProfiles).toEqual(["any-hourly"]);
    expect(getGig("braintrust:1", { db })?.matchedProfileIds).toEqual(["any-hourly"]);
  });
});

describe("runRadar: group-aware matching (multi-group-architecture epic, mga-3)", () => {
  const PASSING_PROFILE: EngagementProfile = {
    id: "any-hourly",
    label: "Any (hourly)",
    types: ["contract", "fractional", "contract-to-hire"],
    minRate: 0,
    highRate: 999_999,
    maxHours: 999,
    maxHoursAtHighRate: 999,
    rateUnit: "hour",
  };

  /** Group A always clears its gate and tiers green on "Fractional CTO" titles; group B's gate can never pass (no configured engagementProfiles) and always tiers yellow (no roleArea keywords configured). */
  function makeTwoGroupConfig(sourceGroupIds?: string[]): Config {
    return {
      profile: { name: "Test User", roles: [], skills: [], timezone: "UTC" },
      groups: [
        {
          id: "A",
          label: "Group A",
          needs: { engagementProfiles: [PASSING_PROFILE], freshStageOnly: false, remoteOnly: false },
          roleArea: { coreTitles: ["fractional cto"], keywords: [], redKeywords: [] },
        },
        {
          id: "B",
          label: "Group B",
          needs: { engagementProfiles: [], freshStageOnly: false, remoteOnly: false },
          roleArea: { coreTitles: [], keywords: [], redKeywords: [] },
        },
      ],
      sources: [{ id: "braintrust", enabled: true, ...(sourceGroupIds ? { groupIds: sourceGroupIds } : {}) }],
    };
  }

  it("single-group config (the common case immediately after Slice 1 ships): matchedGroupIds is exactly [that group's id] and matchedGroupTiers is {that group: same value as the flat tier column} — byte-identical to pre-multi-group behavior", async () => {
    const roleArea: RoleAreaConfig = { coreTitles: ["fractional cto"], keywords: [], redKeywords: [] };
    nextGigs = [makeGig("1", "Fractional CTO for a Seed-Stage Startup")];

    await runRadar(makeConfig(roleArea), { db });

    const stored = getGig("braintrust:1", { db });
    expect(stored?.tier).toBe("green");
    expect(stored?.matchedGroupIds).toEqual(["g1"]);
    expect(stored?.matchedGroupTiers).toEqual({ g1: stored?.tier });
  });

  it("two-group config, source unscoped (evaluated against every group): a gig that clears group A's gate but not group B's has matchedGroupIds ['A'], but matchedGroupTiers still records BOTH groups' tier results (informational, independent of pass/fail)", async () => {
    nextGigs = [makeGig("1", "Fractional CTO for a Seed-Stage Startup")];

    await runRadar(makeTwoGroupConfig(), { db });

    const stored = getGig("braintrust:1", { db });
    expect(stored?.matchedGroupIds).toEqual(["A"]); // B's gate can never pass (no engagementProfiles)
    expect(stored?.matchedGroupTiers).toEqual({ A: "green", B: "yellow" });
    // The flat/legacy columns stay anchored to the first in-scope group ("primary group").
    expect(stored?.tier).toBe("green");
  });

  it("a source scoped to groupIds: ['A'] is ONLY evaluated against group A, never group B, regardless of how many groups exist in config.groups", async () => {
    nextGigs = [makeGig("1", "Fractional CTO for a Seed-Stage Startup")];

    await runRadar(makeTwoGroupConfig(["A"]), { db });

    const stored = getGig("braintrust:1", { db });
    expect(stored?.matchedGroupIds).toEqual(["A"]);
    expect(stored?.matchedGroupTiers).toEqual({ A: "green" }); // B never evaluated -- no key for it at all
  });
});

describe("runRadar: customizable-tier-scoring", () => {
  const PASSING_PROFILE: EngagementProfile = {
    id: "any-hourly",
    label: "Any (hourly)",
    types: ["contract", "fractional", "contract-to-hire"],
    minRate: 0,
    highRate: 999_999,
    maxHours: 999,
    maxHoursAtHighRate: 999,
    rateUnit: "hour",
  };

  function makeScoreConfig(tierScoring: Config["groups"][number]["tierScoring"]): Config {
    return {
      profile: { name: "Test User", roles: [], skills: [], timezone: "UTC" },
      groups: [
        {
          id: "g1",
          label: "Group 1",
          needs: { engagementProfiles: [PASSING_PROFILE], freshStageOnly: false, remoteOnly: false },
          roleArea: { coreTitles: [], keywords: [], redKeywords: ["Fractional CTO"] }, // would keyword-tier RED
          tierScoring,
        },
      ],
      sources: [{ id: "braintrust", enabled: true }],
    };
  }

  it("persists matchScore/matchedGroupScores on every gig, regardless of tierScoring mode", async () => {
    nextGigs = [makeGig("1", "Fractional CTO for a Seed-Stage Startup")];

    await runRadar(makeScoreConfig(undefined), { db }); // default keyword mode

    const stored = getGig("braintrust:1", { db });
    expect(typeof stored?.matchScore).toBe("number");
    expect(stored?.matchedGroupScores).toEqual({ g1: stored?.matchScore });
  });

  it("score-threshold mode overrides the keyword classifier for the flat Gig.tier, not just the per-group tier", async () => {
    nextGigs = [makeGig("1", "Fractional CTO for a Seed-Stage Startup")]; // unpriced -> a real, computable score

    await runRadar(makeScoreConfig({ kind: "score-threshold", green: 0.1, yellow: 0.05 }), { db });

    const stored = getGig("braintrust:1", { db });
    // roleArea's redKeywords would have kept this RED under keyword tiering --
    // score-threshold mode overrides that for this group.
    expect(stored?.tier).toBe("green");
    expect(stored?.matchedGroupTiers).toEqual({ g1: "green" });
  });

  it("percentile mode ranks a new gig against the population of ALREADY-stored 'new' gigs for that group, fetched fresh each scan", async () => {
    // Cycle 1: seed two lower-scoring gigs (high weeklyHours -> low hoursScore -> low total score).
    nextGigs = [
      { sourceId: "braintrust", externalId: "low1", title: "Fractional CTO A", url: "https://example.test/low1", weeklyHours: 950 },
      { sourceId: "braintrust", externalId: "low2", title: "Fractional CTO B", url: "https://example.test/low2", weeklyHours: 900 },
    ];
    await runRadar(makeScoreConfig({ kind: "percentile", greenPercentile: 80, yellowPercentile: 40 }), { db });

    // Cycle 2: a NEW gig with a much better weeklyHours figure -> a real, higher score than both seeded gigs.
    nextGigs = [
      { sourceId: "braintrust", externalId: "high1", title: "Fractional CTO C", url: "https://example.test/high1", weeklyHours: 5 },
    ];
    await runRadar(makeScoreConfig({ kind: "percentile", greenPercentile: 80, yellowPercentile: 40 }), { db });

    const high = getGig("braintrust:high1", { db });
    // Ranks above both pre-existing scores -> 100th percentile -> green.
    expect(high?.tier).toBe("green");

    // Re-scanning one of the ORIGINAL low gigs now ranks it against the
    // (now 3-gig) population, including the newly-inserted high scorer --
    // proves the population is genuinely re-fetched each scan, not cached
    // from cycle 1.
    nextGigs = [
      { sourceId: "braintrust", externalId: "low1", title: "Fractional CTO A", url: "https://example.test/low1", weeklyHours: 950 },
    ];
    await runRadar(makeScoreConfig({ kind: "percentile", greenPercentile: 80, yellowPercentile: 40 }), { db });
    const low1 = getGig("braintrust:low1", { db });
    expect(low1?.tier).not.toBe("green"); // still the lowest (or tied-lowest) of the population
  });
});

describe("runRadar: rate-band-match-quality", () => {
  // rate-band-match-quality epic, match-band-pipeline-and-storage story.
  // A real, isolated scan through the ACTUAL runner -> group-match ->
  // recordScan/store pipeline -- not just match-band.ts's own pure-function
  // unit tests -- verified via a real getGig() read against a real (test)
  // sqlite database, same rigor as this file's own matchedGroupTiers/
  // matchedGroupScores integration tests above. $150/hr floor mirrors the
  // owner's real fractional-hourly group; 15% is the current
  // DEFAULT_NEAR_BAND_TOLERANCE_PCT this story's own provisional constant
  // uses until match-quality-settings-page wires a real per-group value.
  const FRACTIONAL_HOURLY_PROFILE: EngagementProfile = {
    id: "fractional-hourly",
    label: "Fractional/Hourly",
    types: ["contract", "fractional"],
    minRate: 150,
    highRate: 285,
    maxHours: 20,
    maxHoursAtHighRate: 40,
    rateUnit: "hour",
  };

  function makeBandConfig(): Config {
    return {
      profile: { name: "Test User", roles: [], skills: [], timezone: "UTC" },
      groups: [
        {
          id: "fractional-hourly",
          label: "Fractional / Hourly",
          needs: { engagementProfiles: [FRACTIONAL_HOURLY_PROFILE], freshStageOnly: false, remoteOnly: false },
        },
      ],
      sources: [{ id: "braintrust", enabled: true }],
    };
  }

  it("persists match_band/matched_group_bands correctly across a real scan for in-band, near-band, and out-of-band gigs", async () => {
    nextGigs = [
      { sourceId: "braintrust", externalId: "in-band-1", title: "Fractional CTO", url: "https://example.test/in-band-1", rate: { min: 200, unit: "hour" } },
      { sourceId: "braintrust", externalId: "near-band-1", title: "Fractional CTO", url: "https://example.test/near-band-1", rate: { min: 130, unit: "hour" } },
      // The real live example that triggered this epic: $50-60/hr against a $150 floor.
      { sourceId: "braintrust", externalId: "out-of-band-1", title: "AI Engineering Consultant - Part time", url: "https://example.test/out-of-band-1", rate: { min: 50, max: 60, unit: "hour" } },
    ];

    await runRadar(makeBandConfig(), { db });

    const inBand = getGig("braintrust:in-band-1", { db });
    expect(inBand?.matchBand).toBe("in-band");
    expect(inBand?.matchedGroupBands).toEqual({ "fractional-hourly": "in-band" });

    const nearBand = getGig("braintrust:near-band-1", { db });
    expect(nearBand?.matchBand).toBe("near-band");
    expect(nearBand?.matchedGroupBands).toEqual({ "fractional-hourly": "near-band" });

    const outOfBand = getGig("braintrust:out-of-band-1", { db });
    expect(outOfBand?.matchBand).toBe("out-of-band");
    expect(outOfBand?.matchedGroupBands).toEqual({ "fractional-hourly": "out-of-band" });
  });

  it("survives a re-scan (upsert path, not just the initial insert)", async () => {
    nextGigs = [{ sourceId: "braintrust", externalId: "1", title: "AI Engineering Consultant - Part time", url: "https://example.test/1", rate: { min: 50, unit: "hour" } }];
    await runRadar(makeBandConfig(), { db });
    expect(getGig("braintrust:1", { db })?.matchBand).toBe("out-of-band");

    // Re-scan the same gig at a real rate this time.
    nextGigs = [{ sourceId: "braintrust", externalId: "1", title: "AI Engineering Consultant - Part time", url: "https://example.test/1", rate: { min: 200, unit: "hour" } }];
    await runRadar(makeBandConfig(), { db });
    expect(getGig("braintrust:1", { db })?.matchBand).toBe("in-band");
  });

  it("is in-band for a gig with no published rate (matchProfiles()'s existing lenient pass)", async () => {
    nextGigs = [makeGig("1", "Fractional CTO")];
    await runRadar(makeBandConfig(), { db });
    expect(getGig("braintrust:1", { db })?.matchBand).toBe("in-band");
  });
});

describe("kind workday (#563)", () => {
  const workday = { id: "harbor-adjunct", enabled: true, kind: "workday" as const, settings: { host: "harborstate.wd5.myworkdayjobs.com", site: "Careers" } };
  const listPage = fs.readFileSync(path.join(__dirname, "..", "..", "sources", "__tests__", "fixtures", "workday-list-page.html"), "utf8");

  afterEach(() => vi.restoreAllMocks());

  it("reports a refused job list as needing a browser, with the list page and the import call, never as an empty board", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("", { status: 403 }));
    const config = { ...makeConfig(), sources: [workday] };

    const result = await runRadar(config, { db });

    expect(result.results).toEqual([]);
    expect(result.errors).toEqual([expect.objectContaining({
      sourceId: "harbor-adjunct", needsVerification: true, outcome: "needs-sign-in",
      blockedUrl: "https://harborstate.wd5.myworkdayjobs.com/Careers",
      pageUrls: ["https://harborstate.wd5.myworkdayjobs.com/Careers"],
      importCall: 'import_source_snapshot({ sourceId: "harbor-adjunct", listings })',
    })]);
    expect(listSourceRuns({ sourceId: "harbor-adjunct" }, { db })).toEqual([expect.objectContaining({ outcome: "headless-blocked", errorClass: "verification-challenge" })]);
  });

  it("reports settings that name no board as that source's error and scans the rest", async () => {
    nextGigs = [makeGig("1")];
    const config = { ...makeConfig(), sources: [{ ...workday, settings: { site: "Careers" } }, { id: "braintrust", enabled: true }] };

    const result = await runRadar(config, { db });

    expect(result.errors).toEqual([{ sourceId: "harbor-adjunct", message: expect.stringContaining("settings.host") }]);
    expect(getGig("braintrust:1", { db })).toBeDefined();
  });

  it("judges stored gigs of every source by the full config when a snapshot of one source starts the matching rules", async () => {
    const config = makeConfig();
    config.sources = [{ ...workday, enabled: false }, { id: "other", enabled: false, assumeEngagementType: "fractional" }];
    config.apply = { priorityLevels: [{ id: "part", label: "Part", unbanded: "include", engagement: { types: ["fractional"], unknownType: "exclude" } }] };
    recordScan([{ sourceId: "other", isFullScan: false, gigs: [{ ...makeGig("stored"), sourceId: "other" }] }], { db });
    await importSourceSnapshot(config, "harbor-adjunct", { html: listPage }, { db });
    expect(getGig("other:stored", { db })).toMatchObject({ priorityLevel: "part" });
  });

  it("imports the rows a signed-in browser read from the list page", async () => {
    const config = { ...makeConfig(), sources: [{ ...workday, enabled: false }] };

    const imported = await importSourceSnapshot(config, "harbor-adjunct", { html: listPage }, { db });

    expect(imported.found).toBe(2);
    expect(getGig("harbor-adjunct:JR1042", { db })).toMatchObject({ title: "Adjunct Instructor, Computer Science" });
  });
});

it("persists rule decisions after a scan, including digit-free reasons and title-only rows", async () => {
  const config = makeConfig();
  config.apply = { priorityLevels: [
    { id: "first", label: "First 123", titleKeywords: ["Backend"], unbanded: "include" },
    { id: "second", label: "Second", unbanded: "include" },
  ] };
  nextGigs = [
    { ...makeGig("a"), description: "Build services" },
    { ...makeGig("b", "Pilot"), description: "Fly aircraft" },
    makeGig("c"),
  ];
  expect((await runRadar(config, { db })).passed).toHaveLength(3);
  expect(getGig("braintrust:a", { db })).toMatchObject({ priorityLevel: "first", priorityLevelSource: "rule" });
  expect(getGig("braintrust:b", { db })).toMatchObject({ priorityLevel: "second", priorityLevelSource: "rule" });
  expect(getGig("braintrust:c", { db })).toMatchObject({
    priorityLevel: null, priorityLevelSource: "rule", unleveledCause: "title-only",
    priorityReasons: ["title-only import: not enough to place"],
  });
  expect(db.prepare("SELECT COUNT(*) AS n FROM gigs WHERE priority_reasons GLOB '*[0-9]*' AND json_extract(priority_reasons,'$.source')='rule'").get()).toEqual({ n: 0 });
});

it("adds priority columns on reopen without losing existing gigs", async () => {
  nextGigs = [makeGig("old")];
  await runRadar(makeConfig(), { db });
  db.exec("ALTER TABLE gigs DROP COLUMN priority_level; ALTER TABLE gigs DROP COLUMN priority_reasons");
  closeDb();
  db = getDb({ path: dbPath });
  expect(db.prepare("SELECT priority_level, priority_reasons FROM gigs WHERE key='braintrust:old'").get())
    .toEqual({ priority_level: null, priority_reasons: null });
  db.exec("UPDATE gigs SET priority_level='bad', priority_reasons='{'");
  expect(getGig("braintrust:old", { db })?.priorityLevel).toBeNull();
  expect(db.prepare("SELECT severity FROM issues WHERE source='priority:braintrust:old'").get()).toEqual({ severity: "warning" });
});

it("places stored gigs by the current matching rules at the start of a scan, judging every source by the full config", async () => {
  const config = makeConfig();
  config.sources = [...config.sources, { id: "other", enabled: false, assumeEngagementType: "fractional" }];
  config.apply = { priorityLevels: [{ id: "part", label: "Part", unbanded: "include", engagement: { types: ["fractional"], unknownType: "exclude" } }] };
  recordScan([{ sourceId: "other", isFullScan: false, gigs: [{ ...makeGig("stored"), sourceId: "other" }] }], { db });
  nextGigs = [];
  const narrowed = { ...config, sources: config.sources.filter((source) => source.id === "braintrust") };

  await runRadar(narrowed, { db }, { fullConfig: config });

  expect(getGig("other:stored", { db })).toMatchObject({ priorityLevel: "part", priorityLevelSource: "rule" });
});

it("scans even when the matching rules cannot run", async () => {
  recordScan([{ sourceId: "other", isFullScan: false, gigs: [{ ...makeGig("stored"), sourceId: "other" }] }], { db });
  db.exec("CREATE TRIGGER broken BEFORE INSERT ON matching_rules_runs BEGIN SELECT RAISE(ABORT, 'broken'); END");
  nextGigs = [makeGig("fresh")];
  expect((await runRadar(makeConfig(), { db })).results).toHaveLength(1);
  expect(getGig("braintrust:fresh", { db })).toBeDefined();
});

describe("the queue fill after a scan", () => {
  const filling = (queueFill: NonNullable<Config["apply"]>["queueFill"] = { enabled: true }): Config => ({
    ...makeConfig(), apply: { priorityLevels: [{ id: "all", label: "All", unbanded: "include" }], queueFill },
  });
  const rows = () => db.prepare("SELECT gig_key, state FROM apply_queue ORDER BY gig_key").all();
  const fresh = () => { nextGigs = [{ ...makeGig("fresh"), description: "Build services" }]; };
  const openIssues = () => listIssues({ open: true }, { db });

  it("queues what the scan found, judging gigs of every source by the full config", async () => {
    fresh();
    const config = filling();
    const full: Config = { ...config, sources: [...config.sources, { id: "flaky", enabled: false, groupIds: ["g2"] }],
      groups: [...config.groups, { ...config.groups[0]!, id: "g2", roleArea: { coreTitles: [], keywords: [], redKeywords: ["backend"] } }] };
    recordScan([{ sourceId: "flaky", isFullScan: false, gigs: [{ ...makeGig("red", "Backend Clerk", "flaky"), description: "Type." }] }], { db });
    db.prepare("UPDATE gigs SET priority_level = 'all', priority_reasons = '{\"source\":\"manual\",\"reasons\":[]}' WHERE source_id = 'flaky'").run();
    await runRadar(config, { db }, { fullConfig: full });
    expect(rows()).toEqual([{ gig_key: "braintrust:fresh", state: "queued" }]);
    expect(lastQueueFill({ db })).toMatchObject({ added: { all: 1 }, leftOut: { "red-title": 1 } });
  });

  it.each([[undefined], [{ enabled: false }]])("does nothing when it is %j", async (queueFill) => {
    fresh();
    const config = filling();
    config.apply!.queueFill = queueFill;
    await runRadar(config, { db });
    expect([rows(), lastQueueFill({ db }), openIssues()]).toEqual([[], null, []]);
  });

  it("does not run when no source was recorded", async () => {
    recordScan([{ sourceId: "braintrust", isFullScan: false, gigs: [makeGig("stored")] }], { db });
    flakyShouldThrow = true;
    await runRadar({ ...filling(), sources: [{ id: "flaky", enabled: true }] }, { db });
    expect(lastQueueFill({ db })).toBeNull();
  });

  it("keeps the scan whole when it fails, raises one issue, and closes it once a fill works", async () => {
    fresh();
    db.exec("CREATE TRIGGER broken BEFORE INSERT ON apply_queue BEGIN SELECT RAISE(ABORT, 'secret detail'); END");
    for (let i = 0; i < 2; i++) expect(await runRadar(filling(), { db })).toMatchObject({ results: [{}], errors: [], newlyInsertedKeys: i ? [] : ["braintrust:fresh"] });
    expect(openIssues()).toMatchObject([{ source: "queue-fill", severity: "warning" }]);
    expect(JSON.stringify(openIssues())).not.toContain("secret detail");
    expect([rows(), lastQueueFill({ db })]).toEqual([[], null]);
    db.exec("DROP TRIGGER broken");
    await runRadar(filling(), { db });
    expect([rows().length, openIssues()]).toEqual([1, []]);
  });

  it("turnGroup on two levels does not change the order", async () => {
    const levels = [{ id: "one", label: "One", titleKeywords: ["Backend"], unbanded: "include" as const }, { id: "two", label: "Two", unbanded: "include" as const }];
    nextGigs = [{ ...makeGig("b", "Pilot"), description: "Fly." }, { ...makeGig("a"), description: "Build." }];
    const config = filling();
    const withLevels = (turnGroup?: string): Config => ({ ...config, apply: { ...config.apply, priorityLevels: levels.map((level) => ({ ...level, ...(turnGroup && { turnGroup }) })) } });
    await runRadar({ ...withLevels(), apply: { ...withLevels().apply, queueFill: undefined } }, { db });
    const order = (c: Config) => { fillApplyQueue(c, { db }); return db.prepare("SELECT gig_key FROM apply_queue ORDER BY id").all(); };
    const plain = order(withLevels());
    expect(plain).toEqual([{ gig_key: "braintrust:a" }, { gig_key: "braintrust:b" }]);
    db.exec("DELETE FROM apply_queue");
    expect(order(withLevels("pair"))).toEqual(plain);
  });
});
