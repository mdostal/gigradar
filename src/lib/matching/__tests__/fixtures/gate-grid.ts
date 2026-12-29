// The invented gigs and profiles that gate-grid.test.ts runs through the gate.
// Changing anything here makes gate-grid-baseline.json stale: record it again
// with the commit named in that file, never with the current code.
import type { EngagementProfile, Gig, GroupConfig, Profile, Rate } from "../../../types.js";

const titles = ["Fractional Lead", "Part-time Lead", "Interim Lead", "Platform Lead"];
const rates: (Rate | undefined)[] = [
  undefined, { unit: "hour" },
  { unit: "hour", min: 60, max: 80 }, { unit: "hour", min: 150, max: 170 }, { unit: "hour", max: 320 },
  { unit: "month", min: 9_000 },
  { unit: "year", min: 90_000, max: 110_000 }, { unit: "year", min: 220_000 },
];
const types: Partial<Gig>[] = [
  {}, { employmentType: "full-time" }, { employmentType: "contract" }, { employmentType: "fractional" }, { contractToHire: true },
];

export const gridGigs: Gig[] = titles.flatMap((title) => rates.flatMap((rate) => [undefined, 10, 60].flatMap((weeklyHours) =>
  types.flatMap((type) => [false, true].filter((flagged) => !flagged || rate).map((flagged): Gig => ({
    sourceId: "board", externalId: "grid", title, url: "https://example.org/grid", rate, weeklyHours, ...type,
    ...(flagged && rate && { compAnomaly: {
      status: "flagged-unverified", originalRate: rate, source: "heuristic", triggers: [], reason: "test", checkedAt: "",
    } }),
  }))))));

const hourly = (id: string, types: EngagementProfile["types"]): EngagementProfile =>
  ({ id, label: id, types, minRate: 100, highRate: 200, maxHours: 20, maxHoursAtHighRate: 40, rateUnit: "hour" });
const yearly = (id: string, types: EngagementProfile["types"], minRate = 180_000): EngagementProfile =>
  ({ id, label: id, types, minRate, highRate: 300_000, rateUnit: "year" });

export const gridProfiles: Record<string, EngagementProfile[]> = {
  "hourly only": [hourly("contract-hourly", ["contract", "fractional"])],
  "yearly only": [yearly("salaried", ["full-time"])],
  "hourly and salaried": [hourly("contract-hourly", ["contract", "fractional", "contract-to-hire"]), yearly("salaried", ["full-time"])],
  "yearly that also accepts contracts": [yearly("any-yearly", ["full-time", "contract", "fractional"]), hourly("contract-hourly", ["contract"])],
  "low yearly for part-time work first": [yearly("part-yearly", ["fractional", "contract"], 80_000), yearly("salaried", ["full-time"])],
  // A guess that replaced the salaried profile would reject what it accepts.
  "stricter yearly for part-time work": [yearly("salaried", ["full-time"]), yearly("part-yearly", ["fractional", "contract"], 280_000)],
  "private hourly floor": [{ ...hourly("private", ["contract"]), privateFloor: 160 }],
};

export const gridPerson: Profile = { name: "Ada", roles: [], skills: [], timezone: "UTC" };
export const gridNeeds = (engagementProfiles: EngagementProfile[]): GroupConfig["needs"] =>
  ({ engagementProfiles, freshStageOnly: false, remoteOnly: false });
