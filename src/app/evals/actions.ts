"use server";

import { revalidatePath } from "next/cache";
import { actionErr, actionOk, type ActionResult } from "@/lib/actions/result";
import { runApplyEvals } from "@/lib/evals/apply-quality/run";
import { recordApplyEvalRun } from "@/lib/store";

/**
 * Runs every apply-quality suite (built-in, plus the private one when
 * GIGRADAR_EVAL_FIXTURES_DIR is set) against the reference candidate and
 * records the reports. Pure scoring: no network, no LLM, no browser.
 */
export async function runApplyEvalsAction(): Promise<ActionResult<{ suites: number; passed: boolean }>> {
  try {
    const reports = await runApplyEvals();
    for (const r of reports) recordApplyEvalRun(r);
    revalidatePath("/evals");
    return actionOk({ suites: reports.length, passed: reports.every((r) => r.fixturesPassed === r.fixturesTotal) });
  } catch (e) {
    return actionErr(e);
  }
}
