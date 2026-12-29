// Vest dates by the grant's real schedule (#725): cliff, period and a
// back-loaded split, never an even split by year.
import type { Vesting } from "./schema.js";

export interface VestEvent {
  /** Months after the vest start. */
  month: number;
  /** Share of the grant vesting on this date (0..1). */
  fraction: number;
}

/**
 * Every vest date of a schedule with the share of the grant it releases.
 * Periods fall every `everyMonths` months; with `yearPercents` each grant
 * year's percent is spread evenly over that year's periods. Anything due
 * before the cliff is released together on the cliff date.
 */
export function vestEvents(v: Vesting): VestEvent[] {
  const periods = v.totalMonths / v.everyMonths;
  const raw: VestEvent[] = [];
  for (let i = 1; i <= periods; i++) {
    const month = i * v.everyMonths;
    let fraction: number;
    if (v.yearPercents) {
      const year = Math.ceil(month / 12);
      const inYear = countPeriodsInYear(v, year);
      fraction = (v.yearPercents[year - 1] ?? 0) / 100 / inYear;
    } else {
      fraction = 1 / periods;
    }
    raw.push({ month, fraction });
  }

  if (v.cliffMonths === 0) return raw.filter((e) => e.fraction > 0);
  let atCliff = 0;
  const out: VestEvent[] = [];
  for (const e of raw) {
    if (e.month <= v.cliffMonths) atCliff += e.fraction;
    else out.push(e);
  }
  if (atCliff > 0) out.unshift({ month: v.cliffMonths, fraction: atCliff });
  return out.filter((e) => e.fraction > 0);
}

function countPeriodsInYear(v: Vesting, year: number): number {
  let n = 0;
  for (let m = v.everyMonths; m <= v.totalMonths; m += v.everyMonths) {
    if (Math.ceil(m / 12) === year) n++;
  }
  return n;
}

/** Whole months from `from` to `to` (ISO dates); a partial month does not count. */
export function monthsBetween(from: string, to: string): number {
  const [fy = 0, fm = 1] = from.split("-").map(Number);
  const [ty = 0, tm = 1] = to.split("-").map(Number);
  let months = (ty - fy) * 12 + (tm - fm);
  // Same rule as addMonths: Jan 31 plus one month is Feb 28, a whole month.
  if (addMonths(from, months) > to) months -= 1;
  return months;
}

/** `date` plus `months` months, clamped to the end of a shorter month. */
export function addMonths(date: string, months: number): string {
  const [y = 0, m = 1, d = 1] = date.split("-").map(Number);
  const total = y * 12 + (m - 1) + months;
  const ny = Math.floor(total / 12);
  const nm = (total % 12) + 1;
  const last = new Date(Date.UTC(ny, nm, 0)).getUTCDate();
  const nd = Math.min(d, last);
  return `${String(ny).padStart(4, "0")}-${String(nm).padStart(2, "0")}-${String(nd).padStart(2, "0")}`;
}

/** Days from `from` to `to` (ISO dates). */
export function daysBetween(from: string, to: string): number {
  return (Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000;
}

/**
 * Months from the offer's start to `date`, counting a partial month as a
 * fraction: the first anniversary is 12 and the 20th of the next month is
 * about 12.6. Offer year n holds months above 12(n-1) up to 12n.
 */
export function offerMonth(startDate: string, date: string): number {
  const whole = monthsBetween(startDate, date);
  const at = addMonths(startDate, whole);
  if (at === date) return whole;
  return whole + daysBetween(at, date) / daysBetween(at, addMonths(startDate, whole + 1));
}

/** The offer year (1 = the first twelve months) a date falls in; anything before the start counts in year 1. */
export function offerYear(startDate: string, date: string): number {
  return Math.max(1, Math.ceil(offerMonth(startDate, date) / 12));
}
