import { describe, expect, it } from "vitest";
import type { StoredGig } from "@/lib/store";
import { comparePicksRank, compareTierRank, sortGigs } from "../dashboard-sort";

function makeGig(overrides: Partial<StoredGig> & { key: string }): StoredGig {
  return {
    sourceId: "src-a",
    externalId: overrides.key,
    title: "Fractional CTO",
    url: `https://example.test/${overrides.key}`,
    status: "new",
    outcomeReason: null,
    outcomeNote: null,
    firstSeen: "2026-01-01T00:00:00.000Z",
    lastSeen: "2026-01-01T00:00:00.000Z",
    unavailableSince: null,
    reappearedAt: null,
    ...overrides,
  };
}

describe("sortGigs", () => {
  it("sort === null returns the gigs unchanged (a fresh copy, same order)", () => {
    const gigs = [makeGig({ key: "1" }), makeGig({ key: "2" })];
    const result = sortGigs(gigs, null);
    expect(result.map((g) => g.key)).toEqual(["1", "2"]);
    expect(result).not.toBe(gigs);
  });

  it("source: ascending alphabetical", () => {
    const gigs = [makeGig({ key: "1", sourceId: "wellfound" }), makeGig({ key: "2", sourceId: "ateam" })];
    const result = sortGigs(gigs, { field: "source", direction: "asc" });
    expect(result.map((g) => g.key)).toEqual(["2", "1"]);
  });

  it("source: descending reverses it", () => {
    const gigs = [makeGig({ key: "1", sourceId: "wellfound" }), makeGig({ key: "2", sourceId: "ateam" })];
    const result = sortGigs(gigs, { field: "source", direction: "desc" });
    expect(result.map((g) => g.key)).toEqual(["1", "2"]);
  });

  it("title: ascending alphabetical", () => {
    const gigs = [makeGig({ key: "1", title: "VP Engineering" }), makeGig({ key: "2", title: "Fractional CTO" })];
    const result = sortGigs(gigs, { field: "title", direction: "asc" });
    expect(result.map((g) => g.key)).toEqual(["2", "1"]);
  });

  it("company: missing company always sorts last, in both directions", () => {
    const gigs = [
      makeGig({ key: "1", company: "Zebra Inc" }),
      makeGig({ key: "2", company: undefined }),
      makeGig({ key: "3", company: "Acme" }),
    ];
    expect(sortGigs(gigs, { field: "company", direction: "asc" }).map((g) => g.key)).toEqual(["3", "1", "2"]);
    expect(sortGigs(gigs, { field: "company", direction: "desc" }).map((g) => g.key)).toEqual(["1", "3", "2"]);
  });

  it("tier: ascending is green < yellow < red < untiered, NOT alphabetical", () => {
    const gigs = [
      makeGig({ key: "1", tier: "red" }),
      makeGig({ key: "2", tier: undefined }),
      makeGig({ key: "3", tier: "green" }),
      makeGig({ key: "4", tier: "yellow" }),
    ];
    const result = sortGigs(gigs, { field: "tier", direction: "asc" });
    expect(result.map((g) => g.key)).toEqual(["3", "4", "1", "2"]);
  });

  it("tier: descending is red < yellow < green, untiered still last", () => {
    const gigs = [
      makeGig({ key: "1", tier: "green" }),
      makeGig({ key: "2", tier: undefined }),
      makeGig({ key: "3", tier: "red" }),
    ];
    const result = sortGigs(gigs, { field: "tier", direction: "desc" });
    expect(result.map((g) => g.key)).toEqual(["3", "1", "2"]);
  });

  it("status: follows the lifecycle order (new -> applied -> interview -> archived -> ignored), not alphabetical", () => {
    const gigs = [
      makeGig({ key: "1", status: "ignored" }),
      makeGig({ key: "2", status: "new" }),
      makeGig({ key: "3", status: "interview" }),
    ];
    const result = sortGigs(gigs, { field: "status", direction: "asc" });
    expect(result.map((g) => g.key)).toEqual(["2", "3", "1"]);
  });

  it("rate: sorts by rate.min, missing rate sorts last", () => {
    const gigs = [
      makeGig({ key: "1", rate: { min: 300, unit: "hour" } }),
      makeGig({ key: "2", rate: undefined }),
      makeGig({ key: "3", rate: { min: 150, unit: "hour" } }),
    ];
    const result = sortGigs(gigs, { field: "rate", direction: "asc" });
    expect(result.map((g) => g.key)).toEqual(["3", "1", "2"]);
  });

  it("rate: a gig with only rate.max (no min) sorts by missing min, not by max", () => {
    const gigs = [
      makeGig({ key: "1", rate: { min: 100, unit: "hour" } }),
      makeGig({ key: "2", rate: { max: 500, unit: "hour" } }),
    ];
    const result = sortGigs(gigs, { field: "rate", direction: "asc" });
    expect(result.map((g) => g.key)).toEqual(["1", "2"]);
  });

  it("score: numeric ascending, missing sorts last", () => {
    const gigs = [
      makeGig({ key: "1", matchScore: 0.41 }),
      makeGig({ key: "2", matchScore: undefined }),
      makeGig({ key: "3", matchScore: 0.1 }),
    ];
    const result = sortGigs(gigs, { field: "score", direction: "asc" });
    expect(result.map((g) => g.key)).toEqual(["3", "1", "2"]);
  });

  it("score: a real score of 0 sorts ahead of a missing score, in either direction", () => {
    const gigs = [makeGig({ key: "1", matchScore: undefined }), makeGig({ key: "2", matchScore: 0 })];
    expect(sortGigs(gigs, { field: "score", direction: "asc" }).map((g) => g.key)).toEqual(["2", "1"]);
    expect(sortGigs(gigs, { field: "score", direction: "desc" }).map((g) => g.key)).toEqual(["2", "1"]);
  });

  it("weeklyHours: numeric ascending, missing sorts last", () => {
    const gigs = [
      makeGig({ key: "1", weeklyHours: 40 }),
      makeGig({ key: "2", weeklyHours: undefined }),
      makeGig({ key: "3", weeklyHours: 10 }),
    ];
    const result = sortGigs(gigs, { field: "weeklyHours", direction: "asc" });
    expect(result.map((g) => g.key)).toEqual(["3", "1", "2"]);
  });

  it("firstSeen: ISO 8601 lexicographic order matches chronological order", () => {
    const gigs = [
      makeGig({ key: "1", firstSeen: "2026-03-01T00:00:00.000Z" }),
      makeGig({ key: "2", firstSeen: "2026-01-15T00:00:00.000Z" }),
      makeGig({ key: "3", firstSeen: "2026-02-10T00:00:00.000Z" }),
    ];
    const result = sortGigs(gigs, { field: "firstSeen", direction: "asc" });
    expect(result.map((g) => g.key)).toEqual(["2", "3", "1"]);
  });

  it("is a stable sort -- equal-rank gigs keep their relative input order", () => {
    const gigs = [
      makeGig({ key: "1", tier: "green" }),
      makeGig({ key: "2", tier: "green" }),
      makeGig({ key: "3", tier: "green" }),
    ];
    const result = sortGigs(gigs, { field: "tier", direction: "asc" });
    expect(result.map((g) => g.key)).toEqual(["1", "2", "3"]);
  });
});

// new-domain-group-live-verification story. Standalone coverage for the
// exact ranking logic compareByField("tier", ...) above delegates to --
// dashboard-client.tsx's Tier column needs this directly (not via
// compareByField, which only ever sees the flat StoredGig.tier) to sort by
// dashboard-filter.ts's resolveDisplayTier(gig, groupId) instead, the real
// fix for a non-primary group's giglist page sorting/displaying the WRONG
// group's tier.
describe("compareTierRank", () => {
  it("ascending: green < yellow < red", () => {
    expect(compareTierRank("green", "yellow", "asc")).toBeLessThan(0);
    expect(compareTierRank("yellow", "red", "asc")).toBeLessThan(0);
    expect(compareTierRank("green", "red", "asc")).toBeLessThan(0);
  });

  it("descending reverses green/yellow/red", () => {
    expect(compareTierRank("green", "yellow", "desc")).toBeGreaterThan(0);
  });

  it("undefined (untiered) always sorts last, regardless of direction", () => {
    expect(compareTierRank(undefined, "red", "asc")).toBeGreaterThan(0);
    expect(compareTierRank("red", undefined, "asc")).toBeLessThan(0);
    expect(compareTierRank(undefined, "red", "desc")).toBeGreaterThan(0);
    expect(compareTierRank("red", undefined, "desc")).toBeLessThan(0);
  });

  it("both undefined is a tie", () => {
    expect(compareTierRank(undefined, undefined, "asc")).toBe(0);
  });

  it("equal tiers are a tie", () => {
    expect(compareTierRank("green", "green", "asc")).toBe(0);
  });
});

// gigs-picks-rank-by-score story. Live-confirmed real bug this closes: a
// single un-scored, recently-seen gig outranked a $200-250/hr fractional
// CTO contract scoring 0.41 -- the highest real matchScore in the owner's
// own database -- purely because Today's Picks sorted by firstSeen alone.
describe("comparePicksRank", () => {
  it("ranks by the top posted pay across units before looking at match score", () => {
    const hourly = makeGig({ key: "hourly", rate: { min: 100, max: 250, unit: "hour" }, matchScore: 0.1 });
    const annual = makeGig({ key: "annual", rate: { max: 300_000, unit: "year" }, matchScore: 0.2 });
    const monthly = makeGig({ key: "monthly", rate: { min: 30_000, unit: "month" }, matchScore: 0.3 });
    const unpriced = makeGig({ key: "unpriced", rate: undefined, matchScore: 0.9 });
    expect([unpriced, annual, hourly, monthly].sort(comparePicksRank).map((gig) => gig.key))
      .toEqual(["hourly", "monthly", "annual", "unpriced"]);
  });

  it("ranks a higher matchScore first, even when it was seen earlier", () => {
    const weak = makeGig({ key: "weak", matchScore: 0.1, firstSeen: "2026-09-14T00:00:00.000Z" });
    const strong = makeGig({ key: "strong", matchScore: 0.41, firstSeen: "2026-08-22T00:00:00.000Z" });
    const result = [weak, strong].sort(comparePicksRank);
    expect(result.map((g) => g.key)).toEqual(["strong", "weak"]);
  });

  it("falls back to most-recently-seen first when scores are equal", () => {
    const older = makeGig({ key: "older", matchScore: 0.3, firstSeen: "2026-08-01T00:00:00.000Z" });
    const newer = makeGig({ key: "newer", matchScore: 0.3, firstSeen: "2026-09-01T00:00:00.000Z" });
    const result = [older, newer].sort(comparePicksRank);
    expect(result.map((g) => g.key)).toEqual(["newer", "older"]);
  });

  it("a missing matchScore always sorts below any real score, even a real score of 0", () => {
    const zeroScored = makeGig({ key: "zero", matchScore: 0, firstSeen: "2026-01-01T00:00:00.000Z" });
    const unscored = makeGig({ key: "unscored", matchScore: undefined, firstSeen: "2026-09-01T00:00:00.000Z" });
    const result = [unscored, zeroScored].sort(comparePicksRank);
    expect(result.map((g) => g.key)).toEqual(["zero", "unscored"]);
  });

  it("two unscored gigs fall back to exactly the old firstSeen-only ordering", () => {
    const older = makeGig({ key: "older", firstSeen: "2026-08-01T00:00:00.000Z" });
    const newer = makeGig({ key: "newer", firstSeen: "2026-09-01T00:00:00.000Z" });
    const result = [older, newer].sort(comparePicksRank);
    expect(result.map((g) => g.key)).toEqual(["newer", "older"]);
  });
});
