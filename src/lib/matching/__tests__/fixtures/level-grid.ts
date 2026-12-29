// Invented gigs without a stated type, and the level sets that level-grid.test.ts
// places them in. Changing anything here makes level-grid-baseline.json stale:
// record it again with the commit named in that file, never with the current code.
import type { Config, Gig, PriorityLevel, Rate } from "../../../types.js";

const titles = ["Fractional Lead", "Part-time Lead", "Interim Lead", "Platform Lead"];
const rates: (Rate | undefined)[] = [
  undefined, { unit: "hour" },
  { unit: "hour", min: 60, max: 80 }, { unit: "hour", min: 150, max: 170 }, { unit: "month", min: 9_000 },
  { unit: "year", min: 90_000, max: 110_000 }, { unit: "year", min: 220_000 },
];

export const levelGigs: Gig[] = ["plain", "contract-board", "salary-board"].flatMap((sourceId) => titles.flatMap((title) => rates.flatMap((rate) =>
  [undefined, 20].flatMap((weeklyHours) => [false, true].filter((flagged) => !flagged || rate).map((flagged): Gig => ({
    sourceId, externalId: "grid", title, url: "https://example.org/grid", rate, weeklyHours,
    ...(flagged && rate && { compAnomaly: {
      status: "flagged-unverified", originalRate: rate, source: "heuristic", triggers: [], reason: "test", checkedAt: "",
    } }),
  }))))));

type Engagement = NonNullable<PriorityLevel["engagement"]>;
const level = (id: string, unit: "hour" | "year", atLeast: number, types: Engagement["types"], unknownType: Engagement["unknownType"], unbanded?: "include"): PriorityLevel =>
  ({ id, label: id, rate: { unit, atLeast }, engagement: { types, unknownType }, unbanded });

const salaried = level("salaried", "year", 180_000, ["full-time"], "exclude");
const salariedOpen = level("salaried-open", "year", 80_000, ["full-time"], "include", "include");
const contract = level("contract", "hour", 100, ["contract"], "exclude");
const part = level("part", "hour", 100, ["fractional"], "exclude", "include");
const partOpen = level("part-open", "hour", 50, ["fractional"], "include");
const partYearly = level("part-yearly", "year", 80_000, ["fractional", "contract"], "exclude");
const rest: PriorityLevel = { id: "rest", label: "rest", unbanded: "include" };

export const levelSets: Record<string, PriorityLevel[]> = {
  "salaried, then contract": [salaried, contract],
  "contract, then salaried": [contract, salaried],
  "part-time that takes unknown types, then contract": [partOpen, contract, rest],
  "salaried that takes unknown types, then part-time": [salariedOpen, part, contract],
  "yearly part-time first": [partYearly, salaried, partOpen],
  "yearly part-time last": [salaried, contract, partYearly, rest],
};

export const levelConfig = (priorityLevels: PriorityLevel[]): Pick<Config, "apply" | "sources" | "groups"> => ({
  apply: { priorityLevels },
  sources: [
    { id: "contract-board", enabled: true, assumeEngagementType: "contract" },
    { id: "salary-board", enabled: true, assumeEngagementType: "full-time" },
  ],
  groups: [],
});
