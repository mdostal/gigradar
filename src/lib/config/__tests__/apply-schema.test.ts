// Config.apply (PANT-1863): per-platform daily caps and the attempt maximum.
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { ApplyConfigSchema, ConfigSchema } from "../schema.js";

const EXAMPLE = JSON.parse(fs.readFileSync(path.resolve(import.meta.dirname, "../../../../config.example.json"), "utf8")) as Record<string, unknown>;

describe("Config.apply schema", () => {
  it("is optional: a config without it still validates", () => {
    const { apply: _omitted, ...without } = EXAMPLE;
    expect(ConfigSchema.safeParse(without).success).toBe(true);
  });

  it("accepts per-platform daily caps and an attempt maximum", () => {
    const result = ConfigSchema.safeParse({
      ...EXAMPLE,
      apply: { rateLimits: { "linkedin-easy-apply": { perDay: 25 }, greenhouse: { perDay: 100 } }, maxAttempts: 5 },
    });
    expect(result.success).toBe(true);
    expect(result.success && result.data.apply).toEqual({
      rateLimits: { "linkedin-easy-apply": { perDay: 25 }, greenhouse: { perDay: 100 } },
      maxAttempts: 5,
    });
  });

  it("accepts an empty object and a cap of zero (a platform switched off for now)", () => {
    expect(ApplyConfigSchema.safeParse({}).success).toBe(true);
    expect(ApplyConfigSchema.safeParse({ rateLimits: { lever: { perDay: 0 } } }).success).toBe(true);
  });

  it("accepts reserveBuffer, resetWindow, pacing, and ranking settings", () => {
    const apply = {
      rateLimits: {
        "linkedin-easy-apply": { perDay: 35, reserveBuffer: 3, resetWindow: "utc-day" as const },
      },
      pacing: {
        runsPerDay: 4,
        spreadAcrossRuns: true,
        carryoverUnused: true,
        runAfterScan: true,
        slotTimes: ["08:00", "11:00", "14:00", "17:00"],
      },
      ranking: {
        rescoreBeforeApply: true,
        freshnessBoostHours: 12,
        fitWeight: 0.45,
        payWeight: 0.3,
        freshnessWeight: 0.25,
        payAnchorAnnual: 250_000,
        staleDecayAfterDays: 3,
        evictAfterDays: 7,
        minFitScore: 0.35,
        evictRedAndOutOfBand: true,
      },
    };
    const result = ConfigSchema.safeParse({ ...EXAMPLE, apply });
    expect(result.success).toBe(true);
    expect(result.success && result.data.apply).toEqual(apply);
  });

  it("accepts pay check limits, each optional", () => {
    for (const payCheck of [{}, { hourlyAbove: 2_000 }, { hourlyAbove: 2_000, monthlyAbove: 100_000, annualAbove: 4_000_000 }]) {
      const result = ConfigSchema.safeParse({ ...EXAMPLE, apply: { payCheck } });
      expect(result.success && result.data.apply).toEqual({ payCheck });
    }
  });

  it.each([
    ["a zero pay check limit", { payCheck: { hourlyAbove: 0 } }],
    ["an unknown pay check key", { payCheck: { hourlyBelow: 5 } }],
    ["a negative cap", { rateLimits: { lever: { perDay: -1 } } }],
    ["a fractional cap", { rateLimits: { lever: { perDay: 1.5 } } }],
    ["a negative reserve buffer", { rateLimits: { lever: { perDay: 35, reserveBuffer: -1 } } }],
    ["an invalid reset window", { rateLimits: { lever: { perDay: 35, resetWindow: "weekly" } } }],
    ["a cap that is not an object", { rateLimits: { lever: 40 } }],
    ["an unknown key on a limit", { rateLimits: { lever: { perDay: 5, perHour: 1 } } }],
    ["an empty platform id", { rateLimits: { "": { perDay: 5 } } }],
    ["a zero attempt maximum", { maxAttempts: 0 }],
    ["out-of-range runsPerDay", { pacing: { runsPerDay: 0 } }],
    ["invalid pacing slotTime", { pacing: { slotTimes: ["25:99"] } }],
    ["out-of-range minFitScore", { ranking: { minFitScore: 1.5 } }],
    ["a zero pay anchor", { ranking: { payAnchorAnnual: 0 } }],
    ["an unknown key", { rateLimit: {} }],
  ])("rejects %s", (_label, apply) => {
    expect(ApplyConfigSchema.safeParse(apply).success).toBe(false);
    expect(ConfigSchema.safeParse({ ...EXAMPLE, apply }).success).toBe(false);
  });
});

it("validates ordered priority levels, nested filters and source assumptions", () => {
  const level = {
    id: "top-tier", label: "Top", engagement: { types: ["contract"], unknownType: "include" },
    rate: { unit: "hour", compareAt: "upper-mid", atLeast: 50 }, unbanded: "exclude",
    titleKeywords: ["Pilot"], descriptionKeywords: ["flight"], groupIds: ["air"],
  };
  const valid = (priorityLevels: unknown[]) => ConfigSchema.safeParse({
    ...EXAMPLE, sources: [{ id: "board", enabled: true, assumeEngagementType: "contract" }],
    apply: { priorityLevels, unleveled: "hold" },
  }).success;
  expect(valid([level])).toBe(true);
  expect(valid([level, level])).toBe(false);
  expect(valid(Array.from({ length: 11 }, (_, i) => ({ ...level, id: "level-" + i })))).toBe(false);
  for (const edit of [{ typo: true }, { id: "Not slug" }, { label: " " }, { label: "x".repeat(41) },
    { rate: { ...level.rate, extra: true } }, { rate: { ...level.rate, atLeast: "[redacted]" } }]) {
    expect(valid([{ ...level, ...edit }])).toBe(false);
  }
});

it("accepts submit-mode eligible levels only when they name a configured priority level (#540)", () => {
  const level = { id: "top", label: "Top" };
  const parse = (eligibleLevels: unknown, priorityLevels?: unknown[]) => ConfigSchema.safeParse({
    ...EXAMPLE, apply: priorityLevels ? { priorityLevels } : undefined, submitPolicy: { default: "auto", eligibleLevels },
  });
  expect(parse({ auto: ["top"], graduated: [] }, [level]).success).toBe(true);
  const unknown = parse({ auto: ["missing"] }, [level]);
  expect(unknown.success).toBe(false);
  expect(unknown.error?.issues).toEqual([expect.objectContaining({ path: ["submitPolicy", "eligibleLevels", "auto", 0], message: "Select a configured priority level" })]);
  expect(parse({ graduated: ["top"] }).success).toBe(false);
  expect(parse({ manual: ["top"] }, [level]).success).toBe(false);
});

it("accepts apply.payNotPostedBefore only when it names a configured priority level", () => {
  const parse = (apply: unknown) => ConfigSchema.safeParse({ ...EXAMPLE, apply });
  const priorityLevels = [{ id: "top", label: "Top" }];
  expect(parse({ priorityLevels, payNotPostedBefore: "top" }).success).toBe(true);
  expect(parse({ priorityLevels, payNotPostedBefore: "missing" }).error?.issues)
    .toEqual([expect.objectContaining({ path: ["apply", "payNotPostedBefore"], message: "Select a configured priority level" })]);
  expect(parse({ payNotPostedBefore: "top" }).success).toBe(false);
});

it("accepts queueFill with levels that exist, and turnGroup on levels", () => {
  const priorityLevels = [{ id: "top", label: "Top", turnGroup: "side-by-side" }, { id: "part", label: "Part", turnGroup: "side-by-side" }];
  const parse = (queueFill: unknown, levels: unknown[] = priorityLevels) => ConfigSchema.safeParse({ ...EXAMPLE, apply: { priorityLevels: levels, queueFill } });
  for (const queueFill of [undefined, { enabled: false }, { enabled: true, levels: ["part", "top"], perRun: 5, includePayNotPosted: false }]) {
    const result = parse(queueFill);
    expect(result.success && result.data.apply).toEqual({ priorityLevels, ...(queueFill && { queueFill }) });
  }
  expect(parse({ enabled: true, levels: ["top", "gone"] }).error?.issues)
    .toEqual([expect.objectContaining({ path: ["apply", "queueFill", "levels", 1], message: "Select a configured priority level" })]);
  for (const bad of [{}, { enabled: true, perRun: 0 }, { enabled: true, perRun: 1.5 }, { enabled: true, limit: 3 }]) expect(parse(bad).success).toBe(false);
  expect(parse(undefined, [{ id: "top", label: "Top", turnGroup: "Side by side" }]).success).toBe(false);
});
