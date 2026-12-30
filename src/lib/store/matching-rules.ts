// Stored matches and levels are derived values. When core's matching rules
// change, they are worked out again for open gigs, once per rules version, so
// an upgrade reaches gigs that no scan sees again.
import { scorePopulationsFor } from "../apply/assess.js";
import { detectCompAnomaly, needsPayCheck } from "../matching/comp-detection.js";
import { assignPriorityLevel } from "../matching/priority-level.js";
import { needsExperience } from "../matching/role-tier.js";
import { experienceLookup } from "../career-graph/duty-experience.js";
import { listIssues, raiseIssue, resolveIssue } from "../notify/issues.js";
import type { Config } from "../types.js";
import { reviveEvictedApplyItems } from "./apply-queue.js";
import { getDb, withTransaction } from "./db.js";
import type { StoredGig } from "./types.js";
import { clearCompAnomaly, listGigs, rematchGroups, setPriorityLevel, type DbOption } from "./gigs.js";

/** Raise this by one whenever a change to the matching code should reach stored gigs. */
export const MATCHING_RULES_VERSION = 2;
/** The key for gigs without a level in the counts. Never a valid level id. */
export const NO_LEVEL = "(no level)";
const ISSUE_SOURCE = "matching-rules";

export interface MatchingRulesRun {
  version: number;
  ranAt: string;
  /** Open gigs per level id, before and after the run. Like the readiness counts, without gigs whose listing is gone. */
  before: Record<string, number>;
  after: Record<string, number>;
  keptManual: number;
  /** Heuristic pay flags dropped because no trigger applies any more, and those kept. Absent for a run before version 2. */
  flagsCleared?: number;
  flagsRemaining?: number;
  /** Gigs that lost a matched group, and gigs that kept one only because no description is stored to judge. */
  matchesLost?: number;
  matchesKept?: number;
}

/** The rules have run, so an earlier report that they could not is out of date. */
function clearIssue(opts: DbOption & { now?: string }) {
  for (const issue of listIssues({ open: true }, opts)) {
    if (issue.source === ISSUE_SOURCE) resolveIssue(issue.id, opts);
  }
}

function isCurrent(opts: DbOption): boolean {
  return (lastMatchingRulesRun(opts)?.version ?? 0) >= MATCHING_RULES_VERSION;
}

/** The run of the newest rules version, or null when none has run on this store. */
export function lastMatchingRulesRun(opts: DbOption = {}): MatchingRulesRun | null {
  const row = (opts.db ?? getDb()).prepare("SELECT * FROM matching_rules_runs ORDER BY version DESC LIMIT 1").get() as
    { version: number; ran_at: string; before_json: string; after_json: string; kept_manual: number; flags_cleared: number | null; flags_remaining: number | null; matches_lost: number | null; matches_kept: number | null } | undefined;
  return row ? {
    version: row.version, ranAt: row.ran_at, before: JSON.parse(row.before_json), after: JSON.parse(row.after_json), keptManual: row.kept_manual,
    ...(row.flags_cleared !== null && { flagsCleared: row.flags_cleared }),
    ...(row.flags_remaining !== null && { flagsRemaining: row.flags_remaining }),
    ...(row.matches_lost !== null && { matchesLost: row.matches_lost }),
    ...(row.matches_kept !== null && { matchesKept: row.matches_kept }),
  } : null;
}

/**
 * Runs once per version, in one transaction. Returns null when the stored
 * version is current, and also when the run failed: a failure leaves the
 * store as it was, raises one issue and never throws. `config` must hold
 * every source, because a source decides a gig's groups and default type.
 * Queue rows evicted before their gig had a position come back (`revived`).
 */
export function ensureMatchingRules(config: Config, opts: DbOption & { now?: string } = {}): (MatchingRulesRun & { evaluated: number; revived: number }) | null {
  try {
    const db = opts.db ?? getDb();
    // Most calls end here, without taking the write lock.
    if (isCurrent({ db })) {
      clearIssue({ db, now: opts.now });
      return null;
    }
    const started = performance.now();
    const run = withTransaction(db, () => {
      if (isCurrent({ db })) return null; // another process ran it meanwhile
      const before: Record<string, number> = {}, after: Record<string, number> = {};
      const count = (counts: Record<string, number>, gig: StoredGig, level: string | null | undefined) => {
        if (gig.unavailableSince) return;
        counts[level ?? NO_LEVEL] = (counts[level ?? NO_LEVEL] ?? 0) + 1;
      };
      let evaluated = 0, keptManual = 0, flagsCleared = 0, flagsRemaining = 0, matchesLost = 0, matchesKept = 0;
      const populations = scorePopulationsFor(config.groups, { db });
      const experience = needsExperience(config.groups) ? experienceLookup({ db }) : undefined;
      const rematch = (gig: StoredGig) => {
        const { matchedGroupIds, lost, kept } = rematchGroups(gig, config, { db, populations, experience });
        if (lost) matchesLost++;
        if (kept) matchesKept++;
        return matchedGroupIds;
      };
      for (const stored of listGigs({ status: "new" }, { db })) {
        let gig = stored;
        count(before, gig, gig.priorityLevel);
        // Only the heuristic's own flags are judged again; the owner's and the model's stay.
        if (gig.compAnomaly?.source === "heuristic" && needsPayCheck(gig)) {
          if (detectCompAnomaly(gig, config.apply?.payCheck).length) flagsRemaining++;
          else {
            gig = clearCompAnomaly(gig, { db });
            flagsCleared++;
          }
        }
        if (gig.priorityLevelSource === "manual") {
          if (gig !== stored) rematch(gig);
          keptManual++;
          count(after, gig, gig.priorityLevel);
          continue;
        }
        const matchedGroupIds = rematch(gig);
        const assignment = assignPriorityLevel({ ...gig, matchedGroupIds }, config);
        setPriorityLevel(gig.key, { ...assignment, source: "rule" }, { db });
        count(after, gig, assignment.levelId);
        evaluated++;
      }
      const ranAt = opts.now ?? new Date().toISOString();
      const revived = reviveEvictedApplyItems(config, { db, now: ranAt }).length;
      db.prepare("INSERT INTO matching_rules_runs (version, ran_at, before_json, after_json, kept_manual, flags_cleared, flags_remaining, matches_lost, matches_kept) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
        .run(MATCHING_RULES_VERSION, ranAt, JSON.stringify(before), JSON.stringify(after), keptManual, flagsCleared, flagsRemaining, matchesLost, matchesKept);
      return { version: MATCHING_RULES_VERSION, ranAt, before, after, keptManual, flagsCleared, flagsRemaining, matchesLost, matchesKept, evaluated, revived };
    });
    clearIssue({ db, now: opts.now });
    if (!run) return null;
    // stderr: an MCP server's stdout carries only its protocol.
    console.error(`gigradar: matching rules version ${run.version} read ${run.evaluated + run.keptManual} gig(s) with status new, kept ${run.keptManual} manual level(s), cleared ${run.flagsCleared} pay flag(s) and left ${run.flagsRemaining}, ${run.matchesLost} gig(s) lost a match and ${run.matchesKept} kept one without text to judge, put ${run.revived} evicted queue row(s) back, in ${Math.round(performance.now() - started)} ms.`);
    return run;
  } catch (e) {
    try {
      // The wait for the lock can end after another program did the run.
      if (isCurrent(opts)) return null;
    } catch {
      // The store cannot be read either: report the first failure.
    }
    // The error text can quote stored rows, so only its kind is logged.
    console.error(`gigradar: open gigs could not be placed by the current matching rules (${e instanceof Error ? e.name : "unknown error"}).`);
    void raiseIssue({
      severity: "warning", source: ISSUE_SOURCE, title: "Matching rules could not run",
      message: "Open gigs keep their earlier matches and levels. The next scan or scheduler start tries again.",
    }, opts).catch(() => console.error("gigradar: could not report the matching rules failure."));
    return null;
  }
}
