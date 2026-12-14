// Application Fitment Analytics dashboard: outcome cohorts, positive vs
// negative phrase lifts, resume/channel/repeat-company breakdowns, learned
// fitment weights, and training/memory export hints.
import { buildFitmentAnalytics, type DimensionBreakdownRow } from "@/lib/analytics/fitment-analytics";

export const dynamic = "force-dynamic";

function pct(value: number | null): string {
  if (value === null) return "—";
  return `${(value * 100).toFixed(1)}%`;
}

function signedPct(value: number): string {
  const formatted = `${(value * 100).toFixed(1)}%`;
  return value > 0 ? `+${formatted}` : formatted;
}

function BreakdownCard({ title, rows }: { title: string; rows: DimensionBreakdownRow[] }) {
  return (
    <section className="rounded-lg border border-brand-border bg-brand-bg-elevated/40 p-4">
      <h3 className="text-sm font-semibold">{title}</h3>
      {rows.length === 0 ? (
        <p className="mt-2 text-xs text-brand-text-dim">No data yet.</p>
      ) : (
        <div className="mt-3 overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead>
              <tr className="border-b border-brand-border text-brand-text-dim">
                <th scope="col" className="py-1.5 pr-2">Segment</th>
                <th scope="col" className="py-1.5 px-2 text-right">Total</th>
                <th scope="col" className="py-1.5 px-2 text-right">Adv</th>
                <th scope="col" className="py-1.5 px-2 text-right">Rej/Exp</th>
                <th scope="col" className="py-1.5 pl-2 text-right">Adv %</th>
              </tr>
            </thead>
            <tbody>
              {rows.slice(0, 8).map((row) => (
                <tr key={row.label} className="border-b border-brand-border/50">
                  <td className="py-1.5 pr-2 font-medium">{row.label}</td>
                  <td className="py-1.5 px-2 text-right tabular-nums">{row.total}</td>
                  <td className="py-1.5 px-2 text-right tabular-nums text-brand-accent">{row.advanced}</td>
                  <td className="py-1.5 px-2 text-right tabular-nums text-brand-red">{row.rejected + row.expired}</td>
                  <td className="py-1.5 pl-2 text-right tabular-nums font-semibold">{pct(row.advanceRate)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

export default function AnalyticsPage() {
  const report = buildFitmentAnalytics();
  const { summary, cohortComparison, topNegativePhrases, topPositivePhrases, breakdowns, learnedWeights, recommendations } = report;

  return (
    <main className="mx-auto max-w-6xl space-y-8 p-6">
      <header>
        <h1 className="text-2xl font-bold tracking-tight">Fitment Analytics</h1>
        <p className="mt-1 text-sm text-brand-text-dim">
          Empirical outcome cohorts, positive vs. negative phrase lifts, dimension breakdowns, and learned fitment feature weights.
        </p>
      </header>

      {/* Summary KPI cards */}
      <section className="grid grid-cols-2 gap-4 sm:grid-cols-4">
        <div className="rounded-lg border border-brand-border bg-brand-bg-elevated/40 p-4">
          <p className="text-xs uppercase tracking-wide text-brand-text-dim">Applications</p>
          <p className="mt-1 text-2xl font-bold tabular-nums">{summary.totalApplications}</p>
          <p className="mt-0.5 text-xs text-brand-text-dim">{summary.resolvedCount} resolved</p>
        </div>
        <div className="rounded-lg border border-brand-border bg-brand-bg-elevated/40 p-4">
          <p className="text-xs uppercase tracking-wide text-brand-text-dim">Advance Rate</p>
          <p className="mt-1 text-2xl font-bold tabular-nums text-brand-accent">{pct(summary.advanceRate)}</p>
          <p className="mt-0.5 text-xs text-brand-text-dim">
            {summary.cohorts.advanced} advanced ({pct(summary.resolvedAdvanceRate)} of resolved)
          </p>
        </div>
        <div className="rounded-lg border border-brand-border bg-brand-bg-elevated/40 p-4">
          <p className="text-xs uppercase tracking-wide text-brand-text-dim">Explicit Reject</p>
          <p className="mt-1 text-2xl font-bold tabular-nums text-brand-red">{pct(summary.explicitRejectRate)}</p>
          <p className="mt-0.5 text-xs text-brand-text-dim">{summary.cohorts.rejected} rejected</p>
        </div>
        <div className="rounded-lg border border-brand-border bg-brand-bg-elevated/40 p-4">
          <p className="text-xs uppercase tracking-wide text-brand-text-dim">Rejected + Expired</p>
          <p className="mt-1 text-2xl font-bold tabular-nums text-brand-yellow">{pct(summary.rejectionRate)}</p>
          <p className="mt-0.5 text-xs text-brand-text-dim">
            {summary.cohorts.expired} expired · {summary.cohorts.pending} pending
          </p>
        </div>
      </section>

      {/* Cohort Comparison Table */}
      <section className="rounded-lg border border-brand-border bg-brand-bg-elevated/40 p-4">
        <h2 className="text-lg font-semibold">Outcome Cohort Comparison</h2>
        <p className="mt-0.5 text-xs text-brand-text-dim">
          Side-by-side signal averages across advanced, rejected, expired, and pending applications.
        </p>
        <div className="mt-4 overflow-x-auto">
          <table className="w-full text-left text-sm">
            <thead>
              <tr className="border-b border-brand-border text-xs text-brand-text-dim">
                <th scope="col" className="p-2">Cohort</th>
                <th scope="col" className="p-2 text-right">Count</th>
                <th scope="col" className="p-2 text-right">Avg Neg</th>
                <th scope="col" className="p-2 text-right">Avg Pos</th>
                <th scope="col" className="p-2 text-right">JD Overlap</th>
                <th scope="col" className="p-2 text-right">Match Score</th>
                <th scope="col" className="p-2 text-right">Co. Repeat</th>
                <th scope="col" className="p-2 text-right">Agency %</th>
                <th scope="col" className="p-2 text-right">Knockout %</th>
                <th scope="col" className="p-2 text-right">Level Mismatch</th>
              </tr>
            </thead>
            <tbody>
              {(["advanced", "rejected", "expired", "pending"] as const).map((cohort) => {
                const c = cohortComparison[cohort];
                return (
                  <tr key={cohort} className="border-b border-brand-border/50">
                    <th scope="row" className="p-2 font-semibold capitalize">{cohort}</th>
                    <td className="p-2 text-right tabular-nums">{c.count}</td>
                    <td className="p-2 text-right tabular-nums text-brand-red">{c.avgNegativePhraseCount.toFixed(2)}</td>
                    <td className="p-2 text-right tabular-nums text-brand-accent">{c.avgPositivePhraseCount.toFixed(2)}</td>
                    <td className="p-2 text-right tabular-nums">{c.avgJdOverlapPct === null ? "—" : `${c.avgJdOverlapPct.toFixed(1)}%`}</td>
                    <td className="p-2 text-right tabular-nums">{c.avgMatchScore === null ? "—" : c.avgMatchScore.toFixed(2)}</td>
                    <td className="p-2 text-right tabular-nums">{c.avgCompanyRepeatCount.toFixed(2)}x</td>
                    <td className="p-2 text-right tabular-nums">{pct(c.agencyRate)}</td>
                    <td className="p-2 text-right tabular-nums">{pct(c.knockoutAnswerRate)}</td>
                    <td className="p-2 text-right tabular-nums">{pct(c.levelMismatchRate)}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </section>

      {/* Positive vs Negative Phrase Lifts */}
      <section className="grid gap-4 md:grid-cols-2">
        <div className="rounded-lg border border-brand-border bg-brand-bg-elevated/40 p-4">
          <h2 className="text-base font-semibold text-brand-red">Top Negative Phrases &amp; Signals</h2>
          <p className="mt-0.5 text-xs text-brand-text-dim">Ranked by lift in rejected/expired vs. advanced cohorts.</p>
          {topNegativePhrases.length === 0 ? (
            <p className="mt-3 text-sm text-brand-text-dim">No negative phrases detected.</p>
          ) : (
            <ul className="mt-3 space-y-2 text-sm">
              {topNegativePhrases.slice(0, 10).map((p) => (
                <li key={`${p.category}:${p.phrase}`} className="rounded border border-brand-border/60 p-2.5">
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-medium">
                      {p.phrase} <span className="text-xs text-brand-text-dim">({p.category})</span>
                    </span>
                    <span className="rounded bg-brand-red/15 px-2 py-0.5 text-xs font-semibold text-brand-red tabular-nums">
                      lift {signedPct(p.lift)} · n={p.applicationCount}
                    </span>
                  </div>
                  <p className="mt-1 text-xs text-brand-text-dim">
                    Rejected/Expired: {pct(p.rejectedExpiredRate)} · Advanced: {pct(p.advancedRate)}
                  </p>
                </li>
              ))}
            </ul>
          )}
        </div>

        <div className="rounded-lg border border-brand-border bg-brand-bg-elevated/40 p-4">
          <h2 className="text-base font-semibold text-brand-accent">Top Positive Phrases &amp; Signals</h2>
          <p className="mt-0.5 text-xs text-brand-text-dim">Ranked by lift in advanced vs. rejected/expired cohorts.</p>
          {topPositivePhrases.length === 0 ? (
            <p className="mt-3 text-sm text-brand-text-dim">No positive signals detected yet.</p>
          ) : (
            <ul className="mt-3 space-y-2 text-sm">
              {topPositivePhrases.slice(0, 10).map((p) => (
                <li key={`${p.category}:${p.phrase}`} className="rounded border border-brand-border/60 p-2.5">
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-medium">
                      {p.phrase} <span className="text-xs text-brand-text-dim">({p.category})</span>
                    </span>
                    <span className="rounded bg-brand-accent/15 px-2 py-0.5 text-xs font-semibold text-brand-accent tabular-nums">
                      lift {signedPct(p.lift)} · n={p.applicationCount}
                    </span>
                  </div>
                  <p className="mt-1 text-xs text-brand-text-dim">
                    Advanced: {pct(p.advancedRate)} · Rejected/Expired: {pct(p.rejectedExpiredRate)}
                  </p>
                </li>
              ))}
            </ul>
          )}
        </div>
      </section>

      {/* Dimension Breakdowns */}
      <section className="space-y-3">
        <h2 className="text-lg font-semibold">Dimension Breakdowns</h2>
        <div className="grid gap-4 md:grid-cols-2 lg:grid-cols-3">
          <BreakdownCard title="By Resume" rows={breakdowns.resumeUsed} />
          <BreakdownCard title="By Channel" rows={breakdowns.channel} />
          <BreakdownCard title="By Repeat Company" rows={breakdowns.companyRepeatBucket} />
          <BreakdownCard title="By Source" rows={breakdowns.sourceId} />
          <BreakdownCard title="By Comp Band" rows={breakdowns.compBand} />
          <BreakdownCard title="By Seniority Fit" rows={breakdowns.seniorityFit} />
        </div>
      </section>

      {/* Learned Feature Weights */}
      <section className="rounded-lg border border-brand-border bg-brand-bg-elevated/40 p-4">
        <h2 className="text-lg font-semibold">Empirical Fitment Feature Weights</h2>
        <p className="mt-0.5 text-xs text-brand-text-dim">
          Regularized log-odds weights (Laplace α=1.0) ready for scoring calibration or local model training.
        </p>
        <div className="mt-4 overflow-x-auto">
          <table className="w-full text-left text-sm">
            <thead>
              <tr className="border-b border-brand-border text-xs text-brand-text-dim">
                <th scope="col" className="p-2">Feature</th>
                <th scope="col" className="p-2 text-right">Weight</th>
                <th scope="col" className="p-2 text-right">Log-Odds</th>
                <th scope="col" className="p-2 text-right">Adv %</th>
                <th scope="col" className="p-2 text-right">Rej/Exp %</th>
                <th scope="col" className="p-2 text-right">Samples</th>
              </tr>
            </thead>
            <tbody>
              {learnedWeights.map((w) => (
                <tr key={w.feature} className="border-b border-brand-border/50">
                  <td className="p-2">
                    <span className="font-medium">{w.label}</span>
                    <span className="ml-2 font-mono text-xs text-brand-text-dim">{w.feature}</span>
                  </td>
                  <td
                    className={`p-2 text-right font-mono font-semibold tabular-nums ${
                      w.direction === "positive"
                        ? "text-brand-accent"
                        : w.direction === "negative"
                          ? "text-brand-red"
                          : "text-brand-text-dim"
                    }`}
                  >
                    {w.weight > 0 ? `+${w.weight.toFixed(3)}` : w.weight.toFixed(3)}
                  </td>
                  <td className="p-2 text-right font-mono tabular-nums">{w.logOdds.toFixed(2)}</td>
                  <td className="p-2 text-right tabular-nums">{pct(w.advancedRate)}</td>
                  <td className="p-2 text-right tabular-nums">{pct(w.rejectedExpiredRate)}</td>
                  <td className="p-2 text-right tabular-nums">{w.sampleCount}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      {/* Recommendations */}
      {recommendations.length > 0 && (
        <section className="rounded-lg border border-brand-border bg-brand-bg-elevated/40 p-4">
          <h2 className="text-lg font-semibold">Prioritized Recommendations</h2>
          <ul className="mt-3 space-y-2.5 text-sm">
            {recommendations.map((rec, idx) => (
              <li key={`${rec.category}-${idx}`} className="rounded border border-brand-border/60 p-3">
                <div className="flex items-center gap-2">
                  <span
                    className={`rounded px-1.5 py-0.5 text-xs font-semibold uppercase ${
                      rec.priority === "high"
                        ? "bg-brand-red/15 text-brand-red"
                        : rec.priority === "medium"
                          ? "bg-brand-yellow/15 text-brand-yellow"
                          : "bg-brand-accent/15 text-brand-accent"
                    }`}
                  >
                    {rec.priority}
                  </span>
                  <span className="font-semibold">{rec.title}</span>
                </div>
                <p className="mt-1 text-xs text-brand-text-dim">{rec.evidence}</p>
                <p className="mt-1 text-xs">{rec.action}</p>
              </li>
            ))}
          </ul>
        </section>
      )}

      {/* Training / Memory Export Hint */}
      <section className="rounded-lg border border-brand-border bg-brand-bg-elevated/40 p-4">
        <h2 className="text-base font-semibold">Training &amp; Model-Memory Export</h2>
        <p className="mt-1 text-xs text-brand-text-dim">
          Export PII-redacted datasets for local fitment scoring models, SFT fine-tuning, or memory ingestion via CLI or MCP (`export_fitment_training_data`):
        </p>
        <pre className="mt-3 overflow-x-auto rounded bg-brand-bg p-3 font-mono text-xs text-brand-text">
{`npm run analytics:fitment -- --export jsonl-tabular --out fitment-tabular.jsonl
npm run analytics:fitment -- --export jsonl-sft --out fitment-sft.jsonl
npm run analytics:fitment -- --export memory-facts`}
        </pre>
      </section>
    </main>
  );
}
