import { expect, it } from "vitest";
import type { Gig, PriorityLevel, SourceConfig } from "../../types.js";
import { assignPriorityLevel } from "../priority-level.js";

const gig: Gig = {
  title: "Pilot 7", description: "Flight on C++", sourceId: "board", externalId: "a", url: "https://example.org",
  rate: { unit: "hour", min: 20, max: 60 },
};
const top: PriorityLevel = { id: "top", label: "Top 42", rate: { unit: "hour", atLeast: 50 } };
const mid: PriorityLevel = { id: "mid", label: "Mid", unbanded: "include" };
function place(input: Gig, priorityLevels: PriorityLevel[], sources: SourceConfig[] = []) {
  const result = assignPriorityLevel(input, { apply: { priorityLevels }, sources, groups: [] });
  expect(result.reasons.join(" ")).not.toMatch(/[0-9]/);
  return result;
}

it("takes the first match, comparing upper-mid by default", () => {
  expect(place(gig, [top, mid]).levelId).toBe("top");
  expect(place(gig, [mid, top]).levelId).toBe("mid");
  expect(place(gig, [{ ...top, rate: { ...top.rate!, compareAt: "min" } }]).cause).toBe("below-floors");
  expect(place(gig, [{ ...top, rate: { ...top.rate!, compareAt: "max", atLeast: 60 } }]).levelId).toBe("top");
});

it("skips incompatible units even with unbanded inclusion and keeps the first rate failure", () => {
  const annual: Gig = { ...gig, rate: { unit: "year", min: 40000 } };
  const yearly: PriorityLevel = { ...mid, rate: { unit: "year", atLeast: 30000 } };
  const result = place(annual, [{ ...top, unbanded: "include" }, yearly]);
  expect(result.levelId).toBe("mid");
  expect(result.reasons[0]).toContain("not comparable");
  expect(place(gig, [yearly]).cause).toBe("not-comparable");
  expect(place(annual, [top, { ...mid, rate: { unit: "year", atLeast: 50000 } }]).cause).toBe("not-comparable");
  const monthly: Gig = { ...gig, rate: { unit: "month", min: 4330 } };
  expect(place(monthly, [top]).cause).toBe("not-comparable");
  expect(place({ ...monthly, weeklyHours: 20 }, [top]).levelId).toBe("top");
});

it("treats missing or flagged compensation as unbanded", () => {
  const flagged: Gig = { ...gig, compAnomaly: {
    status: "flagged-unverified", originalRate: gig.rate!, source: "manual", triggers: [], reason: "test", checkedAt: "",
  } };
  for (const input of [flagged, { ...gig, rate: undefined }]) {
    expect(place(input, [top]).cause).toBe("no-rate");
    expect(place(input, [top, mid]).levelId).toBe("mid");
  }
});

it("uses source defaults only for unknown types without modifying the gig", () => {
  const rule: PriorityLevel = { ...top, engagement: { types: ["contract"], unknownType: "exclude" } };
  const sources: SourceConfig[] = [{ id: "board", enabled: true, assumeEngagementType: "contract" }];
  expect(place(gig, [rule]).cause).toBe("unknown-type");
  const result = place(Object.freeze(gig), [rule], sources);
  expect(result.levelId).toBe("top");
  expect(result.reasons).toContain("assumed contract (source default)");
  expect(place({ ...gig, employmentType: "fractional" }, [rule], sources).cause).toBe("no-match");
});

it("matches literal whole words in both fields and checks group scope", () => {
  const rule = { ...top, titleKeywords: ["pilot 7"], descriptionKeywords: ["c++"], groupIds: ["air"] };
  const scoped = { ...gig, matchedGroupIds: ["air"] };
  expect(place(scoped, [rule]).levelId).toBe("top");
  expect(place({ ...scoped, title: "Copilot 7" }, [rule]).levelId).toBeNull();
  expect(place({ ...scoped, description: "C" }, [rule]).levelId).toBeNull();
  expect(place({ ...gig, matchedGroupIds: ["sea"] }, [rule]).levelId).toBeNull();
  expect(place(gig, []).cause).toBe("no-levels");
  expect(place({ ...gig, title: "" }, [mid]).levelId).toBeNull();
  const imported = { ...gig, assessment: "title-only" as const };
  expect(place(imported, [mid]).cause).toBe("title-only");
});
