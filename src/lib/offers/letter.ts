// Reading an offer letter (#725). A plain-text pass that pulls out the
// numbers a letter usually states and labels each one `letter` with the
// sentence it came from. The result is a draft: the owner checks it, fills
// what is missing and confirms it before any comparison uses it.
import type { Figure, OfferInput } from "./schema.js";

export interface LetterField {
  field: string;
  value: number | string;
  excerpt: string;
}

export interface LetterDraft {
  offer: Partial<OfferInput> & { grants?: NonNullable<OfferInput["grants"]> };
  found: LetterField[];
  /** Fields a comparison needs that the letter did not give. */
  missing: string[];
  /** Things in the letter the owner should look at (refresh promises, side-work clauses, private stock). */
  notes: string[];
}

/**
 * The longest letter read (#751). A real offer letter is a few pages; text
 * past this is left out with a note, so a huge paste cannot hold the process.
 */
export const MAX_LETTER_LENGTH = 100_000;
/**
 * A written number: at most 20 digits and commas (no real figure is
 * longer), never starting inside a longer run, so a pasted run of digits
 * is not rescanned from every position (#751).
 */
const NUMBER = String.raw`(?<![\d,])([\d,]{1,20})`;
const MONEY = String.raw`\$\s?([\d,]{1,20}(?:\.\d+)?)\s*(k\b|thousand\b|million\b|mm?\b)?`;
/** Text right after an amount that makes it a monthly, weekly or hourly figure, not a yearly one. */
const PER_PERIOD = /^\s*(?:per\s+(?:month|hour|week|(?:semi-?monthly\s+|bi-?weekly\s+)?pay\s+period)|an?\s+(?:month|week|hour)|\/\s*(?:mo|month|hr|hour|wk|week)\b|semi-?monthly|bi-?weekly|monthly|weekly|hourly)/i;
const WORD_NUMBERS: Record<string, number> = { one: 1, two: 2, three: 3, four: 4, five: 5 };
const MONTHS = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];

function money(raw: string, unit?: string): number {
  const n = Number(raw.replace(/,/g, ""));
  // "$150,000 m..." is already written out; a unit only scales a short form like "$150k" or "$1.2 million".
  if (!unit || raw.includes(",")) return n;
  return /^(k|thousand)$/i.test(unit) ? n * 1000 : n * 1_000_000;
}

function sentences(text: string): string[] {
  return text
    .replace(/\r/g, "")
    .split(/(?<=[.;!?])\s+|\n{2,}/)
    .map((s) => s.replace(/\s+/g, " ").trim())
    .filter(Boolean);
}

function fromLetter(value: number, note?: string): Figure {
  return note ? { value, source: "letter", note } : { value, source: "letter" };
}

function isoDate(s: string): string | undefined {
  const iso = s.match(/\b(\d{4})-(\d{2})-(\d{2})\b/);
  if (iso) return iso[0];
  const long = s.match(/\b(january|february|march|april|may|june|july|august|september|october|november|december)\s+(\d{1,2}),?\s+(\d{4})\b/i);
  if (long) {
    const m = MONTHS.indexOf(long[1]!.toLowerCase()) + 1;
    return `${long[3]}-${String(m).padStart(2, "0")}-${long[2]!.padStart(2, "0")}`;
  }
  return undefined;
}

/** The offer year a payment falls in, from the words after its amount ("on your first anniversary" is year 2). */
function paidYear(s: string): number | undefined {
  const anniversary = s.match(/\b(first|1st|second|2nd|third|3rd)\s+anniversary/i);
  if (anniversary) return (yearWord(anniversary[1]!) ?? 0) + 1;
  const after = s.match(/\bafter (?:your |the )?(first|1st|second|2nd|third|3rd) year/i);
  if (after) return (yearWord(after[1]!) ?? 0) + 1;
  if (/\b(?:start(?:ing)? date|joining|first (?:day|paycheck|pay ?check|payroll))\b/i.test(s) && !/\b(?:second|third|fourth) year\b/i.test(s)) return 1;
  return yearWord(s);
}

function yearWord(s: string): number | undefined {
  const m = s.match(/\b(first|1st|second|2nd|third|3rd|fourth|4th)\b/i) ?? s.match(/\byear\s+([1-4])\b/i);
  if (!m) return undefined;
  const w = m[1]!.toLowerCase();
  if (/^[1-4]$/.test(w)) return Number(w);
  return { first: 1, "1st": 1, second: 2, "2nd": 2, third: 3, "3rd": 3, fourth: 4, "4th": 4 }[w];
}

/** Reads an offer letter's text into a draft offer. Never throws on odd text; what it cannot read lands in `missing`. */
export function readOfferLetter(text: string): LetterDraft {
  const offer: LetterDraft["offer"] = {};
  const found: LetterField[] = [];
  const notes: string[] = [];
  const grants: NonNullable<OfferInput["grants"]> = [];
  if (text.length > MAX_LETTER_LENGTH) notes.push(`the letter is longer than ${MAX_LETTER_LENGTH} characters; only the first ${MAX_LETTER_LENGTH} were read`);
  const all = sentences(text.slice(0, MAX_LETTER_LENGTH));
  const note = (field: string, value: number | string, excerpt: string) => found.push({ field, value, excerpt });

  for (const s of all) {
    if (!offer.base) {
      const at = s.search(/base salary|annual salary|base pay|annualized salary/i);
      const m =
        at < 0
          ? undefined
          : [...s.slice(at).matchAll(new RegExp(MONEY, "gi"))].find((x) => !PER_PERIOD.test(s.slice(at).slice(x.index + x[0].length)));
      if (m) {
        offer.base = fromLetter(money(m[1]!, m[2]!));
        note("base", offer.base.value, s);
      }
    }

    if (!offer.startDate && /start(?:ing)? date|first day|start on/i.test(s)) {
      const d = isoDate(s);
      if (d) {
        offer.startDate = d;
        note("startDate", d, s);
      }
    }

    if (/sign[- ]?on|signing bonus|hiring bonus/i.test(s)) {
      const parts = [...s.matchAll(new RegExp(MONEY + String.raw`([^$]{0,60})`, "gi"))];
      const signOn: { year: number; amount: Figure }[] = [];
      const installments = s.match(/\b(two|three|2|3)\s+(?:equal\s+)?(?:installments|instalments|payments|parts)\b/i);
      const n = installments ? (WORD_NUMBERS[installments[1]!.toLowerCase()] ?? Number(installments[1]!)) : 1;
      // One amount "in two installments" is a total to split, whatever date words follow it.
      if (parts.length > 1 || n === 1) {
        for (const p of parts) {
          const year = paidYear(p[3]!);
          if (year) signOn.push({ year, amount: fromLetter(money(p[1]!, p[2]!)) });
        }
      }
      if (signOn.length > 0) {
        const dated = signOn.reduce((a, p) => a + p.amount.value, 0);
        const total = Math.max(...parts.map((p) => money(p[1]!, p[2]!)));
        if (total > dated) notes.push(`sign-on: the letter names ${total} but the payments with a year add up to ${dated}; check them: ${s}`);
      } else if (parts.length > 0) {
        const total = money(parts[0]![1]!, parts[0]![2]!);
        for (let y = 1; y <= n; y++) {
          signOn.push({ year: y, amount: fromLetter(total / n, n > 1 ? `${n} equal yearly payments of ${total}` : undefined) });
        }
      }
      if (signOn.length > 0 && !offer.signOn) {
        offer.signOn = signOn;
        for (const p of signOn) note(`signOn.year${p.year}`, p.amount.value, s);
      }
    }

    // A clause that says "guaranteed" without "not": "..., which is not guaranteed" alone does not make a bonus guaranteed.
    const guaranteed = s
      .split(/[,;:]|\s+(?:and|but)\s+/i)
      .some((c) => /guarantee/i.test(c) && !/\bnot\s+(?:be\s+)?guaranteed|\bnon-?guaranteed|\bno\s+guarantee|\bnever\s+guaranteed/i.test(c));
    if (guaranteed && /bonus/i.test(s) && !/sign[- ]?on|signing/i.test(s) && !offer.bonusGuaranteed) {
      const m = s.match(new RegExp(MONEY, "i"));
      if (m) {
        const year = paidYear(s) ?? 1;
        offer.bonusGuaranteed = [{ year, amount: fromLetter(money(m[1]!, m[2]!)) }];
        note(`bonusGuaranteed.year${year}`, money(m[1]!, m[2]!), s);
      }
    }

    if (/target/i.test(s) && /bonus/i.test(s) && !offer.bonusTarget) {
      const pct = s.match(/(\d+(?:\.\d+)?)\s?%/);
      const amt = s.match(new RegExp(MONEY, "i"));
      if (pct) {
        notes.push(`target bonus is ${pct[1]}% of base: ${s}`);
        offer.bonusTarget = { value: Number(pct[1]), source: "letter", note: "percent of base" };
      } else if (amt) {
        offer.bonusTarget = fromLetter(money(amt[1]!, amt[2]!));
        note("bonusTarget", offer.bonusTarget.value, s);
      }
    }

    const rsu = s.match(new RegExp(NUMBER + String.raw`\s+(?:restricted stock units|RSUs?)\b`, "i"));
    const option = s.match(new RegExp(String.raw`options? to (?:purchase|buy)\s+` + NUMBER + String.raw`\s+shares`, "i")) ??
      s.match(new RegExp(NUMBER + String.raw`\s+(?:stock\s+|share\s+)?options\b`, "i"));
    const rsuValue = s.match(new RegExp(String.raw`RSUs?[^$]{0,40}(?:valued at|value of|worth)\s+` + MONEY, "i"));
    // "price of $X per share", but an option's exercise/strike price is its strike, not the offer's share price.
    if (rsu || option || rsuValue) {
      const kind = option && !rsu && !rsuValue ? "option" : "rsu";
      const priceM = s.match(new RegExp(String.raw`(?<!exercise |strike |purchase )(?:price|valued) of\s+` + MONEY + String.raw`\s*(?:per|a|/)\s*share`, "i"));
      const strikeM = s.match(new RegExp(String.raw`(?:exercise|strike|purchase) price[^$]{0,30}` + MONEY, "i"));
      let shares: number | undefined;
      if (rsu) shares = money(rsu[1]!);
      else if (option) shares = money(option[1]!);
      else if (rsuValue && priceM) shares = Math.floor(money(rsuValue[1]!, rsuValue[2]!) / money(priceM[1]!));
      if (shares !== undefined) {
        const grant: NonNullable<OfferInput["grants"]>[number] = {
          kind,
          company: "public",
          shares: fromLetter(shares, rsuValue && !rsu ? `grant value ${money(rsuValue[1]!, rsuValue[2]!)} at the offer's share price` : undefined),
          vesting: {},
        };
        if (priceM) grant.offerPrice = fromLetter(money(priceM[1]!));
        if (strikeM) grant.strikePrice = fromLetter(money(strikeM[1]!));
        grants.push(grant);
        note(`grant${grants.length}.shares`, shares, s);
        if (priceM) note(`grant${grants.length}.offerPrice`, money(priceM[1]!), s);
        if (strikeM) note(`grant${grants.length}.strikePrice`, money(strikeM[1]!), s);
      }
    }

    if (/strike|exercise price|purchase price/i.test(s) && grants.length > 0 && !grants[grants.length - 1]!.strikePrice) {
      const m = s.match(new RegExp(String.raw`(?:exercise|strike|purchase) price[^$]{0,30}` + MONEY, "i"));
      if (m) {
        grants[grants.length - 1]!.strikePrice = fromLetter(money(m[1]!));
        note(`grant${grants.length}.strikePrice`, money(m[1]!), s);
      }
    }

    if (/\bvest/i.test(s) && grants.length > 0) {
      const v = grants[grants.length - 1]!.vesting as Record<string, unknown>;
      const years = s.match(/over\s+(?:a\s+)?(one|two|three|four|five|[1-5])[- ]years?/i);
      if (years) v.totalMonths = (WORD_NUMBERS[years[1]!.toLowerCase()] ?? Number(years[1]!)) * 12;
      const cliff = s.match(/(one|two|six|twelve|[0-9]+)[- ](year|month)s?[- ]cliff/i) ?? s.match(/cliff of (one|six|twelve|[0-9]+) (year|month)s?/i);
      if (cliff) {
        const n = { one: 1, two: 2, six: 6, twelve: 12 }[cliff[1]!.toLowerCase()] ?? Number(cliff[1]!);
        v.cliffMonths = cliff[2]!.toLowerCase() === "year" ? n * 12 : n;
      }
      if (/\bmonthly\b/i.test(s)) v.everyMonths = 1;
      else if (/\bquarterly\b/i.test(s)) v.everyMonths = 3;
      else if (/\b(annually|yearly|each year)\b/i.test(s)) v.everyMonths = 12;
      const pcts = s.match(/(\d+(?:\.\d+)?)%[\s,/]+(\d+(?:\.\d+)?)%[\s,/]+(\d+(?:\.\d+)?)%[\s,/]+(?:and\s+)?(\d+(?:\.\d+)?)%/);
      if (pcts) v.yearPercents = [pcts[1], pcts[2], pcts[3], pcts[4]].map(Number);
      if (years || cliff || pcts) note(`grant${grants.length}.vesting`, JSON.stringify(v), s);
    }

    if (/privately held|private company|409a|preferred (?:stock|share|price)/i.test(s)) {
      for (const g of grants) g.company = "private";
      const pref = s.match(new RegExp(String.raw`preferred[^$]{0,40}` + MONEY, "i"));
      if (pref && grants.length > 0) grants[grants.length - 1]!.preferredPrice = fromLetter(money(pref[1]!));
      notes.push(`private company stock: cannot be sold today; add an estimate of a common share's value: ${s}`);
    }

    if (/refresh/i.test(s)) {
      notes.push(`refresh grant mentioned; it counts only when promised in writing with an amount: ${s}`);
    }

    if (/outside (?:employment|activities|work)|moonlight|side (?:work|projects?|business)|other employment/i.test(s)) {
      offer.sideWork = "ask";
      notes.push(`side-work clause: ${s}`);
    }
  }

  // A private grant read before the "privately held" sentence keeps that label; one read after keeps it too.
  if (notes.some((n) => n.startsWith("private company stock"))) for (const g of grants) g.company = "private";

  if (offer.bonusTarget?.note === "percent of base") {
    if (offer.base) {
      const pct = offer.bonusTarget.value;
      offer.bonusTarget = fromLetter((offer.base.value * pct) / 100, `${pct}% of base`);
      note("bonusTarget", offer.bonusTarget.value, `${pct}% of base`);
    } else {
      delete offer.bonusTarget;
      notes.push("target bonus is a percent of base, but no base salary was read");
    }
  }
  if (grants.length > 0) offer.grants = grants;

  const missing: string[] = [];
  if (!offer.base) missing.push("base");
  if (!offer.startDate) missing.push("startDate");
  grants.forEach((g, i) => {
    if (g.kind === "option" && !g.strikePrice) missing.push(`grants[${i}].strikePrice`);
    if (g.company === "public" && !g.marketPrice) missing.push(`grants[${i}].marketPrice (look up the price on the offer day)`);
    if (g.company === "private" && !g.commonPrice) missing.push(`grants[${i}].commonPrice (estimate of a common share's value)`);
  });
  missing.push("label");

  return { offer, found, missing, notes };
}
