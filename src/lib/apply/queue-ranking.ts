import type { ClaimApplyItemInput } from "../store/apply-queue.js";
import { getGig, type DbOption } from "../store/gigs.js";
import type { StoredGig } from "../store/types.js";
import type { Config } from "../types.js";
import { needsPayCheck } from "../matching/comp-detection.js";
import { bestGroupTier, scoreQueueCandidate, unknownPayNeutral } from "./pacing.js";
import { hasPrivatePayFloor, privatePayPriority } from "./pay.js";
import { isPayUnknown as isPayUnknownFigure } from "../matching/pay-unknown.js";

export type ApplyConfigSource = Pick<Config, "apply"> & Partial<Pick<Config, "groups" | "sources" | "profile">>;
export type RankingOptions = DbOption & { now?: string; readOnly?: boolean };

/** The place for good gigs with unknown pay. Never a level: not stored on a gig, not an id in `priorityLevels`. */
export const PAY_NOT_POSTED = "pay-not-posted";

export interface LevelPosition {
  /** Higher goes first. 0 means no position. */
  rank: number;
  levelId: string | null;
  slot: "level" | typeof PAY_NOT_POSTED | "none";
  /** Levels in one turn group share a rank. Not set yet. */
  turnGroup?: string;
}

/** A green gig that no level takes because its pay is not posted, or cannot be compared as posted. */
function isPayUnknown(gig: StoredGig): boolean {
  // The owner's pin to no level is a decision, not a gap to fill.
  if (gig.priorityLevelSource === "manual" && gig.priorityLevel == null) return false;
  if (gig.assessment === "title-only" || bestGroupTier(gig) !== "green") return false;
  return (gig.rate?.min == null && gig.rate?.max == null)
    || gig.unleveledCause === "hours-unknown" || gig.unleveledCause === "not-comparable";
}

/**
 * Where a gig stands in the order, worked out from the config each time. One
 * place per level, plus "pay not posted" in front of `apply.payNotPostedBefore`:
 * by default the last level, or after the level when there is only one.
 */
export function levelPosition(gig: StoredGig | undefined, config: ApplyConfigSource): LevelPosition {
  const levels = config.apply?.priorityLevels ?? [];
  const none: LevelPosition = { rank: 0, levelId: null, slot: "none" };
  if (!gig || !levels.length) return none;
  const named = levels.findIndex(level => level.id === config.apply?.payNotPostedBefore);
  const before = named >= 0 ? named : Math.max(1, levels.length - 1);
  const index = levels.findIndex(level => level.id === gig.priorityLevel);
  if (index >= 0) return { rank: levels.length - index + (index < before ? 1 : 0), levelId: levels[index]!.id, slot: "level" };
  return isPayUnknown(gig) ? { rank: levels.length - before + 1, levelId: null, slot: PAY_NOT_POSTED } : none;
}

export function buildRankKey(config: ApplyConfigSource, opts: RankingOptions & { gigOf?: (key: string) => StoredGig | undefined } = {}): NonNullable<ClaimApplyItemInput["rankKey"]> {
  const nowMs = new Date(opts.now ?? Date.now()).getTime();
  return (key, needsCheck, meta) => {
    const gig = opts.gigOf ? opts.gigOf(key) : getGig(key, opts);
    return [
      needsCheck ? 1 : 0,
      gig && privatePayPriority(gig, config) < 0 ? 0 : 1,
      levelPosition(gig, config).rank,
      // Doubtful pay goes first inside its level: a real but unusual rate must not lose to average pay.
      needsPayCheck(gig) ? 1 : 0,
      scoreQueueCandidate({ ...meta, needsCheck }, gig, config, nowMs),
    ];
  };
}

export function queueRanking(config: ApplyConfigSource, opts: RankingOptions): Pick<ClaimApplyItemInput, "rankKey" | "priority"> {
  if (config.apply?.priorityLevels?.length) return { rankKey: buildRankKey(config, opts) };
  // Without levels the composite score remains opt-in.
  if (config.apply?.ranking !== undefined) {
    const now = new Date(opts.now ?? Date.now()).toISOString();
    return { priority: (key, needsCheck, meta) => scoreQueueCandidate({
      payTop: meta?.payTop ?? null, hasDraft: meta?.hasDraft ?? false, createdAt: meta?.createdAt ?? now, needsCheck,
    }, getGig(key, opts), config, Date.parse(now)) };
  }
  if (config.groups?.some(g => g.needs.engagementProfiles.some(p => p.privateFloor !== undefined))) {
    return { priority: (key, needsCheck) => {
      const gig = getGig(key, opts);
      if (needsCheck || !gig) return 0;
      // Unknown pay must not lower a job (#657): it stands with the gigs that clear the floor,
      // unless the owner chose `apply.unknownPay: "lowest"` (#749).
      const floor = privatePayPriority(gig, config);
      return floor === 0 && unknownPayNeutral(config) && isPayUnknownFigure(gig) && hasPrivatePayFloor(gig, config) ? 1 : floor;
    } };
  }
  return {};
}
