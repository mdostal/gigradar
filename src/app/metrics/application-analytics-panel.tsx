"use client";

import { useState, useTransition } from "react";
import { DIMENSIONS, type AnalyticsBucket, type computeApplicationAnalytics } from "@/lib/metrics/application-analytics";
import type { MetricsDateRange } from "@/lib/metrics/metrics-calc";
import { analyzeMetricsFeedback } from "./actions";

type Analytics = ReturnType<typeof computeApplicationAnalytics>;
type Dimension = keyof typeof DIMENSIONS;
type Feedback = { reason: string; count: number }[];

function rate(count: number, total: number) {
  const percent = new Intl.NumberFormat("en", { style: "percent", maximumFractionDigits: 1 }).format(count / total);
  return `${percent} (${count}/${total})`;
}

function duration({ medianDays, samples }: AnalyticsBucket["responseTime"]) {
  if (medianDays === null) return "—";
  const value = medianDays < 1 ? `${(medianDays * 24).toFixed(1)} h` : `${medianDays.toFixed(1)} d`;
  return `${value} (n=${samples})`;
}

function FeedbackPanel({ range, counts }: { range: MetricsDateRange; counts: Feedback }) {
  const [text, setText] = useState("");
  const [result, setResult] = useState<Awaited<ReturnType<typeof analyzeMetricsFeedback>>>();
  const [failed, setFailed] = useState(false);
  const [pending, startTransition] = useTransition();
  const reasons = result?.counts ?? counts;
  const status = failed || result?.status === "unavailable" ? "Feedback analysis is unavailable."
    : result?.status === "no-credential" ? "Configure an LLM credential to generate themes."
    : result?.status === "no-text" ? "Add feedback text to generate themes."
    : result?.status === "analyzed" && !result.themes.length ? "No stated reasons found in the excerpts."
    : null;

  return (
    <section className="mt-6" aria-labelledby="feedback-heading">
      <h3 id="feedback-heading" className="font-semibold">Rejection and feedback reasons</h3>
      <p className="mt-1 text-sm text-theme-text-dim">Heuristic counts. Each note can mention several reasons.</p>
      {reasons.length > 0 ? (
        <ul className="mt-2 flex flex-wrap gap-x-5 gap-y-1 text-sm">
          {reasons.map(({ reason, count }) => <li key={reason}>{reason} ({count})</li>)}
        </ul>
      ) : <p className="mt-2 text-sm">No rejection notes in this range.</p>}
      <form className="mt-3 grid max-w-xl gap-2" onSubmit={(event) => {
        event.preventDefault();
        setFailed(false);
        setResult(undefined);
        startTransition(async () => {
          try { setResult(await analyzeMetricsFeedback(range, text)); }
          catch { setFailed(true); }
        });
      }}>
        <label htmlFor="metrics-feedback" className="text-sm">Additional rejection or feedback text (optional)</label>
        <textarea
          id="metrics-feedback"
          value={text}
          onChange={(event) => setText(event.target.value)}
          maxLength={12000}
          rows={3}
          className="rounded border border-theme-surface-border bg-theme-surface p-2 text-sm"
        />
        <p className="text-sm text-theme-text-dim">Analyze with AI sends excerpts from stored rejection notes and any text above to your configured LLM.</p>
        <button disabled={pending} className="justify-self-start rounded border border-theme-surface-border px-3 py-1.5 text-sm disabled:opacity-60">
          {pending ? "Analyzing…" : "Analyze with AI"}
        </button>
      </form>
      {status && <p role="status" className="mt-2 text-sm">{status}</p>}
      {!!result?.themes.length && (
        <ul aria-label="AI feedback themes" className="mt-2 list-disc pl-5 text-sm">
          {result.themes.map((theme, index) => <li key={index}>{theme}</li>)}
        </ul>
      )}
    </section>
  );
}

export function ApplicationAnalyticsPanel({ analytics, range, reasons }: {
  analytics: Analytics;
  range: MetricsDateRange;
  reasons: Feedback;
}) {
  const [dimension, setDimension] = useState<Dimension>("platform");
  const buckets = analytics.dimensions[dimension];
  const progress = analytics.weekly.progress.find((item) => item.dimension === dimension);
  return (
    <section className="mt-8 text-theme-text" aria-labelledby="analytics-heading">
      <h2 id="analytics-heading" className="font-theme-heading text-lg font-semibold">Application performance</h2>
      <div className="mt-3 rounded-lg border border-theme-surface-border bg-theme-surface p-4">
        <h3 className="font-semibold">Weekly summary</h3>
        <p className="mt-1 text-sm first-letter:uppercase">{analytics.weekly.summary}</p>
        <p className="mt-1 text-sm text-theme-text-dim">
          {progress?.working ?? "No ranked group advanced in the last 30 days."}{" "}
          {progress?.struggling ?? "No trailing group identified."}
        </p>
      </div>
      <div className="mt-4 flex flex-wrap items-center gap-2 text-sm">
        <label htmlFor="analytics-dimension">Group applications by</label>
        <select
          id="analytics-dimension"
          className="rounded border border-theme-surface-border bg-theme-surface p-1.5"
          value={dimension}
          onChange={(event) => setDimension(event.target.value as Dimension)}
        >
          {(Object.entries(DIMENSIONS)).map(([key, label]) => <option value={key} key={key}>{label}</option>)}
        </select>
      </div>
      <p className="mt-2 text-sm text-theme-text-dim">
        Ranks use the share reaching assessment, screen, interview or offer. Groups need at least {analytics.minimumApplications} applications.
        Rates use recorded milestones and show the count over applications sent. Replies include rejections.
        Median times use applications with a known submission date and show the number timed.
      </p>
      {buckets.length ? (
        <div className="mt-3 overflow-x-auto">
          <table className="w-full whitespace-nowrap text-left text-sm">
            <thead className="bg-theme-surface text-theme-text-dim">
              <tr>
                {[DIMENSIONS[dimension], "Rank", "Applied", "Viewed", "Reply rate", "Screen", "Interview rate", "Offer", "Advanced", "Rejection rate", "First reply", "Time to rejection"].map((label) =>
                  <th key={label} scope="col" className="px-3 py-2 font-medium">{label}</th>)}
              </tr>
            </thead>
            <tbody>
              {buckets.map((b) => (
                <tr key={b.label} className="border-b border-theme-surface-border">
                  <th scope="row" className="px-3 py-2 font-medium">{b.label}</th>
                  {[b.smallSample ? "Small sample" : b.rank ?? "—", b.applied, b.viewed, rate(b.responded, b.applied), b.screen, rate(b.interview, b.applied), b.offer,
                    b.advanced, rate(b.rejected, b.applied), duration(b.responseTime), duration(b.rejectionTime)].map((value, index) =>
                    <td className="px-3 py-2 tabular-nums" key={index}>{value}</td>)}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : <p className="mt-3 text-sm">No applications in this range.</p>}
      {dimension === "roleGroup" && <p className="mt-2 text-sm text-theme-text-dim">An application can belong to more than one role group.</p>}
      <FeedbackPanel key={range} range={range} counts={reasons} />
    </section>
  );
}
