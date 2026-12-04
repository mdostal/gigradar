// Keeps the demo install (demo/demo-config.json + demo/demo-gigs.json, seeded
// by scripts/demo.ts, documented in docs/demo.md) valid and safe to record:
// the config parses against the real ConfigSchema, every identifier in it is
// visibly a sample, and the sample gigs still show both gate outcomes and
// every rejection reason the demo script points at.
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { ConfigSchema } from "../schema.js";
import { explainGate } from "../../matching/gate.js";
import type { Gig } from "../../types.js";

const DEMO_DIR = path.resolve(import.meta.dirname, "../../../../demo");
const rawConfig = fs.readFileSync(path.join(DEMO_DIR, "demo-config.json"), "utf8");
const rawGigs = fs.readFileSync(path.join(DEMO_DIR, "demo-gigs.json"), "utf8");

function demoConfig() {
  return ConfigSchema.parse(JSON.parse(rawConfig));
}

function demoGigs(): Gig[] {
  return (JSON.parse(rawGigs) as Record<string, unknown>[]).map(({ postedDaysAgo: _days, ...gig }) => ({ ...gig, sourceId: "demo-board" }) as Gig);
}

describe("demo config", () => {
  it("parses against the real ConfigSchema", () => {
    expect(ConfigSchema.safeParse(JSON.parse(rawConfig)).success).toBe(true);
  });

  it("holds no secret reference, resume or real contact detail", () => {
    const config = demoConfig();
    expect(rawConfig).not.toContain("env:");
    expect(config.applyProfile?.email).toMatch(/@example\.test$/);
    expect(config.applyProfile?.resumes).toBeUndefined();
    expect(config.applyProfile?.phone).toBeUndefined();
    expect(config.applyProfile?.linkedInUrl).toBeUndefined();
  });

  it("enables no source, so a sweep in the demo fetches nothing", () => {
    expect(demoConfig().sources.filter((source) => source.enabled)).toEqual([]);
  });

  it("shows the submit policy controls: dry run on, a daily cap, kill switch off", () => {
    const config = demoConfig();
    expect(config.submitPolicy?.dryRun).toBe(true);
    expect(config.submitPolicy?.dailyCap).toBeGreaterThan(0);
    expect(config.autoFire?.killSwitch).toBe(false);
  });
});

describe("demo gigs", () => {
  it("are all marked as samples and link only to example.test", () => {
    for (const gig of demoGigs()) {
      expect(gig.company).toMatch(/\(sample\)$/);
      expect(new URL(gig.url).hostname).toMatch(/(^|\.)example\.test$/);
      expect(gig.description).toMatch(/^Sample listing\./);
    }
    expect(rawGigs).not.toMatch(/@(?!example\.test)/);
  });

  it("pass and fail the demo profile's gate, one rejection per rule", () => {
    const config = demoConfig();
    const group = config.groups[0]!;
    const failedRules = new Set<string>();
    let passed = 0;
    for (const gig of demoGigs()) {
      const explanation = explainGate(gig, group.needs, config.profile, group.roleArea);
      if (explanation.pass) passed += 1;
      for (const rule of explanation.rules) {
        if (rule.outcome === "fail" && rule.blocking) failedRules.add(rule.id.startsWith("profile:") ? "rate-or-hours" : rule.id);
      }
    }
    expect(passed).toBeGreaterThanOrEqual(3);
    expect([...failedRules].sort()).toEqual(["engagement-type", "fresh-stage", "rate-or-hours", "remote", "role-fit"]);
  });
});
