// `npm run eval:apply [-- --candidate <name|module>] [--record] [--json]`
// (PANT-1847). Exits 1 when any fixture in any suite fails a check, so CI
// and any pre-change check gate on it. --record also appends the reports to
// the store so the dashboard's /evals page shows them.
import { closeDb, recordApplyEvalRun } from "../../store/index.js";
import { evalReportPassed, formatReport, runApplyEvals } from "./run.js";

function argValue(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
}

async function main(): Promise<number> {
  const args = process.argv.slice(2);
  const candidate = argValue(args, "--candidate");
  const reports = await runApplyEvals({ candidate });
  if (candidate === undefined) reports.push(...await runApplyEvals({ candidate: "engine" }));
  if (args.includes("--json")) console.log(JSON.stringify(reports, null, 2));
  else for (const r of reports) console.log(formatReport(r));
  if (args.includes("--record")) {
    for (const r of reports) recordApplyEvalRun(r);
    closeDb();
    console.log(`recorded ${reports.length} eval run(s)`);
  }
  return reports.every(evalReportPassed) ? 0 : 1;
}

main().then(
  (code) => process.exit(code),
  (e) => {
    console.error(e instanceof Error ? e.message : String(e));
    process.exit(2);
  },
);
