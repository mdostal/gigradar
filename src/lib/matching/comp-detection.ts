import type { CompAnomaly, Gig, PayCheckConfig, Rate } from "../types.js";

type Triggers = CompAnomaly["triggers"];

export function listing(gig: Gig) {
  return [gig.description ?? "", JSON.stringify(gig.raw) ?? ""].join("\n");
}

const DEFAULT_LIMITS = { hourlyAbove: 2_500, monthlyAbove: 150_000, annualAbove: 5_000_000 };
/** Above these a wrong unit does the most harm, so any word for another unit counts, whatever it means there. */
const HIGH_FIGURE: Partial<Record<Rate["unit"], number>> = { hour: 500, month: 30_000 };

type PayUnit = Rate["unit"] | "day" | "week";
const PAY_WORD = String.raw`(?:rate|pay|salary|fee|retainer|compensation|wage)s?\b`;
const NOUN = String.raw`(?:hours?|hrs?|days?|diem|weeks?|wks?|months?|mos?|years?|yrs?|annum)`;
// "per hour", "a day", "/wk", "p/d", "weekly", "day rate". Not "a week ago". The first letter gives the unit.
const UNIT = String.raw`(?:(?:\/\s*|\bp\/|\b(?:per|an?|each|every)[\s-]+)(?:(?:working|business|calendar|\d+[\s-]?h(?:ou)?rs?)[\s-]+)?(?<named>${NOUN}|[hdwmy])\b(?!\s+ago\b)` +
  String.raw`|\bp\.?(?<short>[hdwa])\b\.?|\b(?<adverb>hourly|daily|weekly|monthly|yearly|annual(?:ly)?)\b` +
  String.raw`|\b(?<bare>${NOUN})[\s-]+(?=${PAY_WORD}))`;
const CURRENCY = String.raw`(?:(?:(?:us|ca|au)?[$€£]|\b(?:usd|cad|aud|eur|gbp|dollars|euros?|pounds)\b)\s*)`;
const AMOUNT = String.raw`(?<![\d.,])(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?(?:k\b)?\+?`;
const RANGE = new RegExp(String.raw`(?<low>${CURRENCY}?${AMOUNT})(?:\s*${CURRENCY}?(?:[-–—]|\/(?!\d+[\s-]?h)|\b(?:to|and|or|up to)\b)\s*(?<high>${CURRENCY}?${AMOUNT}))?`, "gi");
const UNIT_AFTER = new RegExp(String.raw`^(?:[\s,()+-]|${CURRENCY}|\b(?:for|gross|net|flat|max|maximum|min|minimum|base|plus|expenses|all-in)\b)*${UNIT}`, "i");
const UNIT_ANYWHERE = new RegExp(UNIT, "gi");
// "Daily tasks include" goes on as another phrase; "Daily rate" and "Daily plus expenses" still speak of the pay.
const OTHER_PHRASE = new RegExp(String.raw`^[\s-]+(?!${PAY_WORD}|(?:plus|gross|net|for|or|and|via|by|depending|negotiable|max|min|base|basis)\b|${CURRENCY})[a-z]|^\s*hours?\b`, "i");
// Working time and denied units say nothing about the pay: "20 hours per week", "3 days a week", "not an hourly role".
const NO_PAY_UNIT = new RegExp([
  String.raw`\b(?:hours?|hrs?|days?|once|twice|times)[\s-]*(?:(?:\/\s*|\b(?:per|an?|each|every)[\s-]+)${NOUN}\b|(?:daily|weekly|monthly)\b)`,
  String.raw`\b(?:daily|weekly|monthly)\s+(?:hours?|hrs?)\b`,
  String.raw`\b(?:not|non|no)[\s-]+(?:an?\s+)?(?:hourly|daily|weekly|monthly|yearly|annual)\b`,
].join("|"), "gi");
const LINE_END = /\n|[.;!?](?=\s|$)/;
const MAX_WORDS_BETWEEN = 3;
// "$1,800/week - $2,400", "min 1800 per week, max 2400": the second figure shares the unit of the first.
const SHARES_UNIT = /^(?:[-–—]|to|,?\s*max\w*(?:\s\w+)?\s*:?)$/i;
// Words and short forms per unit, for high figures: "5 years", "1yr", "/wk", "p.a." all count.
const UNIT_WORDS: Record<PayUnit, string> = {
  hour: "hour(?:s|ly)?|hrs?|p[./]?h",
  day: "(?:work)?days?|daily|diem|p[./]?d",
  week: "weeks?|(?:bi)?weekly|wks?|fortnight(?:ly)?|p[./]?w",
  month: "months?|(?:bi|semi)?monthly|mos?|pcm",
  year: "years?|yearly|yrs?|(?:bi|semi)?annual(?:ly)?|annum|p[./]?a",
};
const otherUnitWord = (own: PayUnit) => {
  const others = (Object.keys(UNIT_WORDS) as PayUnit[]).filter((unit) => unit !== own);
  return new RegExp(String.raw`(?<![a-z])(?:${others.map((unit) => UNIT_WORDS[unit]).join("|")})(?![a-z])|\/\s*[${others.map((unit) => unit[0]).join("")}](?![a-z])`, "i");
};

const UNIT_BY_LETTER: Record<string, PayUnit> = { h: "hour", d: "day", w: "week", m: "month", y: "year", a: "year" };
function unitOf({ groups }: RegExpMatchArray): PayUnit {
  return UNIT_BY_LETTER[(groups!.named ?? groups!.short ?? groups!.adverb ?? groups!.bare)![0]!.toLowerCase()]!;
}

function withoutWorkingTime(text: string): string {
  return text.replace(NO_PAY_UNIT, (words) => words.replace(/\S+/g, "-"));
}

/** The pay units in a text. "Pittsburgh, PA" is a place. */
function unitsIn(text: string): RegExpMatchArray[] {
  return [...text.matchAll(UNIT_ANYWHERE)].filter((match) => !/^P[A-Z]\.?$/.test(match[0]));
}

/** The pay unit that directly follows a figure, unless it starts a line or a sentence about something else. */
function matchUnitAfter(rest: string): RegExpMatchArray | null {
  const match = rest.match(UNIT_AFTER);
  const word = match?.groups?.adverb;
  if (!match || !word) return match;
  const starts = /\n/.test(match[0]) || /^[A-Z][a-z]/.test(word);
  return starts && OTHER_PHRASE.test(rest.slice(match[0].length)) ? null : match;
}

/** The last pay unit in the phrase that ends `before` a figure, at most three words away. */
function unitBefore(before: string): PayUnit | undefined {
  const phrase = withoutWorkingTime(before.split(/[.;!?•](?=\s|$)|\n\s*[-*]\s/).at(-1)!);
  const unit = unitsIn(phrase).at(-1);
  if (!unit) return undefined;
  // "up to" and "between" belong to the figure.
  const between = phrase.slice(unit.index! + unit[0].length).replace(/\b(?:up\s+to|between|from)\s*$/i, "");
  return (between.match(/[\p{L}\p{N}]+/gu) ?? []).length <= MAX_WORDS_BETWEEN ? unitOf(unit) : undefined;
}

/** Markup and JSON escapes as plain text, so that they do not part a figure from its unit. */
function plain(text: string): string {
  return text.replace(/\\[nrt]/g, "\n").replace(/<\/?(?:li|ul|ol|p|div|tr|br|h\d)\b[^<>]*>/gi, "\n").replace(/<[^<>]*>/g, " ")
    .replace(/&nbsp;|&#160;| /gi, " ").replace(/&[nm]dash;|&#821[12];/gi, "-");
}

/** Raw data as text, one field per line. A field whose value is a unit ("unit":"hour") reads as "per hour". */
function rawText(raw: unknown): string {
  return (JSON.stringify(raw) ?? "")
    .replace(new RegExp(String.raw`(?:"\w{1,40}":)?"(?:per[\s_-]?)?(${NOUN})"`, "gi"), " per $1 ")
    .replace(/"currency\w*":/gi, " ").replace(/,"/g, "\n").replace(/["{}[\]]+/g, " ")
    .replace(/_/g, " ").replace(/([a-z])([A-Z])/g, "$1 $2");
}

/**
 * The rate's own minimum and maximum, by whether `text` ties them to the
 * rate's unit (`right`) or to another one (`wrong`). The unit stands after the
 * figure or its range, or shortly before it in the same phrase. With `other` the
 * rate's unit before the figure counts only when no such word is in the same line.
 */
function ties(rate: Rate, text: string, other?: RegExp): { right: Set<number>; wrong: Set<number> } {
  const own = new Set([rate.min, rate.max].filter((n) => n !== undefined));
  const right = new Set<number>(), wrong = new Set<number>();
  let phraseStart = 0, end = 0;
  let previous: PayUnit | undefined;
  for (const match of text.matchAll(RANGE)) {
    const { low, high } = match.groups!;
    const gap = text.slice(end, match.index);
    end = match.index + match[0].length;
    const after = matchUnitAfter(text.slice(end, end + 60));
    const before = text.slice(Math.max(phraseStart, match.index - 200), match.index);
    const unit = after ? unitOf(after) : previous && SHARES_UNIT.test(gap.trim()) ? previous : unitBefore(before);
    if (other && !after && unit === rate.unit &&
        other.test(before.split(LINE_END).at(-1)! + " " + text.slice(end, end + 60).split(LINE_END)[0]!)) continue;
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
  return { right, wrong };
}

/**
 * True when the listing gives the rate's figure in another unit. A doubtful
 * case counts: a false flag leaves the gig in place, a missed one can put a
 * wrong figure in an ask.
 */
function showsOtherUnit(gig: Gig, rate: Rate, amount: number): boolean {
  const { right, wrong } = ties(rate, plain(listing(gig)));
  if (amount <= (HIGH_FIGURE[rate.unit] ?? Infinity)) return [...wrong].some((value) => !right.has(value));
  // Raw data is often where the doubtful unit came from, so it proves nothing beside a description.
  const text = plain(gig.description?.trim() ? gig.description : rawText(gig.raw));
  const other = otherUnitWord(rate.unit);
  const proven = ties(rate, text, other).right;
  return [...wrong].some((value) => !proven.has(value)) || (!proven.has(amount) && other.test(`${gig.title}\n${text}`));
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
  if (showsOtherUnit(gig, rate, amount)) triggers.push("text-unit-mismatch");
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
