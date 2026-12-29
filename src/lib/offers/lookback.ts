// Look-back (#725): what an old offer's equity turned out to be worth, using
// the real share price on each vest date. Prices come in as looked-up
// Figures (the caller fetches them); a vest date with no price on or before
// it is listed, never guessed.
import { grantName, YEARS } from "./compare.js";
import type { Figure, Offer } from "./schema.js";
import { addMonths, daysBetween, offerYear, vestEvents } from "./vesting.js";

export interface PricePoint {
  /** Grant label or 0-based index in `offer.grants`. */
  grant: string | number;
  date: string;
  price: Figure;
}

export interface LookBackVest {
  grant: string;
  date: string;
  year: number;
  shares: number;
  price: number | null;
  priceDate: string | null;
  value: number;
}

export interface LookBack {
  label: string;
  vests: LookBackVest[];
  /** Equity value realised per offer year, at the real prices; `total` is their sum (the four offer years). */
  years: number[];
  total: number;
  missingPrices: { grant: string; date: string }[];
  warnings: string[];
}

const round = (n: number) => Math.round(n * 100) / 100;

/** A price older than this many days before a vest date is used, with a warning. */
const STALE_DAYS = 7;

/** Values every vest of an offer's counted grants at the latest given price on or before its date. */
export function lookBackOffer(offer: Offer, prices: PricePoint[], asOf: string): LookBack {
  const vests: LookBackVest[] = [];
  const missingPrices: LookBack["missingPrices"] = [];
  const warnings: string[] = [];
  const years = Array.from({ length: YEARS }, () => 0);
  let late = 0;

  offer.grants.forEach((g, i) => {
    const name = grantName(g, i);
    if (g.refresh && g.inWriting !== true) return;
    const own = prices
      .filter((p) => p.grant === i || p.grant === name)
      .sort((a, b) => a.date.localeCompare(b.date));
    if (own.some((p) => p.price.source !== "looked-up")) {
      warnings.push(`${name}: some prices are not labelled looked-up.`);
    }
    const start = g.vestStart ?? offer.startDate;
    for (const e of vestEvents(g.vesting)) {
      const date = addMonths(start, e.month);
      if (date > asOf) continue;
      const year = offerYear(offer.startDate, date);
      const shares = g.shares.value * e.fraction;
      const point = [...own].reverse().find((p) => p.date <= date);
      if (!point) {
        missingPrices.push({ grant: name, date });
        vests.push({ grant: name, date, year, shares, price: null, priceDate: null, value: 0 });
        continue;
      }
      if (daysBetween(point.date, date) > STALE_DAYS) {
        warnings.push(`${name}: the price for the ${date} vest is from ${point.date}.`);
      }
      const perShare = g.kind === "rsu" ? point.price.value : Math.max(0, point.price.value - g.strikePrice!.value);
      const value = shares * perShare;
      if (year <= YEARS) years[year - 1] = (years[year - 1] ?? 0) + value;
      else late += value;
      vests.push({ grant: name, date, year, shares, price: point.price.value, priceDate: point.date, value: round(value) });
    }
  });

  if (late > 0) {
    warnings.push(`vests after year ${YEARS} are listed but not in the total (${round(late)} at the real prices).`);
  }
  return {
    label: offer.label,
    vests,
    years: years.map(round),
    total: round(years.reduce((a, b) => a + b, 0)),
    missingPrices,
    warnings,
  };
}
