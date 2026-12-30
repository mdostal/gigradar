// Runs every loaded suite against one candidate (PANT-1847). Shared by the
// CLI (`npm run eval:apply`, CI) and the dashboard's "Run evals now".
import { DRAFT_CHECKS } from "../draft-quality/checks.js";
import { runDraftEvals } from "../draft-quality/run.js";
import { runCrossKnowledgeEvals } from "../cross-knowledge/run.js";
import { runThinListingEvals } from "../thin-listing/run.js";
import { runDutyFitEvals } from "../duty-fit/run.js";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { loadEngineSuite } from "./engine-suite.js";
import { loadSuites, type EvalSuite } from "./fixtures.js";
import { referenceFiller } from "./reference-filler.js";
import { runEval } from "./score.js";
import type { ApplyCandidate, EvalReport } from "./types.js";

/** Built-in candidates for the recorded-form and saved-HTML suites. */
export const BUILTIN_CANDIDATES: Record<string, ApplyCandidate> = {
  reference: referenceFiller,
  engine: async (fixture, knowledge) => (await import("./engine-candidate.js")).engineCandidate(fixture, knowledge),
};

/**
 * Resolves a candidate by built-in name, or by path to a module exporting
 * `candidate: ApplyCandidate` (a user-layer apply adapter plugs in this way).
 */
export async function resolveCandidate(spec: string): Promise<{ name: string; candidate: ApplyCandidate }> {
  const builtin = BUILTIN_CANDIDATES[spec];
  if (builtin) return { name: spec, candidate: builtin };
  if (!spec.includes("/") && !spec.includes(".")) {
    throw new Error(`apply evals: unknown candidate "${spec}" (built-in: ${Object.keys(BUILTIN_CANDIDATES).join(", ")}; or pass a module path)`);
  }
  const mod = (await import(/* webpackIgnore: true */ pathToFileURL(path.resolve(spec)).href)) as { candidate?: unknown };
  if (typeof mod.candidate !== "function") throw new Error(`apply evals: ${spec} does not export a "candidate" function`);
  return { name: path.basename(spec).replace(/\.[cm]?[jt]s$/, ""), candidate: mod.candidate as ApplyCandidate };
}

export async function runApplyEvals(opts: {
  candidate?: string;
  suites?: EvalSuite[];
  now?: string;
} = {}): Promise<EvalReport[]> {
  const { name, candidate } = await resolveCandidate(opts.candidate ?? "reference");
  const suites = opts.suites ?? (name === "engine" ? [loadEngineSuite()] : loadSuites());
  const reports: EvalReport[] = [];
  for (const suite of suites) {
    const report = await runEval({
      fixtures: suite.fixtures, knowledge: suite.knowledge, candidate, candidateName: name, suite: suite.name, now: opts.now,
    });
    if (suite.name === "builtin") {
      report.draftQuality = await runDraftEvals();
      report.crossKnowledge = await runCrossKnowledgeEvals();
      report.thinListing = await runThinListingEvals();
      report.dutyFit = await runDutyFitEvals();
    }
    reports.push(report);
  }
  return reports;
}

export function evalReportPassed(report: EvalReport): boolean {
  return report.fixturesPassed === report.fixturesTotal
    && (report.draftQuality?.results.every(({ pass }) => pass) ?? true)
    && (report.crossKnowledge?.results.every(({ pass }) => pass) ?? true)
    && (report.thinListing?.results.every(({ pass }) => pass) ?? true)
    && (report.dutyFit?.results.every(({ pass }) => pass) ?? true);
}

/** Human-readable scorecard, one block per suite, failures spelled out. */
export function formatReport(report: EvalReport): string {
  const lines = [
    `apply-quality evals [${report.suite}] candidate=${report.candidate}: ${report.fixturesPassed}/${report.fixturesTotal} fixtures pass (${Math.round(report.score * 100)}%)`,
  ];
  for (const [check, t] of Object.entries(report.checkTotals)) lines.push(`  ${check.padEnd(18)} ${t.passed}/${t.total}`);
  for (const r of report.results) {
    lines.push(`  ${r.pass ? "PASS" : "FAIL"} ${r.fixtureId} (${r.platform}) ran=${r.outcome} expected=${r.expectedOutcome}`);
    for (const c of r.checks) for (const p of c.problems) lines.push(`       ${c.check}: ${p}`);
  }
  if (report.draftQuality) {
    const { passed, results, candidate } = report.draftQuality;
    lines.push(`draft-quality evals [${candidate}]: ${passed}/${results.length} prompts pass`);
    for (const result of results) {
      const failed = (Object.keys(DRAFT_CHECKS) as Array<keyof typeof DRAFT_CHECKS>)
        .filter((key) => !result.checks[key]);
      lines.push(`  ${result.pass ? "PASS" : "FAIL"} ${result.id}: voice distance ${result.adaptedDistance ?? "—"} vs baseline ${result.baselineDistance ?? "—"}`);
      for (const key of failed) lines.push(`       ${DRAFT_CHECKS[key]}`);
    }
  }
  if (report.crossKnowledge) {
    const { passed, results } = report.crossKnowledge;
    lines.push(`cross-knowledge evals: ${passed}/${results.length} fixtures pass`);
    for (const result of results) {
      const failed = Object.entries(result.checks).filter(([, ok]) => !ok).map(([check]) => check);
      lines.push(`  ${result.pass ? "PASS" : "FAIL"} ${result.id} (${result.kind})${failed.length ? `: ${failed.join(", ")}` : ""}`);
    }
  }
  if (report.thinListing) {
    const { passed, results } = report.thinListing;
    lines.push(`thin-listing evals: ${passed}/${results.length} fixtures pass`);
    for (const result of results) {
      const failed = Object.entries(result.checks).filter(([, ok]) => !ok).map(([check]) => check);
      lines.push(`  ${result.pass ? "PASS" : "FAIL"} ${result.id}${failed.length ? `: ${failed.join(", ")}` : ""}`);
    }
  }
  if (report.dutyFit) {
    const { passed, results, wrongRefusals, wrongPasses, titleOnly } = report.dutyFit;
    lines.push(`duty-fit evals: ${passed}/${results.length} listings pass; wrong refusals ${wrongRefusals}, wrong passes ${wrongPasses} (title-only tier: ${titleOnly.wrongRefusals} and ${titleOnly.wrongPasses})`);
    for (const result of results) {
      const failed = Object.entries(result.checks).filter(([, ok]) => !ok).map(([check]) => check);
      lines.push(`  ${result.pass ? "PASS" : "FAIL"} ${result.id} (${result.engagement}) expected=${result.expect} got=${result.outcome}/${result.tier}${result.error ? ` ${result.error}` : ""}${failed.length ? `: ${failed.join(", ")}` : ""}`);
    }
  }
  return lines.join("\n");
}
