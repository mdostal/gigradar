import { describe, expect, it } from "vitest";
import { runApplyEvals } from "@/lib/evals/apply-quality/run";
import type { EvalReport } from "@/lib/evals/apply-quality/types";
import type { StoredApplyEvalRun } from "@/lib/store/apply-evals";
import { buildSuiteViews } from "../evals-view";

async function builtinReport(now: string): Promise<EvalReport> {
  const [report] = await runApplyEvals({ now });
  if (!report) throw new Error("no builtin suite report");
  return report;
}

function stored(report: EvalReport, id: string): StoredApplyEvalRun {
  return {
    id,
    ranAt: report.ranAt,
    suite: report.suite,
    candidate: report.candidate,
    fixturesTotal: report.fixturesTotal,
    fixturesPassed: report.fixturesPassed,
    score: report.score,
    report,
  };
}

describe("buildSuiteViews (PANT-1847)", () => {
  it("shows the latest run per suite, builtin first, with per-check totals and history", async () => {
    const good = await builtinReport("2026-12-03T00:00:00.000Z");
    const failing: EvalReport = {
      ...good,
      draftQuality: undefined,
      ranAt: "2026-12-02T00:00:00.000Z",
      fixturesPassed: good.fixturesTotal - 1,
      score: (good.fixturesTotal - 1) / good.fixturesTotal,
    };
    const priv: EvalReport = { ...good, suite: "private", ranAt: "2026-12-01T00:00:00.000Z" };

    const views = buildSuiteViews([stored(priv, "p"), stored(failing, "b1"), stored(good, "b2")]);
    expect(views.map((v) => v.suite)).toEqual(["builtin", "private"]);
    const builtin = views[0];
    if (!builtin) throw new Error("no builtin view");
    expect(builtin.ranAt).toBe("2026-12-03T00:00:00.000Z");
    expect(builtin.scorePercent).toBe(100);
    expect(builtin.draftQuality).toMatchObject({ passed: 2, candidate: "synthetic model stub" });
    expect(builtin.draftQuality?.results).toHaveLength(2);
    expect(builtin.checks).toHaveLength(6);
    expect(builtin.checks.every((c) => c.passed === c.total && c.total === good.fixturesTotal)).toBe(true);
    expect(builtin.failures).toEqual([]);
    expect(builtin.history).toEqual([
      { ranAt: "2026-12-02T00:00:00.000Z", scorePercent: Math.round(failing.score * 100), candidate: "reference" },
    ]);
  });

  it("lists every problem of a failing run", async () => {
    const good = await builtinReport("2026-12-03T00:00:00.000Z");
    const r0 = good.results[0];
    if (!r0) throw new Error("no fixture results");
    const bad: EvalReport = {
      ...good,
      results: [
        {
          ...r0,
          pass: false,
          checks: r0.checks.map((c) => (c.check === "traceable" ? { ...c, pass: false, problems: ["invented X", "invented Y"] } : c)),
        },
        ...good.results.slice(1),
      ],
    };
    const [view] = buildSuiteViews([stored(bad, "x")]);
    expect(view?.failures).toEqual([
      { fixtureId: r0.fixtureId, platform: r0.platform, check: "traceable", problem: "invented X" },
      { fixtureId: r0.fixtureId, platform: r0.platform, check: "traceable", problem: "invented Y" },
    ]);
  });

  it("is empty with no runs", () => {
    expect(buildSuiteViews([])).toEqual([]);
  });
});
