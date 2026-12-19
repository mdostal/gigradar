// Pure view model for /evals (PANT-1847): the latest run per suite plus a
// short score history, so the page renders without logic of its own and
// this stays unit-testable without a DOM.
import type { StoredApplyEvalRun } from "@/lib/store/apply-evals";
import type { CheckId, EvalReport } from "@/lib/evals/apply-quality/types";
import { CHECK_IDS, CHECK_LABELS } from "@/lib/evals/apply-quality/types";

import type { DraftEvalReport } from "@/lib/evals/draft-quality/run";

export interface SuiteView {
  draftQuality?: DraftEvalReport;
  suite: string;
  candidate: string;
  ranAt: string;
  scorePercent: number;
  fixturesPassed: number;
  fixturesTotal: number;
  checks: Array<{ id: CheckId; label: string; passed: number; total: number }>;
  failures: Array<{ fixtureId: string; platform: string; check: CheckId; problem: string }>;
  /** Older runs of the same suite, newest first, for the trend line. */
  history: Array<{ ranAt: string; scorePercent: number; candidate: string; draftQuality?: { passed: number; total: number } }>;
}

function toPercent(score: number): number {
  return Math.round(score * 100);
}

export function buildSuiteViews(runs: StoredApplyEvalRun[]): SuiteView[] {
  const bySuite = new Map<string, StoredApplyEvalRun[]>();
  for (const run of runs) {
    const list = bySuite.get(run.suite) ?? [];
    list.push(run);
    bySuite.set(run.suite, list);
  }
  const views: SuiteView[] = [];
  for (const [suite, list] of bySuite) {
    const sorted = [...list].sort((a, b) => b.ranAt.localeCompare(a.ranAt));
    const latest = sorted[0];
    if (!latest) continue;
    const report: EvalReport = latest.report;
    views.push({
      suite,
      draftQuality: report.draftQuality,
      candidate: latest.candidate,
      ranAt: latest.ranAt,
      scorePercent: toPercent(latest.score),
      fixturesPassed: latest.fixturesPassed,
      fixturesTotal: latest.fixturesTotal,
      checks: CHECK_IDS.map((id) => ({
        id,
        label: CHECK_LABELS[id],
        passed: report.checkTotals[id]?.passed ?? 0,
        total: report.checkTotals[id]?.total ?? 0,
      })),
      failures: report.results.flatMap((r) =>
        r.checks.flatMap((c) => c.problems.map((problem) => ({ fixtureId: r.fixtureId, platform: r.platform, check: c.check, problem }))),
      ),
      history: sorted.slice(1, 11).map((r) => {
        const draft = r.report.draftQuality;
        return {
          ranAt: r.ranAt,
          scorePercent: toPercent(r.score),
          candidate: r.candidate,
          ...(draft && { draftQuality: { passed: draft.passed, total: draft.results.length } }),
        };
      }),
    });
  }
  // builtin first, then the rest alphabetically
  return views.sort((a, b) => (a.suite === "builtin" ? -1 : b.suite === "builtin" ? 1 : a.suite.localeCompare(b.suite)));
}
