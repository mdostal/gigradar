import { describe, expect, it } from "vitest";
import { getAtsDriver, listAtsDrivers, registerAtsDriver, resolveAtsDriver } from "../registry.js";
import type { AtsDriver } from "../types.js";

function driver(id: string, host: string): AtsDriver {
  return {
    id,
    label: id,
    matches: (url) => new URL(url).hostname === host,
    snapshot: (_html, url) => ({ driverId: id, url, state: "form", questions: [], errors: [] }),
    plan: () => [],
    submitAction: () => null,
  };
}

describe("ATS driver registry", () => {
  it("registers a driver and finds it by id and by url", () => {
    registerAtsDriver(driver("test-ats-a", "jobs.a.example.com"));

    expect(getAtsDriver("test-ats-a")?.id).toBe("test-ats-a");
    expect(resolveAtsDriver("https://jobs.a.example.com/apply/1")?.id).toBe("test-ats-a");
    expect(listAtsDrivers().map((d) => d.id)).toContain("test-ats-a");
  });

  it("returns undefined when nothing is registered for the id or url", () => {
    expect(getAtsDriver("never-registered")).toBeUndefined();
    expect(resolveAtsDriver("https://nobody.example.com/")).toBeUndefined();
  });

  it("does not match (or throw) on a url a driver cannot parse", () => {
    registerAtsDriver(driver("test-ats-strict", "jobs.strict.example.com"));
    expect(resolveAtsDriver("not a url")).toBeUndefined();
  });

  it("throws on a duplicate id", () => {
    registerAtsDriver(driver("test-ats-dup", "jobs.dup.example.com"));
    expect(() => registerAtsDriver(driver("test-ats-dup", "other.example.com"))).toThrow(/duplicate ATS driver id/);
  });
});
