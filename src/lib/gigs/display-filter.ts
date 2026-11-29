// Pure, directly-unit-testable filter logic for the dashboard's per-column
// TanStack Table filters (dashboard-client.tsx) — split out the same way
// dashboard-sort.ts's compareByField() is, for the same reason (no React
// Testing Library dependency in this project). Most per-column filters
// (text substring, single-value equality, numeric threshold) are simple
// enough to live inline as column filterFns in dashboard-client.tsx; only
// the ones with real logic worth isolating live here.
import type { StoredGig } from "../store/index.js";
import type { MatchBand, RankBucketAssignment, Tier } from "../types.js";

export type TierFilter = Tier | "all";

// rate-band-match-quality epic, band-filter-everywhere story. Shared
// between TodayClient (chip row) and DashboardClient (column filter) --
// owner's own explicit scope answer, "All of them!" -- so the underlying
// classification/predicate logic lives here ONCE rather than as two
// divergent copies, even though each component keeps its own established
// filter UI convention (chips vs. column filter).
export type BandFilter = MatchBand | "all";

export const BAND_LABEL: Record<MatchBand, string> = {
  "in-band": "In-band",
  "near-band": "Near-band",
  "out-of-band": "Out-of-band",
};

export const ALL_BANDS: MatchBand[] = ["in-band", "near-band", "out-of-band"];

/**
 * The band to DISPLAY/FILTER a gig by. On a scoped view (`groupId` given,
 * e.g. `/[group]/gigs`), that group's own specific band. On an unscoped
 * view (`/gigs`, `/today` -- no groupId), the BEST band across every group
 * this gig was evaluated against (in-band > near-band > out-of-band) --
 * documented, known limitation inherited from the same primary-group-
 * anchoring gap the customizable-tier-scoring epic already flagged (see
 * this epic's own design-discussion.md), not a new bug.
 *
 * A gig scanned BEFORE this epic shipped (no matchedGroupBands/matchBand
 * at all) falls back to "in-band" -- fail OPEN, not closed. This is a
 * real, CI-caught regression this function's first version got backwards:
 * failing closed here would hide EVERY pre-existing gig in EVERY real
 * install's database by default (the fresh-install e2e fixture proved it
 * live -- two seeded, pre-epic gigs vanished from /gigs entirely until a
 * re-scan re-tagged them). Fail-CLOSED is still correct for automation
 * (auto-draft-respects-band's own checkMatchBandInBand()) -- never fire on
 * unclassified data -- but this function backs a DISPLAY FILTER, where
 * hiding a legitimate historical gig by default is a worse outcome than
 * occasionally showing one whose rate hasn't been re-checked yet.
 */
export function resolveDisplayBand(gig: Pick<StoredGig, "matchBand" | "matchedGroupBands">, groupId?: string): MatchBand {
  // Grill-pass fix: a scoped lookup with no entry for THIS group must
  // never fall back to the flat matchBand -- that's the PRIMARY group's
  // own verdict (e.g. against a $200/hr floor), which would display as
  // if it were this specific group's (e.g. $50/hr floor) band. Falls back
  // straight to "in-band" (fail open, matching the "no data at all" case
  // right below) instead of a mislabeled, unrelated group's real value.
  if (groupId) return gig.matchedGroupBands?.[groupId] ?? "in-band";
  if (!gig.matchedGroupBands && !gig.matchBand) return "in-band";
  const bands = gig.matchedGroupBands ? Object.values(gig.matchedGroupBands) : gig.matchBand ? [gig.matchBand] : [];
  if (bands.includes("in-band")) return "in-band";
  if (bands.includes("near-band")) return "near-band";
  return "out-of-band";
}

/**
 * new-domain-group-live-verification story. The tier to DISPLAY/FILTER/
 * SORT a gig by -- mirrors resolveDisplayBand()'s exact scoped-lookup
 * contract. Real, live-verified bug this closes: dashboard-client.tsx's
 * Tier column previously rendered the flat `tier` field unconditionally,
 * which is anchored to the PRIMARY (first-in-scope) group only
 * (runner.ts) -- so viewing a NON-primary group's own giglist page
 * (`/[group]/gigs`) showed that OTHER group's tier, sometimes the exact
 * opposite verdict (confirmed live: a drone-inspection gig tiered GREEN
 * for "Drone Services" displayed as GREEN under an unrelated "AI Data
 * Labeling" group's own giglist too, where its real tier is RED).
 *
 * On a scoped view (`groupId` given), a gig with no entry for THIS group
 * falls back to "yellow" -- tiering.ts's own "no match -> surfaced for
 * review, never a hard reject" convention (`EMPTY_ROLE_AREA_CONFIG`),
 * never an unrelated group's own flat/primary tier. On an unscoped view
 * (`/gigs`, `/today` -- no groupId), returns the flat `tier` unchanged --
 * legacy, pre-multi-group meaning, byte-identical to before this function
 * existed -- or `undefined` for a gig that predates the tiering feature
 * entirely (compareTierRank()'s "untiered sorts last" case).
 */
export function resolveDisplayTier(gig: Pick<StoredGig, "tier" | "matchedGroupTiers">, groupId?: string): Tier | undefined {
  if (groupId) return gig.matchedGroupTiers?.[groupId] ?? "yellow";
  return gig.tier;
}

/**
 * new-domain-group-live-verification story. The engagement-profile ids to
 * DISPLAY for a gig -- same real bug class as resolveDisplayTier() above,
 * on the "Profile" column: the flat `matchedProfileIds` is anchored to
 * the PRIMARY group only, so a non-primary group's own giglist page was
 * rendering that OTHER group's own profile id as a raw, meaningless
 * string badge (confirmed live: "drone-day-rate" -- Drone Services' own
 * profile id -- rendered on a gig's row under AI Data Labeling's own
 * giglist page).
 *
 * On a scoped view (`groupId` given), that group's own real matched
 * profile ids -- `[]` (never the flat field) when this group has no
 * entry, e.g. this gig never cleared any of THIS group's profiles. On an
 * unscoped view (no groupId), returns the flat `matchedProfileIds`
 * unchanged -- legacy, pre-multi-group meaning, byte-identical to before
 * this function existed.
 */
export function resolveDisplayProfileIds(gig: Pick<StoredGig, "matchedProfileIds" | "matchedGroupProfileIds">, groupId?: string): string[] {
  if (groupId) return gig.matchedGroupProfileIds?.[groupId] ?? [];
  return gig.matchedProfileIds ?? [];
}

/**
 * `filter !== "all"` drills down to exactly one band, bypassing
 * `hideOutOfBand` entirely -- explicitly asking to see "Out-of-band" must
 * always show it, never a dead end. `filter === "all"` is the default
 * landing view, where `hideOutOfBand` (the group's own
 * `matchQuality.hideOutOfBandByDefault` setting, surfaced as a visible,
 * always-reversible toggle) decides whether out-of-band gigs are hidden.
 */
export function passesBandFilter(band: MatchBand, filter: BandFilter, hideOutOfBand: boolean): boolean {
  if (filter !== "all") return band === filter;
  return !(hideOutOfBand && band === "out-of-band");
}

/** The distinct sourceIds actually present in `gigs`, alphabetically sorted -- drives the Source column filter's option list (never a hardcoded/registered-sources list, so it never offers a source with zero gigs). */
export function distinctSources(gigs: readonly StoredGig[]): string[] {
  return [...new Set(gigs.map((g) => g.sourceId))].sort((a, b) => a.localeCompare(b));
}

export type SeenWindow = "any" | "24h" | "7d" | "30d";

export const SEEN_WINDOW_OPTIONS: { value: SeenWindow; label: string }[] = [
  { value: "any", label: "Any time" },
  { value: "24h", label: "Last 24h" },
  { value: "7d", label: "Last 7 days" },
  { value: "30d", label: "Last 30 days" },
];

/**
 * A short, table-cell-sized label derived from a user-authored
 * `EngagementProfile.label` (free text — this repo has no fixed "A/B/C"
 * naming convention, that's a particular owner's own scheme, not a core
 * assumption) — the leading token up to the first separator character.
 * "A — Fractional/Hourly ($150+)" -> "A"; a label with no separator is
 * used whole. The full label is always still available as a tooltip
 * (`title`) wherever this is rendered, so a plain-language label never
 * loses information, just table width.
 */
export function shortProfileLabel(label: string): string {
  const match = /^[^\s\-–—:]+/.exec(label.trim());
  return match ? match[0] : label.trim();
}

const SEEN_WINDOW_MS: Record<Exclude<SeenWindow, "any">, number> = {
  "24h": 24 * 60 * 60 * 1000,
  "7d": 7 * 24 * 60 * 60 * 1000,
  "30d": 30 * 24 * 60 * 60 * 1000,
};

/**
 * `nowMs` is a parameter (not `Date.now()` read internally) so this stays a
 * pure, deterministically-testable function — dashboard-client.tsx's column
 * filterFn is the only real caller and passes the actual current time.
 * "any" always matches; an unparseable `firstSeenIso` never matches a
 * bounded window (never guessed as "recent").
 */
export function isWithinSeenWindow(firstSeenIso: string, window: SeenWindow, nowMs: number): boolean {
  if (window === "any") return true;
  const seenMs = new Date(firstSeenIso).getTime();
  if (Number.isNaN(seenMs)) return false;
  return nowMs - seenMs <= SEEN_WINDOW_MS[window];
}

// rank-buckets epic, rank-bucket-filter-and-confirm-everywhere story.
// Same shared-logic-plus-per-component-UI pattern as resolveDisplayBand()/
// passesBandFilter() above -- the underlying multi-filter AND-combination
// (confirmed by band-filter-everywhere's own design-discussion.md) needs
// zero new engine work; Rank Bucket just needed to exist as a dimension.

/**
 * The bucket assignment to DISPLAY/FILTER a gig by, for `groupId` --
 * always the real, config-order PRIMARY group's id on an unscoped view
 * (`/gigs`, `/today`), resolved server-side via dashboard-data.ts's
 * resolvePrimaryGroupId() and passed down as a prop, never guessed
 * per-gig from `matchedRankBuckets`' own key order (grill-pass fix: that
 * guess broke when the primary group had no rankBuckets configured but a
 * secondary one did, and JS object key enumeration for integer-like keys
 * doesn't reliably reflect insertion order anyway). `undefined` `groupId`
 * (no configured group at all) or no assignment for that group both
 * legitimately mean "nothing to show" -- a valid, common state (the
 * feature is opt-in per group), never an error.
 */
export function resolveDisplayRankBucket(gig: Pick<StoredGig, "matchedRankBuckets">, groupId: string | undefined): RankBucketAssignment | undefined {
  if (!groupId) return undefined;
  return gig.matchedRankBuckets?.[groupId];
}

/**
 * `filter` is either "all" (no rank-bucket filtering) or one specific
 * bucket label (only that group's own configured labels are ever offered
 * as options, assembled by the caller from real config -- see
 * dashboard-data.ts's extractRankBucketLabels()). A gig with no
 * assignment at all (`resolveDisplayRankBucket()` returns undefined)
 * only matches "all" -- it can never match a specific bucket filter,
 * same as an ungraded row never matching a specific-grade filter
 * elsewhere in this app.
 */
export function passesRankBucketFilter(assignment: RankBucketAssignment | undefined, filter: string | "all"): boolean {
  if (filter === "all") return true;
  return assignment?.bucket === filter;
}

/**
 * gigs-picks-rank-by-score story (rate-band-match-quality epic follow-up
 * to the picks-quality audit). today-client.tsx's "Today's Picks" ranking
 * -- highest `matchScore` first, most-recently-seen as the tiebreak (and
 * the fallback ordering for the many gigs with no computed score at all).
 * A missing score sorts as `-Infinity`, never as `0` ("no score yet" must
 * never look identical to "scored zero, a confirmed bad match") -- so an
 * unscored gig always ranks below any real score, and unscored gigs keep
 * exactly their old firstSeen-only order relative to each other.
 *
 * Extracted here (rather than left inline in the component) so it's
 * directly unit-testable without React Testing Library, matching this
 * file's own `compareByField()`/`compareTierRank()` precedent.
 */
export function comparePicksRank(a: StoredGig, b: StoredGig): number {
  const scoreA = a.matchScore ?? Number.NEGATIVE_INFINITY;
  const scoreB = b.matchScore ?? Number.NEGATIVE_INFINITY;
  if (scoreA !== scoreB) return scoreB - scoreA;
  return b.firstSeen.localeCompare(a.firstSeen); // ISO 8601 -- lexicographic order IS chronological order, same convention as compareByField("firstSeen", ...)
}
