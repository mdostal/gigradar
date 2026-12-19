import type { ApplicationLedgerEntry, StageHistoryEntry } from "../store/index.js";
import { filterApplicationsByRange, type MetricsDateRange } from "./metrics-calc.js";

export const DIMENSIONS = {
  platform: "Source / platform",
  channel: "Recorded channel",
  source: "Source",
  ats: "ATS",
  resume: "Resume",
  coverLetter: "Cover letter",
  answerSet: "Answer set",
  roleGroup: "Role group",
  roleFamily: "Role family",
  seniority: "Seniority",
  payBand: "Pay band",
  engagement: "Engagement type",
} as const;

type Dimension = keyof typeof DIMENSIONS;
const dimensionKeys = Object.keys(DIMENSIONS) as Dimension[];
const DAY = 86_400_000;
const UNKNOWN = "Unknown";
export const DEFAULT_MIN_APPLICATIONS = 10;

export interface AnalyticsApplication extends ApplicationLedgerEntry {
  dimensions: Record<Dimension, string[]>;
}

export interface Funnel {
  applied: number;
  viewed: number;
  responded: number;
  screen: number;
  interview: number;
  offer: number;
  advanced: number;
  rejected: number;
}

export interface AnalyticsBucket extends Funnel {
  label: string;
  applicationKeys: string[];
  responseTime: Latency;
  rejectionTime: Latency;
  smallSample: boolean;
  rank: number | null;
}

interface Latency {
  medianDays: number | null;
  samples: number;
}

function emptyFunnel(): Funnel {
  return { applied: 0, viewed: 0, responded: 0, screen: 0, interview: 0, offer: 0, advanced: 0, rejected: 0 };
}

function latency(times: number[]): Latency {
  if (times.length === 0) return { medianDays: null, samples: 0 };
  times.sort((a, b) => a - b);
  const middle = Math.floor(times.length / 2);
  const upper = times[middle]!;
  const median = times.length % 2 ? upper : (times[middle - 1]! + upper) / 2;
  return { medianDays: median / DAY, samples: times.length };
}

const advancedStages = new Set(["assessment", "screen", "proposed", "interview", "offer"]);
type Signal = Exclude<keyof Funnel, "applied">;

function signalsFor(row: StageHistoryEntry): Signal[] {
  if (row.kind === "event") {
    if (row.event === "viewed" || row.event === "application-viewed") return ["viewed"];
    if (row.event === "response" || row.event === "feedback") return ["responded"];
    return [];
  }
  const stage = row.toStage;
  if (stage === "viewed") return ["viewed"];
  if (stage === "rejected") return ["responded", "rejected"];
  if (!advancedStages.has(stage)) return [];
  if (stage === "assessment" || stage === "proposed") return ["responded", "advanced"];
  return ["responded", "advanced", stage as "screen" | "interview" | "offer"];
}

function applicationSignals(app: ApplicationLedgerEntry, rows: StageHistoryEntry[], now: number) {
  const submitted = app.dateKnown ? Date.parse(app.submittedAt) : null;
  const first = new Map<Signal, number>();
  for (const row of rows) {
    const at = Date.parse(row.at);
    if (!(at <= now && (submitted === null || at >= submitted))) continue;
    for (const signal of signalsFor(row)) {
      first.set(signal, Math.min(at, first.get(signal) ?? Infinity));
    }
  }
  return { gigKey: app.gigKey, submitted, first };
}

function rollup(label: string, facts: ReturnType<typeof applicationSignals>[], minimum: number): AnalyticsBucket {
  const counts = emptyFunnel();
  const responses: number[] = [];
  const rejections: number[] = [];
  for (const { submitted, first } of facts) {
    counts.applied++;
    for (const [signal, at] of first) {
      counts[signal]++;
      if (submitted !== null) {
        if (signal === "responded") responses.push(at - submitted);
        if (signal === "rejected") rejections.push(at - submitted);
      }
    }
  }
  return { label, ...counts, applicationKeys: facts.map(({ gigKey }) => gigKey), responseTime: latency(responses), rejectionTime: latency(rejections),
    smallSample: counts.applied < minimum, rank: null };
}

function rankedBuckets(buckets: AnalyticsBucket[]) {
  const rate = (bucket: AnalyticsBucket) => bucket.advanced / bucket.applied;
  const eligible = buckets.filter((b) => !b.smallSample && b.label !== UNKNOWN)
    .sort((a, b) => rate(b) - rate(a) || a.label.localeCompare(b.label));
  eligible.forEach((bucket, index) => {
    const previous = eligible[index - 1];
    bucket.rank = previous && rate(previous) === rate(bucket) ? previous.rank : index + 1;
  });
  return [...eligible, ...buckets.filter((b) => b.rank === null).sort((a, b) => a.label.localeCompare(b.label))];
}

export function computeApplicationAnalytics(
  applications: readonly AnalyticsApplication[],
  history: readonly StageHistoryEntry[],
  range: MetricsDateRange,
  now: number,
  minimum: number,
) {
  const historyByKey = new Map<string, StageHistoryEntry[]>();
  for (const row of history) {
    const rows = historyByKey.get(row.gigKey);
    if (rows) rows.push(row);
    else historyByKey.set(row.gigKey, [row]);
  }
  const valid = applications.filter((app) => Date.parse(app.submittedAt) <= now);
  const facts = new Map(valid.map((app) => [app.gigKey, applicationSignals(app, historyByKey.get(app.gigKey) ?? [], now)]));
  function group(cohort: readonly AnalyticsApplication[]) {
    return Object.fromEntries(dimensionKeys.map((dimension) => {
      const groups = new Map<string, ReturnType<typeof applicationSignals>[]>();
      for (const app of cohort) {
        for (const label of app.dimensions[dimension]) {
          const fact = facts.get(app.gigKey)!;
          const members = groups.get(label);
          if (members) members.push(fact);
          else groups.set(label, [fact]);
        }
      }
      return [dimension, rankedBuckets([...groups].map(([label, members]) => rollup(label, members, minimum)))];
    })) as Record<Dimension, AnalyticsBucket[]>;
  }

  const lastWeek = now - 7 * DAY;
  const priorWeek = now - 14 * DAY;
  function activity(start: number, end: number) {
    const counts = { applied: 0, firstResponses: 0, firstAdvances: 0, firstRejections: 0 };
    for (const { submitted, first } of facts.values()) {
      const within = (at: number | undefined) => at !== undefined && at > start && at <= end;
      if (submitted !== null && within(submitted)) counts.applied++;
      if (within(first.get("responded"))) counts.firstResponses++;
      if (within(first.get("advanced"))) counts.firstAdvances++;
      if (within(first.get("rejected"))) counts.firstRejections++;
    }
    return counts;
  }
  const current = activity(lastWeek, now);
  const previous = activity(priorWeek, lastWeek);
  const changes = [
    ["applications sent", current.applied, previous.applied],
    ["first responses", current.firstResponses, previous.firstResponses],
    ["applications first advanced", current.firstAdvances, previous.firstAdvances],
    ["first rejections", current.firstRejections, previous.firstRejections],
  ] as const;
  const summary = changes.map(([label, count, prior]) => `${label}: ${count} (previous week: ${prior})`).join(", ") + ".";
  const dated = valid.filter((app) => app.dateKnown);
  const recent = group(filterApplicationsByRange(dated, "30d", now));
  const progress = dimensionKeys.map((dimension) => {
    const eligible = recent[dimension].filter((bucket) => bucket.rank !== null);
    const [best] = eligible;
    const worst = eligible.at(-1);
    const rate = (bucket: AnalyticsBucket) => `${bucket.advanced}/${bucket.applied} advanced`;
    const working = best?.advanced ? `${best.label} led or tied for the lead (${rate(best)}).` : null;
    const struggling = worst && (!worst.advanced || worst.rank !== best?.rank)
      ? `${worst.label} had ${rate(worst)}.` : null;
    return { dimension, working, struggling };
  });
  const cohort = filterApplicationsByRange(range === "all" ? valid : dated, range, now);
  const dimensions = group(cohort);
  const topRoleFamilies = dimensions.roleFamily
    .filter(({ label }) => label !== UNKNOWN)
    .sort((a, b) => b.responded / b.applied - a.responded / a.applied || b.applied - a.applied || a.label.localeCompare(b.label))
    .slice(0, 3);
  return { minimumApplications: minimum, dimensions, cohortSize: cohort.length, topRoleFamilies,
    weekly: { current, previous, summary, progress } };
}
