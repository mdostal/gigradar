"use client";
import { computeApplicationAnalytics, type AnalyticsApplication } from "@/lib/metrics/application-analytics";
import type { countFeedbackReasons } from "@/lib/metrics/feedback";
import { PositioningPanel, type ScreeningBlockers } from "./positioning-panel";
import { ApplicationAnalyticsPanel } from "./application-analytics-panel";
import { AssessmentAnalyticsPanel } from "./assessment-analytics-panel";
import type { AssessmentAnalytics } from "@/lib/metrics/assessment-analytics";


// gigradar-command-center epic, metrics-page story. The founding
// north_star.success criterion from this project's own scaffold, finally
// built: "a weekly metrics overview and deep-dive... so any user can see
// their throughput and improve toward finding their next role." Own
// dedicated layout (not theme-swappable like Dashboard/Today are), but
// styled entirely with the shared theme-* tokens so it still tints
// correctly under whichever theme is active (gigradar-command-center's
// design-discussion.md §2 "Resolved" item 3).
import { useMemo, useState } from "react";
import { APPLICATION_STAGES } from "@/lib/store/application-stages";
import type { StageHistoryEntry, StoredDraft, StoredGig } from "@/lib/store";
import {
  computeDiscoveredByDay,
  computeDraftFunnel,
  computeRunRate,
  computeSubmissionBreakdown,
  computeSubmissionsByDay,
  filterApplicationsByRange,
  filterDraftsByRange,
  METRICS_DATE_RANGE_OPTIONS,
  type DayBucket,
  type MetricsDateRange,
} from "../metrics-calc";

const DRAFT_STATUS_LABEL: Record<StoredDraft["status"], string> = {
  draft: "Drafted",
  approved: "Approved",
  rejected: "Rejected (draft)",
  submitted: "Submitted",
  submitting: "Submitting…",
};

const GRAPH_WINDOW_DAYS = 30;

function Tile({ value, label, hint, onSelect }: {
  value: number | string;
  label: string;
  hint?: string;
  onSelect?: () => void;
}) {
  const className = "flex flex-col gap-0.5 rounded-lg border border-theme-surface-border bg-theme-surface p-4";
  const content = (
    <>
      <span className="font-theme-mono text-2xl font-semibold text-theme-text">{value}</span>
      <span className="text-xs font-medium text-theme-text">{label}</span>
      {hint && <span className="text-[11px] text-theme-text-faint">{hint}</span>}
    </>
  );
  return onSelect
    ? <a href="#outcome-applications" onClick={onSelect} className={`${className} hover:bg-theme-surface-raised`}>{content}</a>
    : <div className={className}>{content}</div>;
}

/** A minimal, hand-rolled SVG bar chart -- no charting library dependency for one chart type on one page (see metrics-page.yaml's own acceptance criteria discussion). Bars read from real DayBucket[] data; a zero-count day still renders a visible baseline tick, never silently skipped. */
/** Exported (dashboard-drafts-data-integrity epic, dashboard-overview-page story) so the Dashboard's compact metrics teaser can render the same small bar chart at a smaller size, instead of forking a second implementation. */
export function BarChart({ buckets, color }: { buckets: DayBucket[]; color: string }) {
  const max = Math.max(1, ...buckets.map((b) => b.count));
  const width = 640;
  const height = 120;
  const barGap = 2;
  const barWidth = buckets.length > 0 ? width / buckets.length - barGap : 0;

  return (
    <svg viewBox={`0 0 ${width} ${height}`} width="100%" height={height} role="img" aria-label="Bar chart">
      {buckets.map((b, i) => {
        const barHeight = Math.max(1, (b.count / max) * (height - 16));
        const x = i * (barWidth + barGap);
        const y = height - barHeight;
        return (
          <g key={b.date}>
            <rect x={x} y={y} width={barWidth} height={barHeight} fill={color} rx="1">
              <title>{`${b.date}: ${b.count}`}</title>
            </rect>
          </g>
        );
      })}
    </svg>
  );
}

const STAGE_LABEL: Record<(typeof APPLICATION_STAGES)[number], string> = {
  applied: "Applied",
  viewed: "Viewed",
  assessment: "Assessment",
  screen: "Recruiter screen",
  interview: "Interviewing",
  offer: "Offer",
  rejected: "Rejected",
  withdrawn: "Withdrawn",
  expired: "Posting closed",
  ghosted: "No recent reply",
};

function Breakdown({ title, counts }: { title: string; counts: Record<string, number> }) {
  const rows = Object.entries(counts).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  return (
    <div className="rounded-lg border border-theme-surface-border bg-theme-surface p-4">
      <h3 className="text-sm font-semibold text-theme-text">{title}</h3>
      {rows.length === 0 ? (
        <p className="mt-2 text-sm text-theme-text-dim">Nothing recorded in this range.</p>
      ) : (
        <ul className="mt-2 space-y-1 text-sm">
          {rows.map(([key, count]) => (
            <li key={key} className="flex justify-between gap-3">
              <span className="truncate text-theme-text-dim">{key}</span>
              <span className="font-theme-mono text-theme-text">{count}</span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

export function MetricsClient({
  gigs,
  drafts,
  applications,
  history,
  now,
  analyticsMinimum,
  reasonsByRange,
  assessmentsByRange,
  blockers,
  ghostAfterDays,
}: {
  gigs: StoredGig[];
  drafts: StoredDraft[];
  applications: AnalyticsApplication[];
  history: StageHistoryEntry[];
  now: number;
  analyticsMinimum: number;
  blockers: ScreeningBlockers;
  ghostAfterDays: number;
  reasonsByRange: Record<MetricsDateRange, ReturnType<typeof countFeedbackReasons>>;
  assessmentsByRange: Record<MetricsDateRange, AssessmentAnalytics>;
}) {
  const [range, setRange] = useState<MetricsDateRange>("30d");

  const [outcome, setOutcome] = useState<(typeof APPLICATION_STAGES)[number] | "all" | "unknown">("all");
  const rangedDrafts = useMemo(() => filterDraftsByRange(drafts, range, now), [drafts, range, now]);
  const rangedApplications = useMemo(() => filterApplicationsByRange(applications, range, now), [applications, range, now]);
  const byStage = useMemo(() => {
    const groups = new Map(APPLICATION_STAGES.map((stage) => [stage, [] as AnalyticsApplication[]]));
    for (const app of rangedApplications) groups.get(app.stage)!.push(app);
    return groups;
  }, [rangedApplications]);
  const undated = useMemo(() => applications.filter((app) => !app.dateKnown), [applications]);
  const listed = outcome === "all" ? rangedApplications : outcome === "unknown" ? undated : byStage.get(outcome) ?? [];
  const gigsByKey = useMemo(() => new Map(gigs.map((gig) => [gig.key, gig])), [gigs]);
  const historyByKey = useMemo(() => {
    const groups = new Map<string, StageHistoryEntry[]>();
    for (const event of history) {
      const entries = groups.get(event.gigKey) ?? [];
      entries.push(event);
      groups.set(event.gigKey, entries);
    }
    return groups;
  }, [history]);
  const submissions = useMemo(() => computeSubmissionBreakdown(rangedApplications), [rangedApplications]);
  const draftFunnel = useMemo(() => computeDraftFunnel(rangedDrafts), [rangedDrafts]);
  const runRatePerDay = useMemo(() => computeRunRate(applications, GRAPH_WINDOW_DAYS, now), [applications, now]);
  const submissionsByDay = useMemo(() => computeSubmissionsByDay(applications, GRAPH_WINDOW_DAYS, now), [applications, now]);
  const discoveredByDay = useMemo(() => computeDiscoveredByDay(gigs, GRAPH_WINDOW_DAYS, now), [gigs, now]);

  const analytics = useMemo(() => computeApplicationAnalytics(applications, history, range, now, analyticsMinimum),
    [applications, history, range, now, analyticsMinimum]);

  return (
    <main className="mx-auto max-w-[88rem] p-6">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h1 className="font-theme-heading text-2xl font-bold tracking-tight text-theme-text">Metrics</h1>
        <div className="flex gap-1" role="tablist" aria-label="Date range">
          {METRICS_DATE_RANGE_OPTIONS.map((opt) => (
            <button
              key={opt.value}
              type="button"
              role="tab"
              aria-selected={range === opt.value}
              onClick={() => setRange(opt.value)}
              className={[
                "rounded-md px-2.5 py-1.5 text-sm font-medium transition-colors",
                range === opt.value
                  ? "bg-theme-accent text-theme-accent-ink"
                  : "border border-theme-surface-border bg-theme-surface text-theme-text-dim hover:bg-theme-surface-raised",
              ].join(" ")}
            >
              {opt.label}
            </button>
          ))}
        </div>
      </div>
      <p className="mt-1 text-sm text-theme-text-dim">The date range filters the application cohort and pipeline totals. The weekly summary and throughput charts use fixed windows.</p>

      <section className="mt-6">
        <h2 className="font-theme-heading text-lg font-semibold text-theme-text">Where applications stand</h2>
        <p className="text-sm text-theme-text-dim">Each application appears once, under its current stage. Choose a count to see the applications and their history.</p>
        <div className="mt-3 grid grid-cols-2 gap-3 sm:grid-cols-4 lg:grid-cols-6">
          <Tile value={rangedApplications.length} label="Applications" onSelect={() => setOutcome("all")} />
          {APPLICATION_STAGES.map((stage) => (
            <Tile key={stage} value={byStage.get(stage)?.length ?? 0} label={STAGE_LABEL[stage]}
              hint={stage === "ghosted" && ghostAfterDays > 0 ? `After ${ghostAfterDays} days without movement` : undefined}
              onSelect={() => setOutcome(stage)} />
          ))}
        </div>
        <div id="outcome-applications" tabIndex={-1} className="mt-4 scroll-mt-4 rounded-lg border border-theme-surface-border bg-theme-surface p-4">
          <h3 className="font-semibold text-theme-text">{outcome === "all" ? "All applications in range" : outcome === "unknown" ? "Submission date unknown · all time" : STAGE_LABEL[outcome]}</h3>
          {listed.length === 0 ? <p className="mt-2 text-sm text-theme-text-dim">No matching applications.</p> : (
            <ul className="mt-2 max-h-96 divide-y divide-theme-surface-border overflow-auto text-sm">
              {listed.map((app) => {
                const gig = gigsByKey.get(app.gigKey);
                return (
                  <li key={app.gigKey} className="py-2">
                    <details>
                      <summary className="cursor-pointer text-theme-text">
                        {gig?.title ?? app.gigKey}{gig?.company && ` · ${gig.company}`}
                        {" · "}{app.dateKnown ? app.submittedAt.slice(0, 10) : "Submission date unknown"}
                      </summary>
                      {gig && /^https?:\/\//i.test(gig.url) && <a className="underline" href={gig.url}>Open posting</a>}
                      <ol className="mt-1 space-y-1 text-theme-text-dim">
                        {historyByKey.get(app.gigKey)?.map((event) => (
                          <li key={event.id}>
                            {event.fromStage === null && !app.dateKnown ? "Date unknown" : event.at.slice(0, 10)}
                            {" · "}{event.kind === "event" ? event.event : STAGE_LABEL[event.toStage]}{" · "}{event.learnedFrom}
                          </li>
                        ))}
                      </ol>
                    </details>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      </section>

      <section className="mt-8">
        <h2 className="font-theme-heading text-lg font-semibold text-theme-text">Applications sent</h2>
        <p className="text-sm text-theme-text-dim">Every recorded application in range, however it was sent.</p>
        <div className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-3">
          <Breakdown title="By channel" counts={submissions.byChannel} />
          <Breakdown title="By source" counts={submissions.bySource} />
          <Breakdown title="By resume" counts={submissions.byResume} />
        </div>
      </section>

      <section className="mt-8">
        <h2 className="font-theme-heading text-lg font-semibold text-theme-text">Draft pipeline</h2>
        <p className="text-sm text-theme-text-dim">Every drafted application, by its real current status.</p>
        <div className="mt-3 grid grid-cols-2 gap-3 sm:grid-cols-5">
          {(Object.keys(draftFunnel) as (keyof typeof draftFunnel)[]).map((status) => (
            <Tile key={status} value={draftFunnel[status]} label={DRAFT_STATUS_LABEL[status]} />
          ))}
        </div>
      </section>

      <section className="mt-8">
        <h2 className="font-theme-heading text-lg font-semibold text-theme-text">Submissions, last {GRAPH_WINDOW_DAYS} days</h2>
        <p className="text-sm text-theme-text-dim">Known submission dates only. {runRatePerDay.toFixed(1)} submissions per day on average.</p>
        <div className="mt-3 rounded-lg border border-theme-surface-border bg-theme-surface p-4">
          <a href="#outcome-applications" onClick={() => setOutcome("unknown")} className="text-sm underline">
            {undated.length} with submission date unknown (all time)
          </a>
          <BarChart buckets={submissionsByDay} color="var(--color-theme-accent)" />
        </div>
      </section>

      <section className="mt-8">
        <h2 className="font-theme-heading text-lg font-semibold text-theme-text">New gigs discovered, last {GRAPH_WINDOW_DAYS} days</h2>
        <p className="text-sm text-theme-text-dim">How much is actually coming in, day to day.</p>
        <div className="mt-3 rounded-lg border border-theme-surface-border bg-theme-surface p-4">
          <BarChart buckets={discoveredByDay} color="var(--color-theme-tier-green)" />
        </div>
      </section>
      <PositioningPanel analytics={analytics} gigs={gigs} blockers={blockers} />
      <ApplicationAnalyticsPanel analytics={analytics} range={range} reasons={reasonsByRange[range]} />
      <AssessmentAnalyticsPanel analytics={assessmentsByRange[range]} />
    </main>
  );
}
