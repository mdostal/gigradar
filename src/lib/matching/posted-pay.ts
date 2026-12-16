import type { Gig } from "../types.js";

const HOURS_PER_YEAR = 40 * 52;

/** Posted pay as a yearly figure, using a 40-hour week to compare units. Undefined when no rate is posted. */
export function annualPostedPay(rate: Gig["rate"] | undefined): number | undefined {
  const amount = rate?.max ?? rate?.min;
  if (!rate || amount === undefined || !Number.isFinite(amount) || amount <= 0) return undefined;
  if (rate.unit === "hour") return amount * HOURS_PER_YEAR;
  if (rate.unit === "month") return amount * 12;
  return amount;
}

export function effectiveAnnualPostedPay(gig: Gig): number | null {
  return gig.compAnomaly?.status === "flagged-unverified" ? null : annualPostedPay(gig.rate) ?? null;
}
