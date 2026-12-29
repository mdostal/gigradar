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

it.each<[string, Rate, string]>([
  ["a slash", { unit: "hour", max: 1_200 }, "$1,200/day"],
  ["a period after it", { unit: "hour", max: 1_200 }, "Rate is $1,200 / day."],
  ["words", { unit: "hour", max: 1_500 }, "$1,500 per week"],
  ["an article", { unit: "hour", max: 1_200 }, "$1,200 a day"],
  ["an adverb", { unit: "hour", max: 1_200 }, "USD 1200 daily"],
  ["a rate word", { unit: "hour", max: 1_200 }, "a $1,200 day rate"],
  ["a word between", { unit: "hour", max: 1_200 }, "$1,200 gross per working day"],
  ["the length of the day", { unit: "hour", max: 1_200 }, "$1,200/8-hour day"],
  ["a currency in brackets", { unit: "hour", max: 1_200 }, "$1,200 (USD) plus expenses per day"],
  ["brackets", { unit: "hour", max: 1_200 }, "$1,200 (per day)"],
  ["a short form", { unit: "hour", max: 1_200 }, "1.2k/wk"],
  ["a range, lower end", { unit: "hour", min: 1_800 }, "$1,800 - $2,400 per week"],
  ["a range, upper end", { unit: "hour", max: 2_400 }, "between $1,800 and $2,400 per week"],
  ["a range with an entity", { unit: "hour", min: 1_800 }, "$1,800&nbsp;&ndash;&nbsp;$2,400/week"],
  ["a range that shares its k", { unit: "hour", min: 97_000 }, "$97-115k/yr"],
  ["a unit on the lower end only", { unit: "hour", max: 2_400 }, "$1,800/week - $2,400"],
  ["monthly before it", { unit: "hour", min: 1_800, max: 2_400 }, "Monthly retainer: $1,800 - $2,400"],
  ["monthly before its upper end", { unit: "hour", max: 2_400 }, "Monthly retainer: $1,800 - $2,400"],
  ["three words between", { unit: "hour", max: 2_400 }, "Monthly budget for this: up to $2,400"],
  ["a day rate before it", { unit: "hour", max: 1_200 }, "Day rate: $1,200"],
  ["a heading with markup", { unit: "hour", max: 1_200 }, "<b>Daily rate</b>:<br>$1,200"],
  ["monthly pay on a yearly gig", { unit: "year", max: 60_000 }, "$60,000 per month"],
  ["a second figure with the right unit", { unit: "hour", min: 100, max: 1_200 }, "$100 per hour or $1,200 per day"],
])("flags the gig's own figure with another unit: %s", (_name, rate, text) => {
  for (const g of [gig(rate, text), gig(rate, "", { body: text })]) expect(detectCompAnomaly(g)).toContain("text-unit-mismatch");
});

it.each<[string, Rate, string]>([
  ["the figure also has its own unit", { unit: "hour", max: 1_200 }, "$1,200/day. That is $1,200 per hour."],
  ["its own unit stands before it", { unit: "hour", max: 120 }, "Hourly rate: $120. About $120 a day in costs."],
  ["another sentence", { unit: "hour", max: 120 }, "Paid monthly. Pays $120."],
  ["four words between", { unit: "hour", max: 120 }, "Monthly calls with the whole team $120"],
  ["another figure's unit", { unit: "hour", min: 120, max: 150 }, "$500 per week stipend, $120 - $150"],
  ["working hours", { unit: "hour", min: 120, max: 150 }, "20 hours per week, $120 - $150"],
  ["days on site", { unit: "hour", min: 120 }, "3 days a week on site: $120"],
  ["the age of the listing", { unit: "hour", min: 120 }, "Posted a week ago, $120"],
  ["a denied unit", { unit: "year", min: 400_000 }, "Salaried, not an hourly role, $400,000"],
  ["a larger number", { unit: "hour", max: 120 }, "$120,000 per year in savings"],
])("does not flag when %s", (_name, rate, text) => {
  expect(detectCompAnomaly(gig(rate, text))).toEqual([]);
});

// Above 500 an hour or 30,000 a month any word for another unit counts, wherever it stands and whatever it means.
const otherUnit: [string, unknown?][] = [
  // Spellings that round 2 of the review found.
  ["$1,200 | per day"], ["$1,200 – per day"], ["$1,200 paid weekly"], ["$1,200 ex VAT per day"], ["$1,200 (W2) per day"],
  ["$1,200 on a daily basis"], ["$1,200 pcm"], ["$1,200 p.a."], ["$1,200 per workday"], ["**$1,200**/day"], ["$1,200&#x2F;day"], ["$1,200&#47;day"],
  ["€1.200 per day"], ["1 200 € per day"], ["2026 daily rate: $1,200"], ["<p>Monthly retainer</p><ul><li>$1,200</li></ul>"], ["$1,200 -- $2,400 per week"],
  // And round 3.
  ["$1,200 day"], ["$1,200 week"], ["$1,200 by the day"], ["$1,200 for one day"], ["$1,200 for the week"], ["Rate: $1,200 (1 day)"], ["$1,200 per on-site day"],
  // Short forms, and words that are not about pay.
  ["1200/wk"], ["$1,200 mo"], ["$1,200 p/d"], ["$1,200 a 1yr contract"], ["$1,200 / d"], ["$1,200. 5 years of experience."], ["$1,200, day-to-day work"],
  ["$1,200. 20 hours per week, posted a week ago."], ["$1,200. Not a monthly role."],
  // The gig's own unit is there, but not for this figure.
  ["Hourly contract. $150 per hour, or $1,200 | per day"], ["Hourly contract: $1,200 | per day"], ["Day or hourly rate: $1,200"],
  // Raw data repeats the doubtful unit, so it proves nothing beside a description.
  ...[{ cardRate: { min: 1_200, max: 1_200, unit: "hour" } }, { rate: 1_200, unit: "hour" }, { rateMax: 1_200, rateUnit: "hour" }, { hourlyRate: 1_200 }, { body: "$1,200 per hour" }]
    .flatMap((raw): [string, unknown][] => [["$1,200/day", raw], ["$1,200. Daily calls.", raw]]),
  // Without a description it counts as text.
  ["", { rate: 1_200, unit: "day" }], [" ", { pay: { value: 1_200, unitText: "WEEK" } }], ["", { dailyRate: 1_200 }], ["", { rate: 1_200, period: "PER_MONTH" }],
];
it.each(otherUnit)("flags a high hourly figure when the text holds another unit: %s %o", (text, raw) => {
  expect(detectCompAnomaly(gig({ unit: "hour", max: 1_200 }, text, raw))).toEqual(["text-unit-mismatch"]);
});

it.each<[Rate, string, unknown?]>([
  [{ unit: "hour", max: 1_200 }, "$1,200/hr. Monthly travel, yearly bonus, 5 years of experience."],
  [{ unit: "hour", min: 1_000, max: 1_200 }, "Hourly rate: $1,000 - $1,200\nAnnual reviews."],
  [{ unit: "hour", max: 1_200 }, "$1,200 per hour", { rate: 1_200, unit: "day" }],
  [{ unit: "hour", max: 1_200 }, "Lead a team. Pays $1,200. Today or on Monday."],
  [{ unit: "hour", max: 1_200 }, "", { rate: 1_200, unit: "hour", summary: "Weekly sync" }],
  [{ unit: "hour", min: 1_000, max: 1_200 }, "", { min: 1_000, max: 1_200, currency: "USD", unit: "hour", term: "6 months" }],
  [{ unit: "hour", min: 1_000, max: 1_200 }, "", { rate_unit: "HOUR", minRate: 1_000, maxRate: 1_200, term: "6 months" }],
  [{ unit: "month", max: 40_000 }, "$40,000 per month plus a yearly bonus"],
  [{ unit: "month", max: 40_000 }, "40,000 pcm"],
  [{ unit: "hour", max: 500 }, "$500. Paid | per day"],
  [{ unit: "month", max: 30_000 }, "$30,000. Yearly bonus."],
])("does not flag a high figure with its own unit or no other: %o %s", (rate, text, raw) => {
  expect(detectCompAnomaly(gig(rate, text, raw))).toEqual([]);
});

it("reads the title too, and proves nothing by it", () => {
  const titled = (title: string, text: string) => detectCompAnomaly({ ...gig({ unit: "hour", max: 1_200 }, text), title });
  expect(titled("Lead, 6 months", "Pays $1,200.")).toEqual(["text-unit-mismatch"]);
  expect(titled("Lead, 6 months", "Pays $1,200 per hour.")).toEqual([]);
  expect(titled("Lead, $1,200 per hour", "Weekly calls.")).toEqual(["text-unit-mismatch"]);
});

it("holds a monthly figure above 30,000 to the same rule", () => {
  expect(detectCompAnomaly(gig({ unit: "month", max: 30_001 }, "Yearly bonus."))).toEqual(["text-unit-mismatch"]);
  expect(detectCompAnomaly(gig({ unit: "month", max: 45_000 }, "$45,000. Hourly invoices.", { max: 45_000, unit: "month" }))).toEqual(["text-unit-mismatch"]);
});

it.each([
  ["year", "Salary: $150,000 - $200,000\n\nDaily tasks include reviews"], ["year", "Salary: $150,000 - $200,000\nWeekly hours: 40"],
  ["year", "<p>Salary: $150,000 - $200,000</p><p>Monthly on-site</p>"], ["year", "$150,000 - $200,000<br>Monthly on-site"],
  ["year", "Salary $150,000 - $200,000 Daily tasks include reviews"], ["hour", "Hourly rate: $75 to $95\n\nAnnual performance bonus"],
] as const)("does not tie a figure to a unit word that starts another phrase: %s %s", (unit, text) => {
  expect(detectCompAnomaly(gig(unit === "year" ? { unit, min: 150_000, max: 200_000 } : { unit, min: 75, max: 95 }, text))).toEqual([]);
});

it.each(["$200\nper day", "$200\nDaily", "$200\nDaily rate", "$200 Daily plus expenses", "$200\nWeekly, by invoice"])("still ties a unit that ends the phrase or names pay: %s", (text) => {
  expect(detectCompAnomaly(gig({ unit: "hour", max: 200 }, text))).toEqual(["text-unit-mismatch"]);
});

it.each(["<", "<li ", "$1 ", "a ", "\"day", "1,111", "/ ", "&#", "hours ", "daily\n", "https://", " ", "k-"])("reads 100,000 times %j in linear time", (part) => {
  const text = part.repeat(100_000 / part.length * Math.min(part.length, 2));
  const started = performance.now();
  detectCompAnomaly(gig({ unit: "hour", max: 1_200 }, text));
  expect(performance.now() - started).toBeLessThan(part === "<" ? 200 : 1_000);
});

it.each([" ", "\n", "\t", "-", ",", ", ", "to ", "max ", "a ", "&nbsp;", "| "])("reads 100,000 characters of %j between two figures in linear time", (part) => {
  const text = `$5/day${part.repeat(100_000 / part.length)}$6`;
  for (const max of [5, 1_200]) {
    const started = performance.now();
    detectCompAnomaly(gig({ unit: "hour", max }, text));
    expect(performance.now() - started).toBeLessThan(1_000);
  }
});
