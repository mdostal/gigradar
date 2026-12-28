import type { ClaimApplyItemInput } from "../store/apply-queue.js";
import { getGig, type DbOption } from "../store/gigs.js";
import type { Config } from "../types.js";
import { needsPayCheck } from "../matching/comp-detection.js";
import { scoreQueueCandidate } from "./pacing.js";
import { privatePayPriority } from "./pay.js";

export type ApplyConfigSource = Pick<Config, "apply"> & Partial<Pick<Config, "groups" | "sources" | "profile">>;
export type RankingOptions = DbOption & { now?: string; readOnly?: boolean };

export function buildRankKey(config: ApplyConfigSource, opts: RankingOptions = {}): NonNullable<ClaimApplyItemInput["rankKey"]> {
  const levels = config.apply?.priorityLevels ?? [];
  const nowMs = new Date(opts.now ?? Date.now()).getTime();
  return (key, needsCheck, meta) => {
    const gig = getGig(key, opts);
    const index = levels.findIndex(level => level.id === gig?.priorityLevel);
    return [
      needsCheck ? 1 : 0,
      gig && privatePayPriority(gig, config) < 0 ? 0 : 1,
      index < 0 ? 0 : levels.length - index,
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
      return needsCheck || !gig ? 0 : privatePayPriority(gig, config);
    } };
  }
  return {};
}
