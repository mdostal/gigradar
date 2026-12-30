// stale-tier-retier-and-archive story (config-rebuild-and-match-quality
// epic). Real, confirmed bug: recordScan()'s UPSERT already re-tiers a gig
// on every RE-SEEN scan, but a gig that stops being returned by its source
// (delisted, or the source's own listing churn) never gets touched again
// — it keeps whatever tier it was stamped with at first-seen forever, even
// after the owner's own redKeywords/coreTitles config changes. Live-
// reproduced: a gig unseen for 18+ days still tiered green despite the
// owner's CURRENT redKeywords now correctly excluding it.
//
// Two real, separate remediations (owner: "Both"):
//   1. RE-TIER: gigs unseen for RETIER_AFTER_DAYS+ get their tier
//      recomputed against CURRENT config — closes the exact bug above.
//   2. ARCHIVE: gigs unseen for the longer ARCHIVE_AFTER_DAYS+ get
//      archived via the existing status-reconciliation-outcomes mechanism
//      (outcomeReason: "expired_unapplied") instead of sitting in the
//      owner's "new" queue forever.
//
// Only ever touches status:"new" gigs — a gig the owner has already
// applied to / is interviewing for is never silently re-tiered or
// archived by this pass, regardless of staleness.
//
// stale-band-retier-alongside-tier story (rate-band-match-quality epic
// follow-up). Real, confirmed bug found via a live picks-quality audit
// (2026-09-15): this pass already re-tiers a stale gig's KEYWORD tier
// against current config, but never touched `matchBand`/`matchedGroupBands`
// at all — those are stamped once, at original scan time, by
// apply/runner.ts, and NEVER recomputed here. dashboard-filter.ts's
// resolveDisplayBand() deliberately fails OPEN (treats missing band data
// as "in-band") for any gig that predates the rate-band-match-quality
// epic, or was simply never re-scanned since — so a large, silently-
// growing population of stale "green" gigs (live-confirmed: 43 of 44
// stale BuiltIn listings in the owner's own database) sail straight
// through the "Hide out-of-band" filter, which defaults ON, completely
// unchecked. Unlike tier's percentile tierScoring mode, band recompute
// needs no score population at all (match-band.ts's computeMatchBand()
// is a pure per-gig rate check) — so it's always safe to recompute here,
// even for a group whose tier this pass otherwise skips.
import { getDb } from "./db.js";
import { listApplyQueue, refreshQueuePay } from "./apply-queue.js";
import { effectiveAnnualPostedPay } from "../matching/posted-pay.js";
import { detectCompAnomaly, flagCompAnomaly } from "../matching/comp-detection.js";
import { computeMatchBand, resolveNearBandTolerancePct } from "../matching/match-band.js";
import { recheckedTier, tier as classifyTier } from "../matching/tiering.js";
import { groupRoleTier, needsExperience } from "../matching/role-tier.js";
import type { ExperienceLookup } from "../matching/duty-fit.js";
import { experienceLookup } from "../career-graph/duty-experience.js";
import type { Config, Gig, GroupConfig, MatchBand } from "../types.js";
import { type DbOption, listGigs, setCompAnomaly, setMatchBand, setOutcome, setStatus, setTier } from "./gigs.js";

/** Real, tunable defaults — stated explicitly here, not buried. */
export const RETIER_AFTER_DAYS = 3;
export const ARCHIVE_AFTER_DAYS = 30;

const DAY_MS = 24 * 60 * 60 * 1000;

export interface StaleGigMaintenanceResult {
  retiered: number;
  rebanded: number;
  archived: number;
}

/** Every group a gig's own source is in scope for — runner.ts's own `scopedGroups` pattern, kept in lockstep so a re-check here produces the exact same result a fresh scan would have. */
function resolveScopedGroups(gig: Gig, config: Config): GroupConfig[] {
  const source = config.sources.find((s) => s.id === gig.sourceId);
  const scopedGroupIds = source?.groupIds ?? config.groups.map((g) => g.id);
  return config.groups.filter((g) => scopedGroupIds.includes(g.id));
}

/**
 * Runs one maintenance pass over every currently-"new" gig. The tier half
 * is deliberately scoped to the KEYWORD classifier only (matching/tiering.
 * ts's tier()) — a group using score-based tierScoring (percentile/
 * threshold) needs the full population of other tracked gigs' scores to
 * re-derive a tier correctly (see matchGroups()'s own scorePopulations),
 * which this maintenance pass does not attempt to reconstruct outside a
 * real scan; those gigs are left untouched by the RE-TIER half (still
 * eligible for the ARCHIVE half, and for the RE-BAND half below, which
 * has no such restriction).
 */
export function runStaleGigMaintenance(config: Config, opts: DbOption & { now?: number } = {}): StaleGigMaintenanceResult {
  backfillCompAnomalies(config, opts);
  const now = opts.now ?? Date.now();
  const gigs = listGigs({ status: "new" }, opts);
  let experience: ExperienceLookup | undefined;

  let retiered = 0;
  let rebanded = 0;
  let archived = 0;

  for (const gig of gigs) {
    const ageDays = (now - new Date(gig.lastSeen).getTime()) / DAY_MS;
    if (ageDays < RETIER_AFTER_DAYS) continue;

    if (ageDays >= ARCHIVE_AFTER_DAYS) {
      setStatus(gig.key, "archived", opts);
      setOutcome(gig.key, "expired_unapplied", `Not re-seen in ${Math.floor(ageDays)}+ days.`, opts);
      archived++;
      continue;
    }

    const scopedGroups = resolveScopedGroups(gig, config);
    const primaryGroup = scopedGroups[0];

    if (!primaryGroup || primaryGroup.tierScoring === undefined || primaryGroup.tierScoring.kind === "keyword") {
      // adjacent-role-fit (PANT-4309): a group judged on duties re-checks on duties, the record read once per run.
      if (primaryGroup && needsExperience([primaryGroup])) experience ??= experienceLookup(opts);
      const recomputed = recheckedTier(gig.description, gig.tier,
        primaryGroup ? groupRoleTier(gig, primaryGroup, experience).tier : classifyTier(gig, { coreTitles: [], keywords: [], redKeywords: [] }).tier);
      if (recomputed !== gig.tier) {
        setTier(gig.key, recomputed, opts);
        retiered++;
      }
    }

    const groupBands: Record<string, MatchBand> = {};
    for (const group of scopedGroups) {
      groupBands[group.id] = computeMatchBand(gig, group.needs.engagementProfiles, resolveNearBandTolerancePct(group)).band;
    }
    const flatMatchBand: MatchBand = primaryGroup ? groupBands[primaryGroup.id]! : "out-of-band";
    const bandsChanged =
      flatMatchBand !== (gig.matchBand ?? undefined) ||
      JSON.stringify(groupBands) !== JSON.stringify(gig.matchedGroupBands ?? {});
    if (scopedGroups.length > 0 && bandsChanged) {
      setMatchBand(gig.key, flatMatchBand, groupBands, opts);
      rebanded++;
    }
  }

  return { retiered, rebanded, archived };
}

/** Offline sweep. Live scans can subsequently verify these provisional flags. */
export function backfillCompAnomalies(config: Config, opts: DbOption = {}) {
  let flagged = 0;
  // Legacy queue entries stored the raw maximum in mixed units.
  const queued = new Set(listApplyQueue({ state: ["queued", "deferred", "parked", "running"] }, opts).map(item => item.gigKey));
  for (const gig of listGigs({ status: "new" }, opts)) {
    const triggers = gig.compAnomaly ? [] : detectCompAnomaly(gig, config.apply?.payCheck);
    if (!triggers.length || !gig.rate) {
      if (queued.has(gig.key)) refreshQueuePay(opts.db ?? getDb(), gig.key, effectiveAnnualPostedPay(gig));
      continue;
    }
    setCompAnomaly(gig.key, flagCompAnomaly(gig.rate, triggers), { ...opts, config });
    flagged++;
  }
  return flagged;
}
