import type { CompAnomaly, Gig, PayCheckConfig, Rate } from "../types.js";

type Triggers = CompAnomaly["triggers"];

export function listing(gig: Gig) {
  return [gig.description ?? "", JSON.stringify(gig.raw) ?? ""].join("\n");
}

const DEFAULT_LIMITS = { hourlyAbove: 2_500, monthlyAbove: 150_000, annualAbove: 5_000_000 };

type PayUnit = Rate["unit"] | "day" | "week";
const NOUN = String.raw`(?:hours?|hrs?|days?|diem|weeks?|wks?|months?|mos?|years?|yrs?|annum)`;
// "per hour", "a day", "/wk", "p/d", "weekly", "day rate". Not "a week ago". The first letter gives the unit.
const UNIT = String.raw`(?:(?:\/\s*|\bp\/|\b(?:per|an?|each|every)[\s-]+)(?:(?:working|business|calendar|\d+[\s-]?h(?:ou)?rs?)[\s-]+)?(?<named>${NOUN}|[hdwmy])\b(?!\s+ago\b)` +
  String.raw`|\bp\.?(?<short>[hdwa])\b\.?|\b(?<adverb>hourly|daily|weekly|monthly|yearly|annual(?:ly)?)\b` +
  String.raw`|\b(?<bare>${NOUN})[\s-]+(?=(?:rate|pay|salary|fee|retainer|compensation|wage)s?\b))`;
const CURRENCY = String.raw`(?:(?:(?:us|ca|au)?[$€£]|\b(?:usd|cad|aud|eur|gbp|dollars|euros?|pounds)\b)\s*)`;
const AMOUNT = String.raw`(?<![\d.,])(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?(?:k\b)?\+?`;
const RANGE = new RegExp(String.raw`(?<low>${CURRENCY}?${AMOUNT})(?:\s*${CURRENCY}?(?:[-–—]|\/(?!\d+[\s-]?h)|\b(?:to|and|or|up to)\b)\s*(?<high>${CURRENCY}?${AMOUNT}))?`, "gi");
const UNIT_AFTER = new RegExp(String.raw`^(?:[\s,()+-]|${CURRENCY}|\b(?:for|gross|net|flat|max|maximum|min|minimum|base|plus|expenses|all-in)\b)*${UNIT}`, "i");
const UNIT_ANYWHERE = new RegExp(UNIT, "gi");
// Working time and denied units say nothing about the pay: "20 hours per week", "3 days a week", "not an hourly role".
const NO_PAY_UNIT = new RegExp([
  String.raw`\b(?:hours?|hrs?|days?|once|twice|times)[\s-]*(?:(?:\/\s*|\b(?:per|an?|each|every)[\s-]+)${NOUN}\b|(?:daily|weekly|monthly)\b)`,
  String.raw`\b(?:daily|weekly|monthly)\s+(?:hours?|hrs?)\b`,
  String.raw`\b(?:not|non|no)[\s-]+(?:an?\s+)?(?:hourly|daily|weekly|monthly|yearly|annual)\b`,
].join("|"), "gi");
const MAX_WORDS_BETWEEN = 3;

const UNIT_BY_LETTER: Record<string, PayUnit> = { h: "hour", d: "day", w: "week", m: "month", y: "year", a: "year" };
function unitOf({ groups }: RegExpMatchArray): PayUnit {
  return UNIT_BY_LETTER[(groups!.named ?? groups!.short ?? groups!.adverb ?? groups!.bare)![0]!.toLowerCase()]!;
}

/** The last pay unit in the phrase that ends `before` a figure, at most three words away. */
function unitBefore(before: string): PayUnit | undefined {
  const phrase = before.split(/[.;!?•](?=\s|$)|\n\s*[-*]\s/).at(-1)!.replace(NO_PAY_UNIT, (words) => words.replace(/\S+/g, "-"));
  const unit = [...phrase.matchAll(UNIT_ANYWHERE)].at(-1);
  if (!unit) return undefined;
  // "up to" and "between" belong to the figure.
  const between = phrase.slice(unit.index + unit[0].length).replace(/\b(?:up\s+to|between|from)\s*$/i, "");
  return (between.match(/[\p{L}\p{N}]+/gu) ?? []).length <= MAX_WORDS_BETWEEN ? unitOf(unit) : undefined;
}

/** Markup and JSON escapes as plain text, so that they do not part a figure from its unit. */
function plain(text: string): string {
  return text.replace(/\\[nrt]/g, "\n").replace(/<\/?(?:li|p|div|h\d)\b[^>]*>/gi, "\n").replace(/<[^>]*>/g, " ")
    .replace(/&nbsp;|&#160;| /gi, " ").replace(/&[nm]dash;|&#821[12];/gi, "-");
}

/**
 * True when `text` ties the rate's own minimum or maximum to another unit, and
 * nowhere to the rate's own. The unit stands after the figure or its range, or
 * shortly before it in the same phrase. A doubtful tie counts: a false flag
 * leaves the gig in place, a missed one can put a wrong figure in an ask.
 */
function showsOtherUnit(rate: Rate, listed: string): boolean {
  const text = plain(listed);
  const own = new Set([rate.min, rate.max].filter((n) => n !== undefined));
  const right = new Set<number>(), wrong = new Set<number>();
  let phraseStart = 0, end = 0;
  let previous: PayUnit | undefined;
  for (const match of text.matchAll(RANGE)) {
    const { low, high } = match.groups!;
    const gap = text.slice(end, match.index);
    end = match.index + match[0].length;
    const after = text.slice(end, end + 60).match(UNIT_AFTER);
    const before = text.slice(Math.max(phraseStart, match.index - 200), match.index);
    // "$1,800/week - $2,400": the second figure shares the unit of the first.
    const unit = after ? unitOf(after) : previous && /^\s*(?:[-–—]|to\b)\s*$/i.test(gap) ? previous : unitBefore(before);
    if (after) end += after[0].length;
    previous = unit;
    // A pay figure keeps the words before it for itself; "(6 months)" or "20 hours" does not.
    if (after || /[^\d]|\d{3}/.test(low!)) phraseStart = end;
    if (!unit) continue;
    const values = [low, high].filter((part) => part !== undefined).map((part) => {
      const n = Number(part.replace(/[^\d.]/g, ""));
      // "$97-115k": both ends are in thousands.
      return /k\+?$/i.test(part) || (n < 1000 && /k\+?$/i.test(high ?? "")) ? Math.round(n * 1000) : n;
    });
    for (const value of values) if (own.has(value)) (unit === rate.unit ? right : wrong).add(value);
  }
  return [...wrong].some((value) => !right.has(value));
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
