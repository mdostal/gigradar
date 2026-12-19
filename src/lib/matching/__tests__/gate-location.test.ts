import { describe, expect, it } from "vitest";
import { explainGate, locationVerdict } from "../gate";
import type { Gig, Needs, Profile } from "../../types";

const profile: Profile = { name: "Test", roles: [], skills: [], timezone: "America/New_York" } as unknown as Profile;
const needs = (locations?: string[]): Needs => ({
  engagementProfiles: [{ id: "frac", label: "Fractional", types: ["fractional"], minRate: 100, highRate: 200, maxHours: 20, maxHoursAtHighRate: 30, rateUnit: "hour" }],
  freshStageOnly: false,
  remoteOnly: true,
  ...(locations && { locations }),
}) as Needs;
const gig = (location?: string, remote?: boolean): Gig => ({
  sourceId: "t", externalId: "1", title: "Fractional CTO", url: "https://example.com/1",
  rate: { min: 150, max: 150, unit: "hour" }, weeklyHours: 10, employmentType: "fractional",
  ...(location !== undefined && { location }), ...(remote !== undefined && { remote }),
});

describe("locationVerdict (PANT-3060)", () => {
  const allowed = ["USA", "United States"];
  it("passes a location naming an allowed region", () => {
    expect(locationVerdict("Remote (USA only)", allowed).outcome).toBe("pass");
    expect(locationVerdict("New York, United States", allowed).outcome).toBe("pass");
  });
  it("fails a location naming another place", () => {
    expect(locationVerdict("UK (London)", allowed).outcome).toBe("fail");
    expect(locationVerdict("Berlin, Germany", allowed).outcome).toBe("fail");
    expect(locationVerdict("Melbourne, Australia", allowed).outcome).toBe("fail");
  });
  it("matches whole words only", () => {
    expect(locationVerdict("Melbourne, Australia", ["US"]).outcome).toBe("fail");
  });
  it("passes a placeless or missing location", () => {
    expect(locationVerdict("Remote", allowed).outcome).toBe("pass");
    expect(locationVerdict("Anywhere (Remote)", allowed).outcome).toBe("pass");
    expect(locationVerdict(undefined, allowed).outcome).toBe("pass");
  });
});

describe("gate location rule", () => {
  it("is absent when Needs.locations is unset", () => {
    expect(explainGate(gig("UK (London)"), needs(), profile).rules.find((r) => r.id === "location")).toBeUndefined();
  });
  it("fails a gig located outside the configured regions", () => {
    const result = explainGate(gig("Berlin, Germany", true), needs(["USA"]), profile);
    expect(result.pass).toBe(false);
    expect(result.rules.find((r) => r.id === "location")).toMatchObject({ outcome: "fail", blocking: true });
  });
  it("fails a hybrid gig under remoteOnly", () => {
    const result = explainGate(gig("USA (Remote)", false), needs(["USA"]), profile);
    expect(result.pass).toBe(false);
    expect(result.rules.find((r) => r.id === "remote")?.outcome).toBe("fail");
  });
});
