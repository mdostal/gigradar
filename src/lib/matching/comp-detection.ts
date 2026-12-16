import type { CompAnomaly, Gig, Rate } from "../types.js";

type Triggers = CompAnomaly["triggers"];

export function listing(gig: Gig) {
  return [gig.description ?? "", JSON.stringify(gig.raw) ?? ""].join("\n");
}

export function detectCompAnomaly(gig: Gig): Triggers {
  const rate = gig.rate;
  const amount = rate?.max ?? rate?.min;
  const triggers: Triggers = [];
  if (!rate || amount == null) return triggers;
  if (rate.unit === "hour" && amount > 1000) triggers.push("hourly-over-1000");
  if (rate.unit === "year" && amount < 20000) triggers.push("annual-under-20000");
  if (rate.unit === "month" && (amount < 500 || amount > 50000)) triggers.push("monthly-out-of-range");
  const text = listing(gig);
  if (
    (rate.unit !== "year" && /(?:\b(?:per year|annually|annual (?:salary|pay|compensation)|yearly|base salary)|\/(?:yr|year))\b/i.test(text)) ||
    (rate.unit !== "hour" && /(?:\b(?:per hour|hourly)|\/(?:hr|hour))\b/i.test(text)) ||
    (rate.unit !== "month" && /(?:\b(?:per month|monthly (?:salary|pay|compensation|rate))|\/(?:mo|month))\b/i.test(text))
  ) triggers.push("text-unit-mismatch");
  return triggers;
}

export function flagCompAnomaly(originalRate: Rate, triggers: Triggers): CompAnomaly {
  return {
    status: "flagged-unverified", originalRate, triggers, checkedAt: new Date().toISOString(),
    source: "heuristic", reason: "Pay needs confirmation. Excluded from pay ranking.",
  };
}
