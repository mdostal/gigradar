// Freshness of a skill, concept or methodology (PANT-2178), computed when
// read and never stored, so it cannot go stale in the database.
//
// It borrows FSRS's forgetting curve: retrievability after `t` days is
// (1 + F * t / S) ^ D with D = -0.5 and F = 19/81, which makes it exactly
// 0.9 when `t` equals the stability `S`. Stability grows with the fluency
// tier: something only seen once fades in weeks, something the owner
// designed with stays usable for years.
//
// The clock starts at `last_practiced_at`, or at `valid_to` when the node
// has ended and no practice date is known. With neither the score is null:
// unknown, never "forgotten" (the graph has no false negatives).
import type { FluencyTier } from "./schema.js";

const DECAY = -0.5;
const FACTOR = 19 / 81;
const DAY_MS = 86_400_000;

/** Days until freshness falls to 0.9, by tier. Unset tier uses `working`. */
export const FLUENCY_STABILITY_DAYS: Record<FluencyTier, number> = {
  exposure: 45,
  working: 365,
  proficient: 3 * 365,
  architect: 6 * 365,
  rusty: 45,
};

/** Below this score a node reads as rusty even when its tier says otherwise. */
export const RUSTY_BELOW = 0.7;

export interface Freshness {
  /** 0..1, 1 = practiced today. Null when no date says when it was last used. */
  score: number | null;
  /** True when the tier says rusty or the score fell below RUSTY_BELOW; null when unknown. */
  rusty: boolean | null;
  /** Which date the clock started from. */
  basis: "last_practiced_at" | "valid_to" | null;
  daysSince: number | null;
  stabilityDays: number;
}

/**
 * The latest instant a partial ISO date can mean ("2019" is the end of
 * 2019, "2019-05" the end of May), so a coarse date never makes a skill
 * look older than it is. NaN when unreadable.
 */
export function endOfPeriod(text: string): number {
  const value = text.trim();
  const year = /^(\d{4})$/.exec(value);
  if (year) return Date.UTC(Number(year[1]) + 1, 0, 1) - 1;
  const month = /^(\d{4})-(\d{2})$/.exec(value);
  if (month) return Date.UTC(Number(month[1]), Number(month[2]), 1) - 1;
  const day = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (day) return Date.UTC(Number(day[1]), Number(day[2]) - 1, Number(day[3]) + 1) - 1;
  return Date.parse(value);
}

/** FSRS retrievability after `days` at `stabilityDays`. */
export function retrievability(days: number, stabilityDays: number): number {
  return Math.pow(1 + (FACTOR * Math.max(0, days)) / stabilityDays, DECAY);
}

export function computeFreshness(
  node: { fluencyTier: FluencyTier | null; lastPracticedAt: string | null; validTo: string | null },
  now: Date | string = new Date(),
): Freshness {
  const stabilityDays = FLUENCY_STABILITY_DAYS[node.fluencyTier ?? "working"];
  const basis = node.lastPracticedAt ? "last_practiced_at" : node.validTo ? "valid_to" : null;
  const at = basis === "last_practiced_at" ? endOfPeriod(node.lastPracticedAt!) : basis === "valid_to" ? endOfPeriod(node.validTo!) : NaN;
  const nowMs = typeof now === "string" ? Date.parse(now) : now.getTime();
  if (basis === null || Number.isNaN(at) || Number.isNaN(nowMs)) {
    return { score: null, rusty: node.fluencyTier === "rusty" ? true : null, basis: null, daysSince: null, stabilityDays };
  }
  const daysSince = Math.max(0, Math.floor((nowMs - at) / DAY_MS));
  const score = Math.round(retrievability(daysSince, stabilityDays) * 1000) / 1000;
  return { score, rusty: node.fluencyTier === "rusty" || score < RUSTY_BELOW, basis, daysSince, stabilityDays };
}
