import { describe, expect, it } from "vitest";
import { explainGate, gate, milesBetween } from "../gate";
import type { Gig, Needs, Profile } from "../../types";

// Invented towns only (this repo is public): "Larkfield" is the home base,
// the other towns sit a known number of degrees of latitude away.
// One degree of latitude is about 69.1 miles.
const HOME = { city: "Larkfield", zip: "00011", lat: 40, lng: -83 };
const withHome: Profile = { name: "Test", roles: [], skills: [], timezone: "America/New_York", homeBase: HOME } as unknown as Profile;
const noHome: Profile = { name: "Test", roles: [], skills: [], timezone: "America/New_York" } as unknown as Profile;

const needs = (radiusMiles?: number): Needs => ({
  engagementProfiles: [{ id: "pt", label: "Part-time", types: ["part-time", "contract", "fractional"], minRate: 20, highRate: 60, maxHours: 40, maxHoursAtHighRate: 40, rateUnit: "hour" }],
  freshStageOnly: false,
  remoteOnly: false,
  ...(radiusMiles !== undefined && { radiusMiles }),
});

const gig = (opts: { geo?: { lat: number; lng: number }; remote?: boolean; location?: string } = {}): Gig => ({
  sourceId: "t", externalId: "1", title: "Shop Assistant", url: "https://example.com/1",
  rate: { min: 25, max: 25, unit: "hour" }, weeklyHours: 20, employmentType: "part-time",
  ...opts,
});

const distanceRule = (g: Gig, n: Needs, p: Profile) => explainGate(g, n, p).rules.find((r) => r.id === "distance");

describe("milesBetween", () => {
  it("is zero for the same point and ~69 mi per degree of latitude", () => {
    expect(milesBetween(HOME, HOME)).toBe(0);
    expect(milesBetween(HOME, { lat: 41, lng: -83 })).toBeCloseTo(69.1, 0);
  });
});

describe("gate distance rule (PANT-3981)", () => {
  it("is absent when Needs.radiusMiles is unset", () => {
    expect(distanceRule(gig({ geo: { lat: 45, lng: -83 } }), needs(), withHome)).toBeUndefined();
  });

  it("passes a gig inside the radius with the distance in the reason", () => {
    // "Brookmere", ~10 mi north of Larkfield.
    const r = distanceRule(gig({ geo: { lat: 40.145, lng: -83 }, location: "Brookmere" }), needs(25), withHome);
    expect(r).toMatchObject({ outcome: "pass", blocking: false });
    expect(r!.reason).toMatch(/^10 mi from Larkfield \(Brookmere\), limit 25 mi$/);
    expect(gate(gig({ geo: { lat: 40.145, lng: -83 } }), needs(25), withHome).pass).toBe(true);
  });

  it("fails a gig beyond the radius with a readable, blocking reason", () => {
    // "Quillton", ~35 mi south of Larkfield.
    const g = gig({ geo: { lat: 39.494, lng: -83 }, location: "Quillton" });
    const r = distanceRule(g, needs(25), withHome);
    expect(r).toMatchObject({ outcome: "fail", blocking: true });
    expect(r!.reason).toBe("35 mi from Larkfield (Quillton) — beyond your 25 mi radius");
    const result = gate(g, needs(25), withHome);
    expect(result.pass).toBe(false);
    expect(result.reasons).toContain("✗ 35 mi from Larkfield (Quillton) — beyond your 25 mi radius");
  });

  it("passes a remote gig with an info reason, even far away", () => {
    const g = gig({ geo: { lat: 47, lng: -100 }, remote: true });
    expect(distanceRule(g, needs(25), withHome)).toMatchObject({ outcome: "info", blocking: false, reason: expect.stringContaining("remote") });
    expect(gate(g, needs(25), withHome).pass).toBe(true);
  });

  it("passes a gig without coordinates with an info reason (never dropped silently)", () => {
    const g = gig({ location: "Fernvale" });
    expect(distanceRule(g, needs(25), withHome)).toMatchObject({ outcome: "info", blocking: false, reason: expect.stringContaining("no coordinates") });
    expect(gate(g, needs(25), withHome).pass).toBe(true);
  });

  it("passes with an info reason when the profile has no home base", () => {
    const g = gig({ geo: { lat: 45, lng: -83 } });
    expect(distanceRule(g, needs(25), noHome)).toMatchObject({ outcome: "info", reason: expect.stringContaining("home base") });
    expect(gate(g, needs(25), noHome).pass).toBe(true);
  });

  it("shows one decimal under 10 miles", () => {
    const r = distanceRule(gig({ geo: { lat: 40.05, lng: -83 } }), needs(5), withHome);
    expect(r).toMatchObject({ outcome: "pass", reason: "3.5 mi from Larkfield, limit 5 mi" });
  });
});
