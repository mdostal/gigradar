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
  expect(place(monthly, [top]).cause).toBe("hours-unknown");
  expect(place({ ...monthly, weeklyHours: 20 }, [top]).levelId).toBe("top");
});

it("treats missing compensation as unbanded", () => {
  const input = { ...gig, rate: undefined };
  expect(place(input, [top]).cause).toBe("no-rate");
  expect(place(input, [top, mid]).levelId).toBe("mid");
});

const flagged = (rate: NonNullable<Gig["rate"]>): Gig => ({ ...gig, rate, compAnomaly: {
  status: "flagged-unverified", originalRate: rate, source: "heuristic", triggers: [], reason: "test", checkedAt: "",
} });

it("places flagged pay on the posted figure, and says that it needs a check", () => {
  const result = place(flagged(gig.rate!), [top, mid]);
  expect(result.levelId).toBe("top");
  expect(result.reasons).toContain("check pay: placed on the posted figure");
  expect(place(gig, [top, mid]).reasons.join(" ")).not.toContain("check pay");
  expect(place(flagged({ unit: "hour", max: 40 }), [top]).cause).toBe("below-floors");
  expect(place(flagged({ unit: "year", max: 150 }), [top]).cause).toBe("not-comparable");
  expect(place(flagged({ unit: "month", max: 200_000 }), [top]).cause).toBe("hours-unknown");
  expect(place({ ...flagged({ unit: "month", max: 200_000 }), weeklyHours: 20 }, [top]).levelId).toBe("top");
});

it("keeps flagged pay in a level that takes unknown pay, whatever the doubtful figure says", () => {
  for (const rate of [{ unit: "hour", max: 40 }, { unit: "year", max: 150 }] as const) {
    const result = place(flagged(rate), [{ ...top, unbanded: "include" }]);
    expect(result.levelId).toBe("top");
    expect(result.reasons).toContain("check pay: Top … includes unbanded roles");
  }
});

it("uses source defaults only for unknown types without modifying the gig", () => {
  const rule: PriorityLevel = { ...top, engagement: { types: ["contract"], unknownType: "exclude" } };
  const sources: SourceConfig[] = [{ id: "board", enabled: true, assumeEngagementType: "contract" }];
  expect(place({ ...gig, rate: undefined }, [rule]).cause).toBe("unknown-type");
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

const contract: PriorityLevel = { ...top, engagement: { types: ["contract"], unknownType: "exclude" } };
const partTime: PriorityLevel = { ...top, id: "part", label: "Part", engagement: { types: ["fractional"], unknownType: "exclude" } };
const salaried: PriorityLevel = { id: "salaried", label: "Salaried", rate: { unit: "year", atLeast: 90000 }, engagement: { types: ["full-time"], unknownType: "include" } };

it("places an hourly gig with no stated type, and says the type came from the pay unit", () => {
  const result = place(gig, [salaried, contract]);
  expect(result.levelId).toBe("top");
  expect(result.reasons).toContain("type inferred from pay unit: contract");
  // Too low for the contract level is now the real cause.
  expect(place({ ...gig, rate: { unit: "hour", min: 20 } }, [salaried, contract]).cause).toBe("below-floors");
});

it("places by a title word, and says so; a stated type needs no such reason", () => {
  const result = place({ ...gig, title: "Fractional Pilot" }, [contract, partTime]);
  expect(result.levelId).toBe("part");
  expect(result.reasons).toContain("type inferred from title: fractional");
  const stated = place({ ...gig, title: "Fractional Pilot", employmentType: "contract" }, [partTime, contract]);
  expect(stated.levelId).toBe("top");
  expect(stated.reasons.join(" ")).not.toContain("inferred");
});

it("names unknown hours for monthly pay, whatever else is unknown", () => {
  const monthly: Gig = { ...gig, rate: { unit: "month", min: 9000 } };
  for (const levels of [[contract], [salaried], [salaried, contract], [contract, salaried], [top]]) {
    expect(place(monthly, levels), JSON.stringify(levels)).toMatchObject({ levelId: null, cause: "hours-unknown" });
  }
  expect(place({ ...monthly, employmentType: "contract" }, [contract]).cause).toBe("hours-unknown");
  // With hours the pay compares with an hourly level, and only the yearly one is another unit.
  expect(place({ ...monthly, weeklyHours: 20 }, [top]).levelId).toBe("top");
  expect(place({ ...monthly, weeklyHours: 20 }, [salaried]).cause).toBe("not-comparable");
});

it("names the unknown type when a level was skipped for it, in any level order", () => {
  const bare: Gig = { ...gig, rate: undefined };
  expect(place(bare, [contract, salaried]).cause).toBe("unknown-type");
  expect(place(bare, [salaried, contract]).cause).toBe("unknown-type");
  // No level was skipped for the type, so the missing pay is what stops it.
  expect(place(bare, [salaried]).cause).toBe("no-rate");
  expect(place({ ...bare, employmentType: "full-time" }, [contract]).cause).toBe("no-match");
});

it("keeps a gig in a level that took it without the guess, and names the type that made it fit", () => {
  const yearly: Gig = { ...gig, title: "Fractional Pilot", rate: { unit: "year", min: 95000 } };
  const result = place(yearly, [partTime, salaried]);
  expect(result.levelId).toBe("salaried");
  expect(result.reasons).toContain("type inferred from pay unit: full-time");
  expect(result.reasons.join(" ")).not.toContain("inferred from title");

  // An hourly gig counts as a contract, but this level takes gigs of unknown type.
  const open: PriorityLevel = { ...partTime, engagement: { types: ["fractional"], unknownType: "include" } };
  const unknown = place(gig, [open, contract]);
  expect(unknown.levelId).toBe("part");
  expect(unknown.reasons).toContain("Part accepts unknown types");
  expect(unknown.reasons.join(" ")).not.toContain("inferred");

  // The source default still counts where the title says something else.
  const sources: SourceConfig[] = [{ id: "board", enabled: true, assumeEngagementType: "contract" }];
  const assumed = place({ ...gig, title: "Fractional Pilot" }, [contract, partTime], sources);
  expect(assumed.levelId).toBe("top");
  expect(assumed.reasons).toContain("assumed contract (source default)");
});

it("does not widen for a stated type or a source default", () => {
  const open: PriorityLevel = { ...partTime, engagement: { types: ["fractional"], unknownType: "include" } };
  const sources: SourceConfig[] = [{ id: "board", enabled: true, assumeEngagementType: "contract" }];
  expect(place({ ...gig, title: "Fractional Pilot", employmentType: "contract" }, [open]).levelId).toBeNull();
  expect(place(gig, [open], sources).levelId).toBeNull();
});
