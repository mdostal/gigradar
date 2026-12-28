import type { CompAnomaly, Gig, PayCheckConfig, Rate } from "../types.js";

type Triggers = CompAnomaly["triggers"];

export function listing(gig: Gig) {
  return [gig.description ?? "", JSON.stringify(gig.raw) ?? ""].join("\n");
}

const DEFAULT_LIMITS = { hourlyAbove: 2_500, monthlyAbove: 150_000, annualAbove: 5_000_000 };

// A figure directly followed by its pay unit: "$150 per hour", "150k/yr", "150 USD monthly".
const FIGURE_WITH_UNIT = new RegExp([
  /(?<![\d.,])(\d{1,3}(?:,\d{3})+|\d+)(\.\d+)?(k?)\+?[\s-]*/,
  /(?:(?:usd|cad|aud|eur|gbp|dollars)[\s-]*)?/,
  /(?:(?:\/\s*|(?:per|an?)[\s-]+)(hour|hr|month|mo|year|yr|annum)|(hourly|monthly|yearly|annually|annual(?=\s+(?:base|salary|pay|compensation))))\b/,
].map((part) => part.source).join(""), "gi");

function unitOf(word: string): Rate["unit"] {
  return /^h/i.test(word) ? "hour" : /^m/i.test(word) ? "month" : "year";
}

/** True when `text` shows the rate's own minimum or maximum with another unit. */
function showsOtherUnit(rate: Rate, text: string): boolean {
  for (const [, whole, fraction = "", thousands, unit, adverb] of text.matchAll(FIGURE_WITH_UNIT)) {
    const figure = Number(whole!.replaceAll(",", "") + fraction) * (thousands ? 1000 : 1);
    if ((figure === rate.min || figure === rate.max) && unitOf((unit ?? adverb)!) !== rate.unit) return true;
  }
  return false;
}

/** Why the posted pay needs a check, or nothing. `limits` is `apply.payCheck`. */
export function detectCompAnomaly(gig: Gig, limits: PayCheckConfig = {}): Triggers {
  const rate = gig.rate;
  const amount = rate?.max ?? rate?.min;
  const triggers: Triggers = [];
  if (!rate || amount == null) return triggers;
  if (rate.unit === "hour" && amount > (limits.hourlyAbove ?? DEFAULT_LIMITS.hourlyAbove)) triggers.push("hourly-over-limit");
  if (rate.unit === "year" && amount < 20000) triggers.push("annual-under-20000");
  if (rate.unit === "year" && amount > (limits.annualAbove ?? DEFAULT_LIMITS.annualAbove)) triggers.push("annual-over-limit");
  if (rate.unit === "month" && (amount < 500 || amount > (limits.monthlyAbove ?? DEFAULT_LIMITS.monthlyAbove))) triggers.push("monthly-out-of-range");
  if (showsOtherUnit(rate, listing(gig))) triggers.push("text-unit-mismatch");
  return triggers;
}

/** "Check pay": the posted figure is doubtful and nobody has confirmed or corrected it. */
export function needsPayCheck(gig: Pick<Gig, "compAnomaly"> | undefined): boolean {
  return gig?.compAnomaly?.status === "flagged-unverified";
}

export function flagCompAnomaly(originalRate: Rate, triggers: Triggers): CompAnomaly {
  return {
    status: "flagged-unverified", originalRate, triggers, checkedAt: new Date().toISOString(),
    source: "heuristic", reason: "Pay needs confirmation. Excluded from pay ranking.",
  };
}
