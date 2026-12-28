// detectCompAnomaly(): which posted pay needs a check. Invented gigs only.
import { expect, it } from "vitest";
import type { Gig, Rate } from "../../types.js";
import { detectCompAnomaly } from "../comp-detection.js";

const gig = (rate: Rate, description = "", raw?: unknown): Gig =>
  ({ sourceId: "board", externalId: "a", title: "Lead", url: "https://example.org/a", rate, description, raw });

it.each<[Rate, string[]]>([
  [{ unit: "hour", max: 1_400 }, []],
  [{ unit: "hour", max: 2_500 }, []],
  [{ unit: "hour", max: 2_501 }, ["hourly-over-limit"]],
  [{ unit: "month", max: 90_000 }, []],
  [{ unit: "month", max: 150_000 }, []],
  [{ unit: "month", max: 150_001 }, ["monthly-out-of-range"]],
  [{ unit: "month", max: 499 }, ["monthly-out-of-range"]],
  [{ unit: "year", max: 5_000_000 }, []],
  [{ unit: "year", max: 180_000_000 }, ["annual-over-limit"]],
  [{ unit: "year", min: 150_000, max: 180_000_000 }, ["annual-over-limit"]],
  [{ unit: "year", min: 19_999 }, ["annual-under-20000"]],
  [{ unit: "hour" }, []],
])("default limits: %o gives %o", (rate, triggers) => {
  expect(detectCompAnomaly(gig(rate))).toEqual(triggers);
});

it("takes each limit from apply.payCheck and keeps the default for the others", () => {
  expect(detectCompAnomaly(gig({ unit: "hour", max: 900 }), { hourlyAbove: 800 })).toEqual(["hourly-over-limit"]);
  expect(detectCompAnomaly(gig({ unit: "hour", max: 3_000 }), { hourlyAbove: 4_000 })).toEqual([]);
  expect(detectCompAnomaly(gig({ unit: "month", max: 60_000 }), { monthlyAbove: 50_000 })).toEqual(["monthly-out-of-range"]);
  expect(detectCompAnomaly(gig({ unit: "year", max: 900_000 }), { annualAbove: 800_000 })).toEqual(["annual-over-limit"]);
  expect(detectCompAnomaly(gig({ unit: "year", max: 180_000_000 }), { hourlyAbove: 800, annualAbove: undefined })).toEqual(["annual-over-limit"]);
});

it("does not flag a unit word that belongs to no figure, or to another figure", () => {
  for (const text of [
    "Salaried, not an hourly role", "Monthly travel. Paid hourly or per year.", "Base salary plus bonus",
    "$90 per hour for overtime", "Stipend of $400,000.50 per month", "1,400,000 per month in savings", "400k users per month",
  ]) {
    expect(detectCompAnomaly(gig({ unit: "year", min: 400_000 }, text)), text).toEqual([]);
  }
});

it("flags the gig's own figure when another unit follows it", () => {
  expect(detectCompAnomaly(gig({ unit: "year", min: 150 }, "Pay: $150 per hour"))).toContain("text-unit-mismatch");
  for (const text of ["$97,000 per year", "97000/yr", "$97k a year", "USD 97,000 USD annually", "$90,000 - $115,000 per annum", "$115,000 annual salary", "$115K+/year"]) {
    expect(detectCompAnomaly(gig({ unit: "hour", min: 97_000, max: 115_000 }, text)), text).toContain("text-unit-mismatch");
  }
  expect(detectCompAnomaly(gig({ unit: "hour", max: 120 }, "", { pay: "$120/mo" }))).toEqual(["text-unit-mismatch"]);
  // The same figure with its own unit is right.
  expect(detectCompAnomaly(gig({ unit: "hour", max: 120 }, "$120 an hour, 40 hours a week"))).toEqual([]);
});
