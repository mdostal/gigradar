// The outcome trend (PANT-2769): one row per ISO week of what was sent and
// what came back, so progress over time is visible. Stored in
// outcome_weekly_snapshots (src/lib/store/outcome-snapshots.ts) and
// returned by get_scoreboard when asked for the trend.
//
// computeOutcomeWeeks() is pure (rows and `nowMs` in, weeks out);
// rebuildOutcomeWeeks() reads the store, computes and replaces the stored
// weeks it covers. The rows are a function of the store alone, so a rebuild
// run twice writes identical rows, and an event recorded late lands in the
// week of its own `at`, whenever it was recorded.
//
// Weeks are ISO weeks starting on Monday, UTC, like the scoreboard's
// per-week series. Each count is distinct applications:
// - sent: dated applications (date_known = 1) by submitted_at. Undated rows
//   have no real day and are left out.
// - replied: the week of the application's first company response (a stage
//   in REPLY_STAGES, as on the scoreboard).
// - screen, interview, assessment, proposed, offer, rejected, expired: the
//   week the application first reached that stage.
// - pulled: the week the application's listing was last seen going away
//   (gigs.unavailable_since), for listings still gone. A listing that comes
//   back leaves the count on the next rebuild.
// Stage weeks come from application_stage_history (after reportingHistory(),
// so a closure is not a rejection). An application whose current stage has
// no history row for it falls back to applications.stage_updated_at; with
// neither, it is not placed in any week.
import type { ApplicationStage } from "../store/application-stages.js";
import { listApplicationLedger, listGigs, listStageHistory, type DbOption } from "../store/index.js";
import {
  OUTCOME_WEEK_COUNTS,
  listOutcomeWeeks,
  replaceOutcomeWeeks,
  type OutcomeWeek,
  type OutcomeWeekCount,
  type OutcomeWeekCounts,
} from "../store/outcome-snapshots.js";
import { reportingHistory, type MetricsStageChange } from "./metrics-calc.js";
import { CHANNEL_GROUPS, channelGroup, type ChannelGroup, type ScoreboardApplication } from "./scoreboard.js";

export { listOutcomeWeeks, type OutcomeWeek };

const DAY_MS = 86_400_000;

/** Stages counted per week, each by the first time an application reached it. */
const STAGE_COUNTS = ["screen", "interview", "assessment", "proposed", "offer", "rejected", "expired"] as const satisfies readonly (OutcomeWeekCount & ApplicationStage)[];
/** A company response, as on the scoreboard. */
const REPLY_STAGES: ReadonlySet<ApplicationStage> = new Set(["assessment", "screen", "proposed", "interview", "offer", "rejected"]);

export type OutcomeTrendApplication = ScoreboardApplication & { stageUpdatedAt: string | null };

export interface OutcomeTrendInput {
  applications: readonly OutcomeTrendApplication[];
  /** Stage history, already passed through reportingHistory(). */
  history: readonly MetricsStageChange[];
  /** Listing url and unavailable_since per gig key. */
  gigs: ReadonlyMap<string, { url?: string; unavailableSince: string | null }>;
}

/** The Monday (YYYY-MM-DD, UTC) of the week holding `ms`. */
export function weekStartOf(ms: number): string {
  const day = Math.floor(ms / DAY_MS) * DAY_MS;
  const weekday = (new Date(day).getUTCDay() + 6) % 7;
  return new Date(day - weekday * DAY_MS).toISOString().slice(0, 10);
}

/** The ISO week ("2026-W51") starting on Monday `weekStart`. */
export function isoWeekOf(weekStart: string): string {
  // The ISO year is the year of the week's Thursday; week 1 holds January 4.
  const thursday = new Date(Date.parse(`${weekStart}T00:00:00.000Z`) + 3 * DAY_MS);
  const year = thursday.getUTCFullYear();
  const week1Monday = Date.parse(weekStartOf(Date.UTC(year, 0, 4)) + "T00:00:00.000Z");
  const week = Math.round((Date.parse(`${weekStart}T00:00:00.000Z`) - week1Monday) / (7 * DAY_MS)) + 1;
  return `${year}-W${String(week).padStart(2, "0")}`;
}

function emptyCounts(): OutcomeWeekCounts {
  return Object.fromEntries(OUTCOME_WEEK_COUNTS.map((c) => [c, 0])) as OutcomeWeekCounts;
}

function emptyWeek(weekStart: string): OutcomeWeek {
  return {
    week: isoWeekOf(weekStart),
    weekStart,
    ...emptyCounts(),
    byGroup: Object.fromEntries(CHANNEL_GROUPS.map((g) => [g, emptyCounts()])) as Record<ChannelGroup, OutcomeWeekCounts>,
  };
}

function parse(at: string | null | undefined): number | null {
  if (!at) return null;
  const ms = Date.parse(at);
  return Number.isNaN(ms) ? null : ms;
}

/**
 * Every week from the first one with a counted event to the current week
 * (or the last event's, if later), dense, oldest first. Empty input gives
 * no weeks.
 */
export function computeOutcomeWeeks(input: OutcomeTrendInput, nowMs: number): OutcomeWeek[] {
  const known = new Set(input.applications.map((a) => a.gigKey));
  // First time each application reached each stage, and its first reply.
  const firstAt = new Map<string, Map<OutcomeWeekCount, number>>();
  const note = (gigKey: string, count: OutcomeWeekCount, ms: number | null) => {
    if (ms === null) return;
    let m = firstAt.get(gigKey);
    if (!m) firstAt.set(gigKey, (m = new Map()));
    const prior = m.get(count);
    if (prior === undefined || ms < prior) m.set(count, ms);
  };
  const reachedInHistory = new Set<string>();
  for (const h of input.history) {
    if (h.kind !== "stage" || !known.has(h.gigKey)) continue;
    reachedInHistory.add(`${h.gigKey}\u0000${h.toStage}`);
    const ms = parse(h.at);
    if ((STAGE_COUNTS as readonly string[]).includes(h.toStage)) note(h.gigKey, h.toStage as OutcomeWeekCount, ms);
    if (REPLY_STAGES.has(h.toStage)) note(h.gigKey, "replied", ms);
  }
  for (const app of input.applications) {
    if (app.dateKnown) note(app.gigKey, "sent", parse(app.submittedAt));
    if (!reachedInHistory.has(`${app.gigKey}\u0000${app.stage}`)) {
      const ms = parse(app.stageUpdatedAt);
      if ((STAGE_COUNTS as readonly string[]).includes(app.stage)) note(app.gigKey, app.stage as OutcomeWeekCount, ms);
      if (REPLY_STAGES.has(app.stage) && !firstAt.get(app.gigKey)?.has("replied")) note(app.gigKey, "replied", ms);
    }
    note(app.gigKey, "pulled", parse(input.gigs.get(app.gigKey)?.unavailableSince));
  }

  const events: { weekStart: string; group: ChannelGroup; count: OutcomeWeekCount }[] = [];
  for (const app of input.applications) {
    const group = channelGroup(app.channel, app.sourceId, input.gigs.get(app.gigKey)?.url);
    for (const [count, ms] of firstAt.get(app.gigKey) ?? []) events.push({ weekStart: weekStartOf(ms), group, count });
  }
  if (events.length === 0) return [];

  const starts = events.map((e) => e.weekStart).sort();
  const current = weekStartOf(nowMs);
  const last = starts[starts.length - 1]! > current ? starts[starts.length - 1]! : current;
  const weeks = new Map<string, OutcomeWeek>();
  for (let ms = Date.parse(`${starts[0]}T00:00:00.000Z`); ; ms += 7 * DAY_MS) {
    const start = new Date(ms).toISOString().slice(0, 10);
    if (start > last) break;
    weeks.set(start, emptyWeek(start));
  }
  for (const e of events) {
    const week = weeks.get(e.weekStart)!;
    week[e.count]++;
    week.byGroup[e.group]![e.count]++;
  }
  return [...weeks.values()];
}

function loadInput(opts: DbOption): OutcomeTrendInput {
  const gigs = listGigs({}, opts);
  return {
    applications: listApplicationLedger(opts),
    history: reportingHistory(gigs, listStageHistory({}, opts)),
    gigs: new Map(gigs.map((g) => [g.key, { url: g.url, unavailableSince: g.unavailableSince }])),
  };
}

/**
 * Recomputes the weeks from `fromWeekStart` (any day in the first week to
 * replace; every week when omitted) through the current week and replaces
 * them in the store. Returns the weeks written.
 */
export function rebuildOutcomeWeeks(
  options: { from?: string; nowMs?: number } = {},
  opts: DbOption = {},
): OutcomeWeek[] {
  const nowMs = options.nowMs ?? Date.now();
  const fromWeekStart = options.from === undefined ? null : weekStartOf(Date.parse(`${options.from.slice(0, 10)}T00:00:00.000Z`));
  const weeks = computeOutcomeWeeks(loadInput(opts), nowMs);
  replaceOutcomeWeeks(fromWeekStart, weeks, opts);
  return fromWeekStart === null ? weeks : weeks.filter((w) => w.weekStart >= fromWeekStart);
}

/**
 * The scheduler's write: the current week and the one before it, so an
 * event recorded on Monday for last Friday still lands in its own week. On
 * an empty table, every week.
 */
export function writeCurrentOutcomeWeeks(nowMs: number = Date.now(), opts: DbOption = {}): OutcomeWeek[] {
  if (listOutcomeWeeks(opts).length === 0) return rebuildOutcomeWeeks({ nowMs }, opts);
  return rebuildOutcomeWeeks({ from: weekStartOf(nowMs - 7 * DAY_MS), nowMs }, opts);
}
