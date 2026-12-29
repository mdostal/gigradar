import { expect, it } from "vitest";
import type { Config, Gig, Rate } from "../../types.js";
import { applicationPayUnit, bandPoint, draftPayTerms, postedAsk, privatePayPriority } from "../pay.js";

it("selects the requested band point and falls back to the only posted end", () => {
  const rate = { unit: "hour", min: 20, max: 60 } as const;
  expect(bandPoint(rate, "min")).toBe(20);
  expect(bandPoint(rate, "upper-mid")).toBe(50);
  expect(bandPoint(rate, "max")).toBe(60);
  expect(bandPoint({ unit: "hour", min: 20 }, "upper-mid")).toBe(20);
  expect(bandPoint({ unit: "hour", max: 60 }, "upper-mid")).toBe(60);
  expect(bandPoint(undefined, "upper-mid")).toBeUndefined();
});

// Expected values were recorded with commit 2548d370, before types were
// inferred: a guess from the title or the pay unit must never reach an ask.
it.each<[string, Rate, boolean, string, number | undefined, number | undefined, number, number, number]>([
  ["Platform Lead", { unit: "hour", min: 100, max: 120 }, false, "hour", 120, undefined, 155, 210_000, 1],
  ["Platform Lead", { unit: "hour", min: 100, max: 120 }, true, "hour", undefined, undefined, 155, 210_000, 0],
  ["Platform Lead", { unit: "year", min: 200_000, max: 220_000 }, false, "year", undefined, 220_000, 145, 230_000, 0],
  ["Platform Lead", { unit: "year", min: 200_000, max: 220_000 }, true, "hour", undefined, undefined, 155, 210_000, 0],
  ["Fractional Lead", { unit: "hour", min: 100, max: 120 }, false, "hour", 120, undefined, 155, 210_000, 1],
  ["Fractional Lead", { unit: "hour", min: 100, max: 120 }, true, "hour", undefined, undefined, 155, 210_000, 0],
  ["Fractional Lead", { unit: "year", min: 200_000, max: 220_000 }, false, "year", undefined, 220_000, 145, 230_000, 0],
  ["Fractional Lead", { unit: "year", min: 200_000, max: 220_000 }, true, "hour", undefined, undefined, 155, 210_000, 0],
])("builds the same pay ask as before types were inferred: %s %o flagged=%s", (title, rate, flagged, unit, hourPosted, yearPosted, hourlyAsk, annualAsk, priority) => {
  const gig: Gig = { sourceId: "board", externalId: "a", title, url: "https://example.org/a", rate, ...(flagged && { compAnomaly: {
    status: "flagged-unverified", originalRate: rate, source: "heuristic", triggers: [], reason: "test", checkedAt: "",
  } }) };
  const config: Pick<Config, "applicationTerms" | "groups" | "sources"> = {
    sources: [],
    applicationTerms: { hourlyAsk: 145, hourlyFloor: 90, annualFloor: 150_000, annualAsk: 210_000, availableWeeklyHours: 20 },
    groups: [{ id: "g", label: "G", needs: { freshStageOnly: false, remoteOnly: false, engagementProfiles: [
      { id: "h", label: "H", types: ["contract", "fractional"], minRate: 100, highRate: 200, maxHours: 20, maxHoursAtHighRate: 40, rateUnit: "hour", askRate: 155, privateFloor: 120 },
      { id: "y", label: "Y", types: ["full-time"], minRate: 180_000, highRate: 300_000, rateUnit: "year", askRate: 230_000 },
    ] } }],
  };
  expect(applicationPayUnit(gig)).toBe(unit);
  expect(postedAsk(gig, "hour")).toBe(hourPosted);
  expect(postedAsk(gig, "year")).toBe(yearPosted);
  expect(draftPayTerms(gig, config)).toEqual({ hourlyAsk, annualAsk, availableWeeklyHours: 20 });
  expect(privatePayPriority(gig, config)).toBe(priority);
});
