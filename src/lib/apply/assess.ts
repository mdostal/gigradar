// The deterministic part of judging one gig (a-assess-gig-check-submit,
// PANT-3102): the primary group's gate, every in-scope group's gate, tier and
// band (matchGroups()), and the flat tier. Extracted from runRadar()'s
// per-gig body so a scan, check_submit's transient gig and the importers all
// judge a gig the same way. Synchronous: no LLM, no network. The AI steps
// (comp anomaly reconciliation, AI verification, the rank-bucket overlay)
// stay with the runner, around this call.
import { assignPriorityLevel } from "../matching/priority-level.js";
import { gate } from "../matching/gate.js";
import { matchGroups } from "../matching/group-match.js";
import { computeTier } from "../matching/score-tiering.js";
import { EMPTY_ROLE_AREA_CONFIG, tier } from "../matching/tiering.js";
import { groupRoleTier, needsExperience } from "../matching/role-tier.js";
import type { ExperienceLookup } from "../matching/duty-fit.js";
import { experienceLookup } from "../career-graph/duty-experience.js";
import { listGroupScores, type DbOption } from "../store/gigs.js";
import type { Config, Gig, GigAssessmentKind, GroupConfig, MatchBand, MatchResult, Tier } from "../types.js";

export interface AssessGigOptions extends DbOption {
  /** The groups to judge against. Defaults to the gig's source's `groupIds` scope, else every group. */
  groups?: GroupConfig[];
  /** The scan runner waits for the final, verified group ids. */
  deferPriority?: boolean;
  /** Score populations for "percentile" groups, by group id. Read once with listGroupScores() when absent. */
  scorePopulations?: Record<string, number[]>;
  /**
   * The owner's record for groups judged on duties (`dutyFit`). Built from
   * the career graph when absent and a group needs it; a caller judging many
   * gigs passes one so the graph is read once per pass.
   */
  experience?: ExperienceLookup;
}

export interface GigAssessment {
  /** The primary (first in-scope) group's gate; a failing placeholder when no group is in scope. */
  gate: MatchResult;
  /** The flat tier, from the primary group's own tier scoring. */
  tier: Tier;
  tierReasons: string[];
  /** The primary group's rate band; "out-of-band" when no group is in scope. */
  band: MatchBand;
  /** The primary group's score, else the gate's. */
  score: number;
  matchedGroupIds: string[];
  groupTiers: Record<string, Tier>;
  groupScores: Record<string, number>;
  groupBands: Record<string, MatchBand>;
  groupProfileIds: Record<string, string[]>;
  /** "title-only" when the gig has no description text to judge. */
  assessment: GigAssessmentKind;
  priorityAssignment?: Gig["priorityAssignment"];
}

/** The groups a source's gigs are judged against: its `groupIds`, else every group. */
export function groupsForSource(config: Config, sourceId: string): GroupConfig[] {
  const scoped = config.sources.find((s) => s.id === sourceId)?.groupIds ?? config.groups.map((grp) => grp.id);
  return config.groups.filter((grp) => scoped.includes(grp.id));
}

/** The population of tracked gigs' scores for every "percentile" group in `groups`. */
export function scorePopulationsFor(groups: GroupConfig[], opts: DbOption = {}): Record<string, number[]> {
  const scorePopulations: Record<string, number[]> = {};
  for (const grp of groups) {
    if (grp.tierScoring?.kind === "percentile") scorePopulations[grp.id] = listGroupScores(grp.id, opts);
  }
  return scorePopulations;
}

export function assessGig(gig: Gig, config: Config, opts: AssessGigOptions = {}): GigAssessment {
  const groups = opts.groups ?? groupsForSource(config, gig.sourceId);
  const scorePopulations = opts.scorePopulations ?? scorePopulationsFor(groups, opts);
  const experience = opts.experience ?? (needsExperience(groups) ? experienceLookup(opts) : undefined);
  const primaryGroup = groups[0];
  const primaryRoleTier = primaryGroup ? groupRoleTier(gig, primaryGroup, experience) : undefined;
  const gateResult: MatchResult = primaryGroup
    ? gate(gig, primaryGroup.needs, config.profile, primaryGroup.roleArea, primaryRoleTier?.duty ? primaryRoleTier : undefined)
    : { gig, pass: false, reasons: ["no group in scope for this source"], score: 0, matchedProfiles: [] };
  const { matchedGroupIds, groupTiers, groupScores, groupBands, groupProfileIds } = matchGroups(gig, groups, config.profile, scorePopulations, experience);
  // The flat tier follows the primary group's own tier scoring, reusing its
  // score from matchGroups() rather than a third gate() call.
  const primaryTierResult =
    primaryGroup && primaryGroup.tierScoring && primaryGroup.tierScoring.kind !== "keyword"
      ? computeTier(groupScores[primaryGroup.id]!, primaryGroup.tierScoring, scorePopulations[primaryGroup.id] ?? [])
      : primaryRoleTier ?? tier(gig, EMPTY_ROLE_AREA_CONFIG);
  const assessment = gig.description?.trim() ? "full" : "title-only";
  return {
    gate: gateResult,
    tier: primaryTierResult.tier,
    tierReasons: primaryTierResult.reasons,
    // Nothing configured means nothing can be in-band, like the gate's own fail-closed default.
    band: primaryGroup ? groupBands[primaryGroup.id]! : "out-of-band",
    score: primaryGroup ? groupScores[primaryGroup.id]! : gateResult.score,
    matchedGroupIds,
    groupTiers,
    groupScores,
    groupBands,
    groupProfileIds,
    assessment,
    priorityAssignment: opts.deferPriority ? undefined : assignPriorityLevel({ ...gig, matchedGroupIds, assessment }, config),
  };
}

/** `gig` stamped with its assessment (lives in the store, which stamps imported gigs on insert). */
export { assessedGig } from "../store/gigs.js";
