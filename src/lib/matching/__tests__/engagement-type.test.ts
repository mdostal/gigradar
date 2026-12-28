// inferEngagementType(): which signal decides, and in what order. Invented gigs only.
import { expect, it } from "vitest";
import type { CompAnomaly, Gig, Rate } from "../../types.js";
import { inferEngagementType } from "../engagement-type.js";

const hour: Rate = { unit: "hour", min: 100, max: 120 };
const year: Rate = { unit: "year", min: 200_000 };
const flagged = (originalRate: Rate): CompAnomaly =>
  ({ status: "flagged-unverified", originalRate, source: "heuristic", triggers: [], reason: "test", checkedAt: "" });
const infer = (gig: Partial<Gig>, assumeEngagementType?: Gig["employmentType"]) => inferEngagementType(
  { sourceId: "board", externalId: "a", title: "Platform Lead", url: "https://example.org/a", ...gig },
  assumeEngagementType && { assumeEngagementType },
);

it("tries the signals in order, strongest first", () => {
  const all: Partial<Gig> = { contractToHire: true, employmentType: "full-time", title: "Fractional Lead", rate: year };
  expect(infer(all, "contract")).toEqual({ type: "contract-to-hire", basis: "contract-to-hire" });
  expect(infer({ ...all, contractToHire: false }, "contract")).toEqual({ type: "full-time", basis: "stated" });
  expect(infer({ title: "Fractional Lead", rate: year }, "contract")).toEqual({ type: "fractional", basis: "title" });
  expect(infer({ rate: year }, "contract")).toEqual({ type: "full-time", basis: "yearly-unit" });
  expect(infer({ rate: hour }, "fractional")).toEqual({ type: "fractional", basis: "source-default" });
  expect(infer({ rate: hour })).toEqual({ type: "contract", basis: "hourly-unit" });
  expect(infer({})).toEqual({ type: undefined, basis: "unknown" });
  expect(infer({ rate: { unit: "month", min: 9_000 } })).toEqual({ type: undefined, basis: "unknown" });
});

it("lets the stated type win over the title, and the title over a yearly figure", () => {
  expect(infer({ title: "Fractional Lead", employmentType: "full-time" })).toEqual({ type: "full-time", basis: "stated" });
  expect(infer({ title: "Fractional Lead" }).type).toBe("fractional");
  expect(infer({ title: "Fractional Lead", rate: year }).type).toBe("fractional");
});

it.each([
  ["FRACTIONAL lead", "fractional"], ["Lead (Part-Time)", "fractional"], ["Lead, part time", "fractional"], ["Interim Lead", "contract"],
  ["Interim lead, fractional", "fractional"],
  ["Fractionally Lead", undefined], ["Interims Lead", undefined], ["Counterpart Timer", undefined], ["Lead", undefined],
])("reads whole words in the title: %s", (title, type) => {
  expect(infer({ title }).type).toBe(type);
});

it("does not read the description", () => {
  expect(infer({ description: "A fractional, part-time or interim job." }).basis).toBe("unknown");
});

it("gives no type for a yearly unit that is flagged as unverified, so the source default applies", () => {
  expect(infer({ rate: year, compAnomaly: flagged(year) })).toEqual({ type: undefined, basis: "unknown" });
  expect(infer({ rate: year, compAnomaly: flagged(year) }, "contract").basis).toBe("source-default");
});
