// The applications scoreboard (PANT-2768): what has been done, what is in
// flight and what came of it, read from the store with no hand-typed
// numbers. One computation feeds the get_scoreboard MCP tool, the
// open_scoreboard MCP App and the fallback page's scoreboard section.
//
// computeScoreboard() is pure (takes rows and `nowMs`, never reads the
// clock); loadScoreboard() reads the store and calls it. Read-only: nothing
// here writes, and nothing touches the apply path.
//
// Definitions:
// - Done: every row in `applications`. Rows with date_known = 0 count in the
//   totals but have no real day, so they stay out of the per-day and
//   per-week series and are reported as `undated`. A date range other than
//   "all" can't place them, so they are left out and counted in
//   `undatedNotInRange`.
// - Replied: the application's current stage, or any stage it reached in
//   application_stage_history, is a company response (a rejection, an
//   assessment, a screen, a proposal, an interview or an offer). Viewed is
//   not a response.
// - No response (ghosting): every application that is not replied and not
//   withdrawn by the applicant, from the day it was sent, including those
//   whose listing was pulled (stage expired). Cohorts don't overlap:
//   noResponse + replied + withdrawn = total.
// - Waiting on a reply: no response and the listing still open (stage
//   applied, viewed or ghosted). Age bands are a breakdown, never a filter.
import { platformForUrl } from "../apply/queue.js";
import type { ApplicationStage } from "../store/application-stages.js";
import {
  listApplicationLedger,
  listApplyQueue,
  listGigs,
  listNeedsAnswer,
  listStageHistory,
  type ApplicationLedgerEntry,
  type DbOption,
} from "../store/index.js";
import { ATS_PLATFORMS } from "./application-dimensions.js";
import {
  METRICS_DATE_RANGE_OPTIONS,
  filterApplicationsByRange,
  reportingHistory,
  type MetricsDateRange,
  type MetricsStageChange,
} from "./metrics-calc.js";

const DAY_MS = 86_400_000;

export const CHANNEL_GROUPS = ["linkedin", "ats", "wellfound", "fractional", "other", "unknown"] as const;
export type ChannelGroup = (typeof CHANNEL_GROUPS)[number];

export const CHANNEL_GROUP_LABELS: Record<ChannelGroup, string> = {
  linkedin: "LinkedIn",
  ats: "Direct ATS",
  wellfound: "Wellfound",
  fractional: "Fractional boards",
  other: "Other boards",
  unknown: "Unknown",
};

/** Marketplaces and boards for fractional and contract work (source and channel ids). */
const FRACTIONAL_BOARDS: ReadonlySet<string> = new Set([
  "ateam", "axialsearch", "braintrust", "btg", "catalant", "contra", "fractionalfinders",
  "fractionaljobs", "fractionus", "gofractional", "gun-io", "talenthop",
]);

/** Channel or source ids that say nothing about where an application went. */
const GENERIC_IDS: ReadonlySet<string> = new Set(["", "manual", "browser", "unknown", "import"]);

function groupForId(id: string): ChannelGroup | null {
  if (/linkedin/.test(id)) return "linkedin";
  if (/wellfound|angel\.co/.test(id)) return "wellfound";
  if (ATS_PLATFORMS.has(id) || id === "direct") return "ats";
  if (FRACTIONAL_BOARDS.has(id)) return "fractional";
  return null;
}

/**
 * The channel group of one application: from the channel it was sent
 * through, else the application url's platform, else the gig's source.
 * A named channel or source that fits no group is "other"; nothing named
 * at all is "unknown".
 */
export function channelGroup(channel: string, sourceId: string, url?: string): ChannelGroup {
  const c = channel.trim().toLowerCase();
  const s = sourceId.trim().toLowerCase();
  const platform = url ? platformForUrl(url) : "unknown";
  return groupForId(c) ?? groupForId(platform) ?? groupForId(s)
    ?? (GENERIC_IDS.has(c) && GENERIC_IDS.has(s) ? "unknown" : "other");
}

/** Stages that only a company response can put an application in. */
const REPLY_STAGES: ReadonlySet<ApplicationStage> = new Set(["assessment", "screen", "proposed", "interview", "offer", "rejected"]);
/** No response yet and the listing still open. */
const WAITING_STAGES: ReadonlySet<ApplicationStage> = new Set(["applied", "viewed", "ghosted"]);

/** Stages past applied that "ever reached" counts, in funnel order. */
export const OUTCOME_STAGES = ["assessment", "screen", "interview", "proposed", "offer"] as const;
export type OutcomeStage = (typeof OUTCOME_STAGES)[number];

export const AGE_BANDS = ["0-7", "8-14", "15-30", "over-30", "undated"] as const;
export type AgeBand = (typeof AGE_BANDS)[number];

export const QUEUE_STATES = ["queued", "running", "parked", "deferred"] as const;
export type QueueState = (typeof QUEUE_STATES)[number];

export type ScoreboardApplication = Pick<ApplicationLedgerEntry, "gigKey" | "sourceId" | "channel" | "submittedAt" | "dateKnown" | "stage">;

export interface ScoreboardInput {
  applications: readonly ScoreboardApplication[];
  /** Stage history, already passed through reportingHistory(). */
  history: readonly MetricsStageChange[];
  /** Listing url per gig key, for the channel group. */
  gigUrls?: ReadonlyMap<string, string>;
  /** apply_queue rows (state only). */
  queue: readonly { state: string }[];
  openNeedsAnswer: number;
}

export type GroupCounts = Record<ChannelGroup, number>;

export interface ScoreboardBucket {
  /** YYYY-MM-DD (UTC). For weeks, the Monday the week starts on. */
  date: string;
  total: number;
  byGroup: GroupCounts;
}

export interface ChannelOutcome {
  group: ChannelGroup;
  applications: number;
  replied: number;
  /** replied / applications; null when there are none. */
  replyRate: number | null;
  /** Median days from a dated submission to its first reply in the stage history; null when none has one. */
  medianDaysToFirstReply: number | null;
  everPastApplied: number;
}

export interface Scoreboard {
  range: MetricsDateRange;
  generatedAt: string;
  groups: { id: ChannelGroup; label: string }[];
  done: {
    total: number;
    /** Undated rows counted in `total` (date_known = 0), left out of byDay and byWeek. */
    undated: number;
    /** Undated rows in the store that a dated range can't place (0 for "all"). */
    undatedNotInRange: number;
    byGroup: GroupCounts;
    byDay: ScoreboardBucket[];
    byWeek: ScoreboardBucket[];
  };
  /** Always the current state, whatever the range. */
  inFlight: {
    queue: Record<QueueState, number>;
    waitingOnReply: { total: number; byAge: Record<AgeBand, number> };
    openNeedsAnswer: number;
  };
  /** For the applications in `done`. */
  outcomes: {
    everReached: Record<OutcomeStage, number>;
    /** Distinct applications that ever reached any of OUTCOME_STAGES. */
    everPastApplied: number;
    currentStages: Record<ApplicationStage, number>;
    response: {
      total: number;
      noResponse: number;
      replied: number;
      withdrawn: number;
      /** noResponse / total; null when there are none. */
      noResponseRate: number | null;
      /** The no-response cohort by days since sent (a breakdown, not a filter). */
      noResponseByAge: Record<AgeBand, number>;
    };
    replyRate: number | null;
    medianDaysToFirstReply: number | null;
    byGroup: ChannelOutcome[];
  };
}

function emptyGroups(): GroupCounts {
  return Object.fromEntries(CHANNEL_GROUPS.map((g) => [g, 0])) as GroupCounts;
}

function emptyAges(): Record<AgeBand, number> {
  return Object.fromEntries(AGE_BANDS.map((a) => [a, 0])) as Record<AgeBand, number>;
}

function dayOf(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

function mondayOf(date: string): string {
  const ms = Date.parse(`${date}T00:00:00.000Z`);
  const weekday = (new Date(ms).getUTCDay() + 6) % 7;
  return dayOf(ms - weekday * DAY_MS);
}

function ageBand(app: ScoreboardApplication, nowMs: number): AgeBand {
  const sent = Date.parse(app.submittedAt);
  if (!app.dateKnown || Number.isNaN(sent)) return "undated";
  const days = Math.max(0, Math.floor((nowMs - sent) / DAY_MS));
  return days <= 7 ? "0-7" : days <= 14 ? "8-14" : days <= 30 ? "15-30" : "over-30";
}

function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const value = sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
  return Math.round(value * 10) / 10;
}

function rate(part: number, whole: number): number | null {
  return whole > 0 ? part / whole : null;
}

/** Dense day buckets from `first` to `last` (YYYY-MM-DD, inclusive). */
function dayBuckets(first: string, last: string): ScoreboardBucket[] {
  const out: ScoreboardBucket[] = [];
  for (let ms = Date.parse(`${first}T00:00:00.000Z`); dayOf(ms) <= last; ms += DAY_MS) {
    out.push({ date: dayOf(ms), total: 0, byGroup: emptyGroups() });
  }
  return out;
}

export function computeScoreboard(input: ScoreboardInput, range: MetricsDateRange, nowMs: number): Scoreboard {
  const group = new Map(input.applications.map((a) => [a.gigKey, channelGroup(a.channel, a.sourceId, input.gigUrls?.get(a.gigKey))]));
  const cohort = filterApplicationsByRange(input.applications, range, nowMs);

  // Done.
  const byGroup = emptyGroups();
  const dated: { day: string; group: ChannelGroup }[] = [];
  let undated = 0;
  for (const app of cohort) {
    const g = group.get(app.gigKey)!;
    byGroup[g]++;
    const sent = Date.parse(app.submittedAt);
    if (!app.dateKnown || Number.isNaN(sent)) undated++;
    else dated.push({ day: dayOf(sent), group: g });
  }
  const days = METRICS_DATE_RANGE_OPTIONS.find((o) => o.value === range)?.days ?? null;
  const today = dayOf(nowMs);
  const sortedDays = dated.map((d) => d.day).sort();
  const first = days === null ? sortedDays[0] : dayOf(nowMs - days * DAY_MS);
  const last = sortedDays.length && sortedDays[sortedDays.length - 1]! > today ? sortedDays[sortedDays.length - 1]! : today;
  const byDay = first === undefined ? [] : dayBuckets(first, last);
  const dayIndex = new Map(byDay.map((b) => [b.date, b]));
  const byWeek: ScoreboardBucket[] = [];
  const weekIndex = new Map<string, ScoreboardBucket>();
  for (const b of byDay) {
    const monday = mondayOf(b.date);
    if (!weekIndex.has(monday)) {
      const week = { date: monday, total: 0, byGroup: emptyGroups() };
      weekIndex.set(monday, week);
      byWeek.push(week);
    }
  }
  for (const d of dated) {
    for (const bucket of [dayIndex.get(d.day)!, weekIndex.get(mondayOf(d.day))!]) {
      bucket.total++;
      bucket.byGroup[d.group]++;
    }
  }

  // Outcomes, for the cohort.
  const inCohort = new Set(cohort.map((a) => a.gigKey));
  const reached = new Map<OutcomeStage, Set<string>>(OUTCOME_STAGES.map((s) => [s, new Set<string>()]));
  const firstReplyAt = new Map<string, number>();
  for (const h of input.history) {
    if (h.kind !== "stage" || !inCohort.has(h.gigKey)) continue;
    reached.get(h.toStage as OutcomeStage)?.add(h.gigKey);
    if (REPLY_STAGES.has(h.toStage)) {
      const at = Date.parse(h.at);
      const prior = firstReplyAt.get(h.gigKey);
      if (!Number.isNaN(at) && (prior === undefined || at < prior)) firstReplyAt.set(h.gigKey, at);
      else if (prior === undefined && Number.isNaN(at)) firstReplyAt.set(h.gigKey, NaN);
    }
  }
  const pastApplied = new Set<string>();
  for (const keys of reached.values()) for (const k of keys) pastApplied.add(k);

  const currentStages = Object.fromEntries(
    ["applied", "viewed", "assessment", "screen", "proposed", "interview", "offer", "rejected", "withdrawn", "expired", "ghosted"].map((s) => [s, 0]),
  ) as Record<ApplicationStage, number>;
  const perGroup = new Map<ChannelGroup, { applications: number; replied: number; days: number[]; past: number }>(
    CHANNEL_GROUPS.map((g) => [g, { applications: 0, replied: 0, days: [], past: 0 }]),
  );
  const allDays: number[] = [];
  let replied = 0;
  let withdrawn = 0;
  let noResponse = 0;
  const noResponseByAge = emptyAges();
  for (const app of cohort) {
    currentStages[app.stage]++;
    const g = perGroup.get(group.get(app.gigKey)!)!;
    g.applications++;
    if (pastApplied.has(app.gigKey)) g.past++;
    if (REPLY_STAGES.has(app.stage) || firstReplyAt.has(app.gigKey)) {
      replied++;
      g.replied++;
      const at = firstReplyAt.get(app.gigKey);
      const sent = Date.parse(app.submittedAt);
      if (app.dateKnown && at !== undefined && !Number.isNaN(at) && !Number.isNaN(sent) && at >= sent) {
        const d = (at - sent) / DAY_MS;
        g.days.push(d);
        allDays.push(d);
      }
    } else if (app.stage === "withdrawn") {
      withdrawn++;
    } else {
      noResponse++;
      noResponseByAge[ageBand(app, nowMs)]++;
    }
  }

  // In flight: now, over every application.
  const waitingByAge = emptyAges();
  let waiting = 0;
  const repliedEver = new Set<string>();
  for (const h of input.history) if (h.kind === "stage" && REPLY_STAGES.has(h.toStage)) repliedEver.add(h.gigKey);
  for (const app of input.applications) {
    if (!WAITING_STAGES.has(app.stage) || repliedEver.has(app.gigKey)) continue;
    waiting++;
    waitingByAge[ageBand(app, nowMs)]++;
  }
  const queue = Object.fromEntries(QUEUE_STATES.map((s) => [s, 0])) as Record<QueueState, number>;
  for (const item of input.queue) if ((QUEUE_STATES as readonly string[]).includes(item.state)) queue[item.state as QueueState]++;

  return {
    range,
    generatedAt: new Date(nowMs).toISOString(),
    groups: CHANNEL_GROUPS.map((id) => ({ id, label: CHANNEL_GROUP_LABELS[id] })),
    done: {
      total: cohort.length,
      undated,
      undatedNotInRange: range === "all" ? 0 : input.applications.filter((a) => !a.dateKnown).length,
      byGroup,
      byDay,
      byWeek,
    },
    inFlight: {
      queue,
      waitingOnReply: { total: waiting, byAge: waitingByAge },
      openNeedsAnswer: input.openNeedsAnswer,
    },
    outcomes: {
      everReached: Object.fromEntries(OUTCOME_STAGES.map((s) => [s, reached.get(s)!.size])) as Record<OutcomeStage, number>,
      everPastApplied: pastApplied.size,
      currentStages,
      response: {
        total: cohort.length,
        noResponse,
        replied,
        withdrawn,
        noResponseRate: rate(noResponse, cohort.length),
        noResponseByAge,
      },
      replyRate: rate(replied, cohort.length),
      medianDaysToFirstReply: median(allDays),
      byGroup: CHANNEL_GROUPS.map((id) => {
        const g = perGroup.get(id)!;
        return {
          group: id,
          applications: g.applications,
          replied: g.replied,
          replyRate: rate(g.replied, g.applications),
          medianDaysToFirstReply: median(g.days),
          everPastApplied: g.past,
        };
      }),
    },
  };
}

/** The scoreboard from the store. Read-only. */
export function loadScoreboard(range: MetricsDateRange = "all", nowMs: number = Date.now(), opts: DbOption = {}): Scoreboard {
  const gigs = listGigs({}, opts);
  return computeScoreboard(
    {
      applications: listApplicationLedger(opts),
      history: reportingHistory(gigs, listStageHistory({}, opts)),
      gigUrls: new Map(gigs.map((g) => [g.key, g.url])),
      queue: listApplyQueue({ state: [...QUEUE_STATES] }, opts),
      openNeedsAnswer: listNeedsAnswer({ status: "open" }, opts).length,
    },
    range,
    nowMs,
  );
}
