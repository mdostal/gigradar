// The daily top list for one line of work (PANT-1910): the best new
// opportunities, ranked by pay, fit and closing date. Pure: it takes gigs
// and a clock and returns the ranked list, with the parts of each score so
// the page can say why something ranks where it does.
//
// Pay is the POSTED rate only. The owner's private floors and asks are not
// read here, so they cannot appear in the brief.
import { closesAtMs } from "../sources/closes-at.js";
import type { DbOption } from "../store/gigs.js";
import type { StoredGig } from "../store/types.js";
import type { Gig, ScamAlertSummary, Tier } from "../types.js";
import { evaluateScamAlertGate, getCounterpartyVerificationForGig } from "../forensics/counterparty-vet.js";
import type { DailyBriefSettings } from "./settings.js";
import type { CompanySlotMark } from "../apply/company-slots.js";

import { effectiveAnnualPostedPay } from "../matching/posted-pay.js";
export { annualPostedPay } from "../matching/posted-pay.js";

const DAY_MS = 86_400_000;

export interface DailyPick {
  gigKey: string;
  title: string;
  company?: string;
  url: string;
  sourceId: string;
  compAnomaly?: Gig["compAnomaly"];
  scamAlert?: ScamAlertSummary;
  rate?: Gig["rate"];
  closesAt?: string;
  firstSeen: string;
  tier: Tier | null;
  /** This line's own fit score for the gig (0 to 1), or null when it was never scored. */
  fit: number | null;
  /** True when it was first seen before the brief's "new" window and fills a short list. */
  carriedOver: boolean;
  /** 0 to 1; higher ranks first within new and within carried-over. */
  score: number;
  /** Each 0 to 1, before weighting. */
  parts: { pay: number; fit: number; closing: number };
  /** At a budgeted employer (#434): e.g. "+3 waitlisted siblings at Coinbase". */
  companySlotNote?: string;
}

function lineTier(gig: StoredGig, groupId: string): Tier | null {
  return gig.matchedGroupTiers?.[groupId] ?? gig.tier ?? null;
}

function lineFit(gig: StoredGig, groupId: string): number | null {
  const score = gig.matchedGroupScores?.[groupId] ?? gig.matchScore;
  return typeof score === "number" && Number.isFinite(score) ? Math.min(1, Math.max(0, score)) : null;
}

/** True when the gig can be in this line's brief at `nowMs`. */
export function isDailyCandidate(gig: StoredGig, groupId: string, nowMs: number): boolean {
  if (gig.status !== "new" || gig.unavailableSince) return false;
  if (!gig.matchedGroupIds?.includes(groupId)) return false;
  if (lineTier(gig, groupId) === "red") return false;
  if (gig.aiFlags?.[groupId]?.confirmed === false) return false;
  const closes = closesAtMs(gig.closesAt);
  return closes === undefined || closes > nowMs;
}

export interface RankDailyPicksInput {
  gigs: StoredGig[];
  groupId: string;
  settings: DailyBriefSettings;
  nowMs: number;
  /** Gigs first seen at or after this are "new" today. */
  newSinceMs: number;
  /** Optional database handle for looking up cached counterparty verifications. */
  dbOption?: DbOption;
  /**
   * Company slot plan per gig key (companySlotMarks()). A waitlisted role
   * is left out: its employer's locked best-fit role stands for it, with
   * the number waiting behind it.
   */
  companySlots?: ReadonlyMap<string, CompanySlotMark>;
}

/**
 * The line's top list: today's new opportunities by score, then (only when
 * there are fewer than `settings.size`) still-new ones from the last
 * `carryOverDays`, marked as carried over.
 */
export function rankDailyPicks({ gigs, groupId, settings, nowMs, newSinceMs, dbOption, companySlots }: RankDailyPicksInput): DailyPick[] {
  const carrySinceMs = newSinceMs - settings.carryOverDays * DAY_MS;
  const candidates = gigs.filter((g) => isDailyCandidate(g, groupId, nowMs) && Date.parse(g.firstSeen) >= carrySinceMs
    && companySlots?.get(g.key)?.slotState !== "waitlisted");
  const topPay = Math.max(0, ...candidates.map((g) => effectiveAnnualPostedPay(g) ?? 0));
  const { weights } = settings;
  const weightSum = weights.pay + weights.fit + weights.closing;
  const windowMs = settings.closingWindowDays * DAY_MS;

  const picks = candidates.map((gig): DailyPick => {
    const pay = effectiveAnnualPostedPay(gig);
    const fit = lineFit(gig, groupId);
    const closes = closesAtMs(gig.closesAt);
    const slot = companySlots?.get(gig.key);
    const parts = {
      pay: pay !== null && topPay > 0 ? pay / topPay : 0,
      fit: fit ?? 0,
      // 1 when it closes now, 0 at the edge of the window or with no stated date.
      closing: closes === undefined ? 0 : Math.min(1, Math.max(0, 1 - (closes - nowMs) / windowMs)),
    };
    const scamAlert = dbOption
      ? (evaluateScamAlertGate(getCounterpartyVerificationForGig(gig, dbOption)).warning ?? undefined)
      : undefined;
    return {
      gigKey: gig.key,
      title: gig.title,
      ...(gig.company ? { company: gig.company } : {}),
      url: gig.url,
      sourceId: gig.sourceId,
      ...(gig.compAnomaly ? { compAnomaly: gig.compAnomaly } : {}),
      ...(scamAlert ? { scamAlert } : {}),
      ...(gig.rate ? { rate: gig.rate } : {}),
      ...(gig.closesAt ? { closesAt: gig.closesAt } : {}),
      firstSeen: gig.firstSeen,
      tier: lineTier(gig, groupId),
      fit,
      carriedOver: Date.parse(gig.firstSeen) < newSinceMs,
      score: (weights.pay * parts.pay + weights.fit * parts.fit + weights.closing * parts.closing) / weightSum,
      parts,
      ...(slot && slot.waitlistedSiblings > 0
        ? { companySlotNote: `+${slot.waitlistedSiblings} waitlisted sibling${slot.waitlistedSiblings === 1 ? "" : "s"} at ${gig.company ?? "this employer"}` }
        : {}),
    };
  });

  picks.sort(
    (a, b) =>
      Number(a.carriedOver) - Number(b.carriedOver) ||
      b.score - a.score ||
      b.firstSeen.localeCompare(a.firstSeen) ||
      a.gigKey.localeCompare(b.gigKey),
  );
  return picks.slice(0, settings.size);
}
