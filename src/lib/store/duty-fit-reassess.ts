// adjacent-role-fit (PANT-4309, GitHub #778): the read queue and the one-pass
// reassessment of stored gigs refused on their title alone, for groups that
// judge on duties (`groups[].dutyFit.enabled`). Every owner title, function
// and threshold comes from config; what the owner has done comes from the
// career graph through an ExperienceLookup.
import { scorePopulationsFor } from "../apply/assess.js";
import { experienceLookup } from "../career-graph/duty-experience.js";
import { isDutyFitOn, isListingUnread, plainListingText, quoteListing, type ExperienceLookup } from "../matching/duty-fit.js";
import { assignPriorityLevel } from "../matching/priority-level.js";
import { groupRoleTier } from "../matching/role-tier.js";
import { tier as keywordTier } from "../matching/tiering.js";
import type { Config, GroupConfig, Tier } from "../types.js";
import { getDb, withTransaction } from "./db.js";
import { listGigs, nextStoredMatch, rematchGroups, setPriorityLevel, type DbOption } from "./gigs.js";
import type { StoredGig } from "./types.js";

/** The groups a stored gig is judged by: those its source is scoped to, in config order. */
function scopedGroups(gig: StoredGig, config: Config): GroupConfig[] {
  const ids = config.sources.find((s) => s.id === gig.sourceId)?.groupIds;
  return config.groups.filter((g) => !ids || ids.includes(g.id));
}

/** The duty-fit groups the gig sits in or is judged by first. */
function dutyFitGroupsOf(gig: StoredGig, config: Config): GroupConfig[] {
  const scoped = scopedGroups(gig, config);
  const inGroups = new Set([...(gig.matchedGroupIds ?? []), ...Object.keys(gig.matchedGroupTiers ?? {}), scoped[0]?.id]);
  return scoped.filter((g) => isDutyFitOn(g.dutyFit) && inGroups.has(g.id));
}

export interface ListingToRead {
  key: string;
  title: string;
  company?: string;
  url: string;
  /** Characters of plain description stored now (0 when none). */
  descriptionChars: number;
  /** The duty-fit groups waiting on the text. */
  groupIds: string[];
}

/**
 * Open gigs (status "new", listing still up) in a duty-fit group whose stored
 * description is too short to judge: the queue to read before judging.
 * Oldest first, so the longest-waiting listing is read first.
 */
export function listListingsToRead(config: Config, opts: DbOption & { limit?: number } = {}): { total: number; listings: ListingToRead[] } {
  const db = opts.db ?? getDb();
  const out: ListingToRead[] = [];
  for (const gig of listGigs({ status: "new" }, { db })) {
    if (gig.unavailableSince) continue;
    const groups = dutyFitGroupsOf(gig, config).filter((g) => isListingUnread(gig.description, g.dutyFit!));
    if (!groups.length) continue;
    out.push({
      key: gig.key,
      title: quoteListing(gig.title ?? ""),
      ...(gig.company && { company: quoteListing(gig.company) }),
      url: gig.url,
      descriptionChars: plainListingText(gig.description).length,
      groupIds: groups.map((g) => g.id),
    });
  }
  out.reverse(); // listGigs is newest first
  return { total: out.length, listings: opts.limit ? out.slice(0, opts.limit) : out };
}

export interface ReassessChange {
  key: string;
  title: string;
  /** Tier per duty-fit group, before and after. */
  tiers: Record<string, { before: Tier | undefined; after: Tier | undefined }>;
  /** Groups the gig would join and leave. */
  gained: string[];
  lost: string[];
  /** The duty-fit reason for the first duty-fit group. */
  reason?: string;
}

export interface ReassessReport {
  applied: boolean;
  /** Stored gigs refused on their title only that were judged again. */
  candidates: number;
  changed: ReassessChange[];
  unchanged: number;
}

/**
 * A gig refused on its title only, for a duty-fit group: status "new", stored
 * RED in that group, and the group's keyword tier is RED from a red word in
 * the TITLE. Applied, ignored and closed gigs are never touched.
 */
function titleRefusedGroups(gig: StoredGig, config: Config): GroupConfig[] {
  if (gig.status !== "new") return [];
  const scoped = scopedGroups(gig, config);
  return dutyFitGroupsOf(gig, config).filter((g) => {
    const stored = gig.matchedGroupTiers?.[g.id] ?? (g.id === scoped[0]?.id ? gig.tier : undefined);
    if (stored !== "red" || !g.roleArea) return false;
    return keywordTier({ title: gig.title, description: "" } as StoredGig, g.roleArea).match?.kind === "redKeyword";
  });
}

/**
 * Judges every stored gig refused on its title only again, on its duties.
 * By default only previews: nothing is written and the report shows each
 * tier and group change. `confirm: true` writes the same changes in one
 * transaction and places the changed gigs in priority levels again (a
 * manual level stays). A gig without a description becomes "not read yet".
 */
export function reassessTitleRefusals(
  config: Config,
  opts: DbOption & { confirm?: boolean; experience?: ExperienceLookup } = {},
): ReassessReport {
  const db = opts.db ?? getDb();
  const run = () => {
    const populations = scorePopulationsFor(config.groups, { db });
    const experience = opts.experience ?? experienceLookup({ db });
    const changed: ReassessChange[] = [];
    let candidates = 0;
    for (const gig of listGigs({ status: "new" }, { db })) {
      const groups = titleRefusedGroups(gig, config);
      if (!groups.length) continue;
      candidates++;
      const { next, before } = nextStoredMatch(gig, config, { db, populations, experience, fresh: true });
      const after = next.matchedGroupIds ?? [];
      const tiers: ReassessChange["tiers"] = {};
      for (const g of dutyFitGroupsOf(gig, config)) {
        const was = gig.matchedGroupTiers?.[g.id];
        const now = next.matchedGroupTiers?.[g.id];
        if (was !== now) tiers[g.id] = { before: was, after: now };
      }
      const gained = after.filter((id) => !before.includes(id));
      const lost = before.filter((id) => !after.includes(id));
      if (!Object.keys(tiers).length && !gained.length && !lost.length) continue;
      const reason = groupRoleTier(gig, groups[0]!, experience).duty?.reason;
      changed.push({ key: gig.key, title: quoteListing(gig.title ?? ""), tiers, gained, lost, ...(reason && { reason }) });
      if (opts.confirm) {
        const { matchedGroupIds } = rematchGroups(gig, config, { db, populations, experience, fresh: true });
        if (gig.priorityLevelSource !== "manual") {
          setPriorityLevel(gig.key, { ...assignPriorityLevel({ ...gig, matchedGroupIds }, config), source: "rule" }, { db });
        }
      }
    }
    return { applied: !!opts.confirm, candidates, changed, unchanged: candidates - changed.length };
  };
  return opts.confirm ? withTransaction(db, run) : run();
}
