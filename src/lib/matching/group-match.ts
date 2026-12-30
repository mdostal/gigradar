// multi-group-architecture epic. A gig can clear zero, one, or several of
// the owner's configured Groups at once (owner's own words, 2026-09-01:
// "it can cross over and be in multiple lists but still if we apply, we
// only apply to the singular gig ONCE") — mirrors how a gig can already
// clear more than one EngagementProfile (Gig.matchedProfileIds), one level
// up. gate()/tiering.ts's tier() get ZERO signature changes here — this is
// a pure orchestration layer calling each, once per group, never a rewrite
// of either.
//
// customizable-tier-scoring epic extends this to also compute/return each
// group's own MatchResult.score (gate()'s own return already computes it
// — previously discarded, never surfaced past this function) and to
// choose HOW each group's tier is computed: the existing keyword
// classifier (tiering.ts's tier(), default, unchanged) or, per
// GroupConfig.tierScoring, matching/score-tiering.ts's computeTier().
// `scorePopulations` is the one caller-supplied, optional input that
// keeps this function 100% pure (no I/O) even for "percentile" mode — see
// score-tiering.ts's own header comment for why the population is fetched
// by the caller (apply/runner.ts), never here.
import type { Gig, GroupConfig, MatchBand, Profile, Tier } from "../types.js";
import { gate } from "./gate.js";
import { EMPTY_ROLE_AREA_CONFIG, tier } from "./tiering.js";
import { isDutyFitOn, type ExperienceLookup } from "./duty-fit.js";
import { groupRoleTier } from "./role-tier.js";
import { computeTier } from "./score-tiering.js";
import { computeMatchBand, resolveNearBandTolerancePct } from "./match-band.js";

export interface GroupMatchResult {
  /** Every group whose gate this gig cleared — never a partial/fabricated list, empty when it cleared none. */
  matchedGroupIds: string[];
  /**
   * Every evaluated group's OWN tier result, independent of whether that
   * group's gate passed — mirrors how the existing flat `tier` field is
   * already independent of gate pass/fail (see tiering.ts's own header
   * comment). A group a gig failed can still be worth showing as, say,
   * "yellow" rather than silently omitted.
   */
  groupTiers: Record<string, Tier>;
  /** Every evaluated group's OWN score (gate()'s MatchResult.score), independent of pass/fail — customizable-tier-scoring epic. */
  groupScores: Record<string, number>;
  /**
   * rate-band-match-quality epic. Every evaluated group's OWN MatchBand
   * (match-band.ts's computeMatchBand()), independent of pass/fail — same
   * per-group shape as groupTiers/groupScores above. Tolerance is each
   * group's own real, owner-tunable `GroupConfig.matchQuality.
   * nearBandTolerancePct` (match-band.ts's `resolveNearBandTolerancePct()`),
   * falling back to the documented default when unset.
   */
  groupBands: Record<string, MatchBand>;
  /**
   * new-domain-group-live-verification story. Every evaluated group's OWN
   * `matchedProfiles` (gate.ts's own per-group result), independent of
   * pass/fail — same per-group shape as groupTiers/groupScores/groupBands
   * above. Real, live-verified gap this closes: the flat, primary-group-
   * anchored `Gig.matchedProfileIds` (runner.ts) was the ONLY source a
   * non-primary group's own giglist page had for "which profile did this
   * gig clear," so it displayed the WRONG group's own profile id there.
   */
  groupProfileIds: Record<string, string[]>;
}

/**
 * Evaluates one gig against every group in `groups` (already narrowed to
 * whatever this gig's source is in scope for — see runner.ts's own
 * scoping logic, `SourceConfig.groupIds ?? every configured group`).
 * Pure, no I/O — directly unit-testable without a real Gig/store.
 *
 * `scorePopulations` (optional, customizable-tier-scoring epic): a
 * pre-fetched `Record<groupId, number[]>` of OTHER gigs' scores for any
 * group whose `tierScoring.kind === "percentile"` — omitted or missing an
 * entry for a given group falls back to an empty population (see
 * score-tiering.ts's `computeTier()` for what that means: ranks at the
 * middle, 0.5, rather than crashing or silently favoring one tier).
 */
export function matchGroups(
  gig: Gig,
  groups: GroupConfig[],
  profile: Profile,
  scorePopulations: Record<string, number[]> = {},
  experience?: ExperienceLookup,
): GroupMatchResult {
  const matchedGroupIds: string[] = [];
  const groupTiers: Record<string, Tier> = {};
  const groupScores: Record<string, number> = {};
  const groupBands: Record<string, MatchBand> = {};
  const groupProfileIds: Record<string, string[]> = {};
  for (const group of groups) {
    // adjacent-role-fit (PANT-4309): a group judged on duties decides its role
    // tier once here and hands that same decision to the gate's fit check.
    const roleTier = isDutyFitOn(group.dutyFit) ? groupRoleTier(gig, group, experience) : undefined;
    const gateResult = gate(gig, group.needs, profile, group.roleArea, roleTier);
    if (gateResult.pass) matchedGroupIds.push(group.id);
    groupScores[group.id] = gateResult.score;
    groupProfileIds[group.id] = gateResult.matchedProfiles;

    const mode = group.tierScoring ?? { kind: "keyword" as const };
    groupTiers[group.id] =
      mode.kind === "keyword"
        ? (roleTier ?? tier(gig, group.roleArea ?? EMPTY_ROLE_AREA_CONFIG)).tier
        : computeTier(gateResult.score, mode, scorePopulations[group.id] ?? []).tier;

    groupBands[group.id] = computeMatchBand(gig, group.needs.engagementProfiles, resolveNearBandTolerancePct(group)).band;
  }
  return { matchedGroupIds, groupTiers, groupScores, groupBands, groupProfileIds };
}
