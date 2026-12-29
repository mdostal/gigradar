// The gate over a grid of invented gigs, against results recorded with the
// code from before types were inferred. A guess may add a pass, never a reject.
import { expect, it } from "vitest";
import { gate } from "../gate.js";
import baseline from "./fixtures/gate-grid-baseline.json" with { type: "json" };
import { gridGigs, gridNeeds, gridPerson, gridProfiles } from "./fixtures/gate-grid.js";

const recorded = baseline.results as Record<string, string>;
const describeGig = ({ title, rate, weeklyHours, employmentType, contractToHire, compAnomaly }: (typeof gridGigs)[number]) =>
  JSON.stringify({ title, rate, weeklyHours, employmentType, contractToHire, flagged: !!compAnomaly });

it("covers every recorded cell, and the record holds both outcomes", () => {
  expect(Object.keys(recorded)).toEqual(Object.keys(gridProfiles));
  for (const cells of Object.values(recorded)) {
    expect(cells).toHaveLength(gridGigs.length);
    expect(cells).toMatch(/^(?=.*P)(?=.*-)[P-]+$/);
  }
});

it.each(Object.entries(gridProfiles))("no gig goes from pass to reject: %s", (name, profiles) => {
  const lost: string[] = [], gained: typeof gridGigs = [];
  gridGigs.forEach((gig, i) => {
    const { pass } = gate(gig, gridNeeds(profiles), gridPerson);
    if (recorded[name]![i] === "P" && !pass) lost.push(describeGig(gig));
    if (recorded[name]![i] === "-" && pass) gained.push(gig);
  });
  expect(lost).toEqual([]);
  // A new pass needs a guess: no stated type, and a title word or a bare hourly unit.
  for (const gig of gained) {
    expect(gig.employmentType ?? gig.contractToHire, describeGig(gig)).toBeUndefined();
    expect(/Fractional|Part-time|Interim/.test(gig.title) || (gig.rate?.unit === "hour" && gig.rate.min === undefined && gig.rate.max === undefined), describeGig(gig)).toBe(true);
  }
  if (name === "low yearly for part-time work first") expect(gained.length).toBeGreaterThan(0);
});
