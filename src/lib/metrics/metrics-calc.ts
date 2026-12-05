// gigradar-command-center epic, metrics-page story. Pure, directly-
// unit-testable rollup logic for /metrics -- split out of metrics-client.tsx
// for the same reason dashboard-filter.ts/dashboard-sort.ts's own logic is
// split out (no React Testing Library in this repo, see those files'
// header comments). Every function here takes already-fetched
// StoredGig[]/StoredDraft[] and a `nowMs` parameter where time matters
// (never reads Date.now() internally) -- deterministic and testable, same
// discipline dashboard-filter.ts's isWithinSeenWindow() already
// established.
import type { GigStatus, OutcomeReason, StoredDraft, StoredGig } from "../store/index.js";
import { APPLICATION_STAGES, type ApplicationStage } from "../store/application-stages.js";

/** What the submission rollups need from one application (`listApplicationLedger()`'s rows fit). */
export interface MetricsApplication {
  gigKey: string;
  sourceId: string;
  channel: string;
  resumeUsed: string | null;
  submittedAt: string;
  stage: ApplicationStage;
}

/** What the outcome rollups need from one history row (`listStageHistory()`'s rows fit). */
export interface MetricsStageChange {
  gigKey: string;
  kind: "stage" | "event";
  toStage: ApplicationStage;
  at: string;
}

export type MetricsDateRange = "7d" | "30d" | "90d" | "all";

export const METRICS_DATE_RANGE_OPTIONS: { value: MetricsDateRange; label: string; days: number | null }[] = [
  { value: "7d", label: "Last 7 days", days: 7 },
  { value: "30d", label: "Last 30 days", days: 30 },
  { value: "90d", label: "Last 90 days", days: 90 },
  { value: "all", label: "All time", days: null },
];

const DAY_MS = 86_400_000;

function rangeStartMs(range: MetricsDateRange, nowMs: number): number {
  const opt = METRICS_DATE_RANGE_OPTIONS.find((o) => o.value === range);
  return opt?.days == null ? -Infinity : nowMs - opt.days * DAY_MS;
}

/** Real, computed status breakdown -- same shape dashboard-client.tsx's own countByStatus already establishes, over whatever gig set the caller passes in (already date-filtered by the caller if a range is active). */
export function computeStatusCounts(gigs: readonly StoredGig[]): Record<GigStatus, number> {
  const counts: Record<GigStatus, number> = { new: 0, applied: 0, interview: 0, archived: 0, ignored: 0 };
  for (const g of gigs) counts[g.status]++;
  return counts;
}

/**
 * "Failed" (the owner's own word) broken down by its real, specific
 * reason -- rejected / withdrawn / missed-before-applying -- never
 * collapsed into one generic bucket.
 *
 * For a recorded application the count comes from its stage history
 * (#288): an application counts as rejected once a history row says it
 * was, whatever its gig's status reads today, and `withdrawn` covers both
 * the `withdrawn` and `expired` stages. Pass the history already narrowed
 * to the range you are reporting. A gig with no application row (marked by
 * hand before applications were recorded) still counts from its own
 * archived status and outcomeReason, as before. `expired_unapplied` is
 * never an application outcome and always comes from the gigs.
 */
export function computeOutcomeCounts(
  gigs: readonly StoredGig[],
  applications: readonly Pick<MetricsApplication, "gigKey">[] = [],
  history: readonly MetricsStageChange[] = [],
): Record<OutcomeReason, number> {
  const counts: Record<OutcomeReason, number> = { rejected: 0, withdrawn: 0, expired_unapplied: 0 };
  const inLedger = new Set(applications.map((a) => a.gigKey));
  for (const g of gigs) {
    if (g.status !== "archived" || !g.outcomeReason) continue;
    if (g.outcomeReason !== "expired_unapplied" && inLedger.has(g.key)) continue;
    counts[g.outcomeReason]++;
  }
  const reached = computeStagesReached(history);
  counts.rejected += reached.rejected;
  counts.withdrawn += new Set(
    history.filter((h) => h.kind === "stage" && (h.toStage === "withdrawn" || h.toStage === "expired")).map((h) => h.gigKey),
  ).size;
  return counts;
}

function emptyStageCounts(): Record<ApplicationStage, number> {
  return Object.fromEntries(APPLICATION_STAGES.map((s) => [s, 0])) as Record<ApplicationStage, number>;
}

/** How many applications sit at each stage right now. */
export function computeStageCounts(applications: readonly Pick<MetricsApplication, "stage">[]): Record<ApplicationStage, number> {
  const counts = emptyStageCounts();
  for (const a of applications) counts[a.stage]++;
  return counts;
}

/**
 * How many applications reached each stage, from the history rows given
 * (narrow them to a range first to get "moved to interview this month").
 * An application is counted once per stage however often it re-entered it.
 */
export function computeStagesReached(history: readonly MetricsStageChange[]): Record<ApplicationStage, number> {
  const seen = new Set<string>();
  const counts = emptyStageCounts();
  for (const h of history) {
    if (h.kind !== "stage") continue;
    const id = `${h.toStage}\u0000${h.gigKey}`;
    if (seen.has(id)) continue;
    seen.add(id);
    counts[h.toStage]++;
  }
  return counts;
}

export interface SubmissionBreakdown {
  total: number;
  /** How it was sent: a platform id, `manual`, `mail`, `adapter:<id>`. */
  byChannel: Record<string, number>;
  /** The gig's source id. */
  bySource: Record<string, number>;
  /** The resume recorded with the application; `unrecorded` when none was. */
  byResume: Record<string, number>;
}

export const UNRECORDED_RESUME = "unrecorded";

/** Submissions split by channel, source and resume used, over whatever applications the caller passes in. */
export function computeSubmissionBreakdown(applications: readonly MetricsApplication[]): SubmissionBreakdown {
  const out: SubmissionBreakdown = { total: applications.length, byChannel: {}, bySource: {}, byResume: {} };
  const bump = (into: Record<string, number>, key: string) => {
    into[key] = (into[key] ?? 0) + 1;
  };
  for (const a of applications) {
    bump(out.byChannel, a.channel);
    bump(out.bySource, a.sourceId);
    bump(out.byResume, a.resumeUsed ?? UNRECORDED_RESUME);
  }
  return out;
}

/** The real application-draft pipeline funnel -- draft/approved/rejected/submitted/submitting counts, over whatever draft set the caller passes in. */
export function computeDraftFunnel(drafts: readonly StoredDraft[]): Record<StoredDraft["status"], number> {
  const counts: Record<StoredDraft["status"], number> = { draft: 0, approved: 0, rejected: 0, submitted: 0, submitting: 0 };
  for (const d of drafts) counts[d.status]++;
  return counts;
}

export interface DayBucket {
  /** YYYY-MM-DD, local-date-agnostic (UTC calendar day of the ISO timestamp) -- consistent bucketing regardless of the machine's own timezone. */
  date: string;
  count: number;
}

function isoDateOnly(iso: string): string | null {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  return d.toISOString().slice(0, 10);
}

/** Builds a dense (no missing days) array of {date, count} buckets for the trailing `days` days ending at `nowMs`'s own UTC calendar day -- a real run-rate graph needs zero-count days to show up as zero, not be silently absent. */
function denseDayBuckets(days: number, nowMs: number): DayBucket[] {
  const buckets: DayBucket[] = [];
  const endDate = new Date(nowMs);
  for (let i = days - 1; i >= 0; i--) {
    const d = new Date(endDate.getTime() - i * DAY_MS);
    buckets.push({ date: d.toISOString().slice(0, 10), count: 0 });
  }
  return buckets;
}

/**
 * Real submissions per day, from the applications table's submitted_at
 * (pass `listApplicationLedger()`'s rows: every recorded application
 * counts, whether the engine sent it, the owner did, or it was imported;
 * counting drafts alone misses all but the ones sent from a draft) -- the
 * actual "daily run rate" the owner asked for (project-profile.yaml's own
 * founding north_star.success criterion: "a weekly metrics overview...
 * so any user can see their throughput"). `days` is always a real,
 * bounded window (defaults to 30) -- "all time" as a graph would grow
 * unbounded and unreadable, so the graph itself always shows a trailing
 * window regardless of the page's own selected date-range filter (the
 * COUNT tiles respect the full range; this graph's own x-axis does not).
 */
export function computeSubmissionsByDay(drafts: readonly { submittedAt: string | null; dateKnown?: boolean }[], days: number, nowMs: number): DayBucket[] {
  const buckets = denseDayBuckets(days, nowMs);
  const byDate = new Map(buckets.map((b) => [b.date, b]));
  for (const d of drafts) {
    // Found on a board with no date: when it was sent is not known.
    if (!d.submittedAt || d.dateKnown === false) continue;
    const date = isoDateOnly(d.submittedAt);
    const bucket = date ? byDate.get(date) : undefined;
    if (bucket) bucket.count++;
  }
  return buckets;
}

/** Same shape as computeSubmissionsByDay(), for gigs.first_seen -- "how many new gigs is gigradar actually finding," the other half of a real throughput picture. */
export function computeDiscoveredByDay(gigs: readonly StoredGig[], days: number, nowMs: number): DayBucket[] {
  const buckets = denseDayBuckets(days, nowMs);
  const byDate = new Map(buckets.map((b) => [b.date, b]));
  for (const g of gigs) {
    const date = isoDateOnly(g.firstSeen);
    const bucket = date ? byDate.get(date) : undefined;
    if (bucket) bucket.count++;
  }
  return buckets;
}

/** Average real submissions/day over the trailing `days` days -- the single headline "run rate" number, derived from the SAME dense buckets computeSubmissionsByDay() builds (never a second, potentially-inconsistent computation). */
export function computeRunRate(drafts: readonly { submittedAt: string | null; dateKnown?: boolean }[], days: number, nowMs: number): number {
  const buckets = computeSubmissionsByDay(drafts, days, nowMs);
  const total = buckets.reduce((sum, b) => sum + b.count, 0);
  return days > 0 ? total / days : 0;
}

/** Filters gigs to those first seen within `range` of `nowMs` -- "all" always matches, matching dashboard-filter.ts's isWithinSeenWindow()'s own "any" convention. */
export function filterGigsByRange(gigs: readonly StoredGig[], range: MetricsDateRange, nowMs: number): StoredGig[] {
  if (range === "all") return [...gigs];
  const start = rangeStartMs(range, nowMs);
  return gigs.filter((g) => new Date(g.firstSeen).getTime() >= start);
}

/** Same as filterGigsByRange() but for drafts, keyed on generatedAt (a draft's own "when did this happen" timestamp -- submittedAt is often null for non-submitted drafts, so filtering on it would silently drop the whole draft/approved/rejected funnel for any date range). */
export function filterDraftsByRange(drafts: readonly StoredDraft[], range: MetricsDateRange, nowMs: number): StoredDraft[] {
  if (range === "all") return [...drafts];
  const start = rangeStartMs(range, nowMs);
  return drafts.filter((d) => new Date(d.generatedAt).getTime() >= start);
}

/** Applications submitted within `range` of `nowMs`. */
export function filterApplicationsByRange<T extends { submittedAt: string; dateKnown?: boolean }>(applications: readonly T[], range: MetricsDateRange, nowMs: number): T[] {
  if (range === "all") return [...applications];
  const start = rangeStartMs(range, nowMs);
  return applications.filter((a) => a.dateKnown !== false && new Date(a.submittedAt).getTime() >= start);
}

/** History rows dated within `range` of `nowMs`. */
export function filterHistoryByRange<T extends { at: string }>(history: readonly T[], range: MetricsDateRange, nowMs: number): T[] {
  if (range === "all") return [...history];
  const start = rangeStartMs(range, nowMs);
  return history.filter((h) => new Date(h.at).getTime() >= start);
}
