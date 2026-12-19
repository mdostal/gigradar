import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runApplyEvals } from "../../evals/apply-quality/run.js";
import { closeDb, getDb } from "../db.js";
import { listApplyEvalRuns, recordApplyEvalRun } from "../apply-evals.js";
import type { EvalReport } from "../../evals/apply-quality/types.js";

async function builtinReport(now?: string): Promise<EvalReport> {
  const [report] = await runApplyEvals({ now });
  if (!report) throw new Error("no builtin suite report");
  return report;
}

let tmpDir: string;
let db: DatabaseSync;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gigradar-apply-evals-test-"));
  db = getDb({ path: path.join(tmpDir, "gigs.db") });
});

afterEach(() => {
  closeDb();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe("apply_eval_runs store (PANT-1847)", () => {
  it("round-trips a real eval report and lists newest first", async () => {
    const older = await builtinReport("2026-12-01T00:00:00.000Z");
    const newer = await builtinReport("2026-12-03T00:00:00.000Z");
    const id1 = recordApplyEvalRun(older, { db });
    const id2 = recordApplyEvalRun(newer, { db });
    expect(id1).not.toBe(id2);

    const runs = listApplyEvalRuns({ db });
    expect(runs.map((r) => r.id)).toEqual([id2, id1]);
    expect(runs[0]).toMatchObject({
      suite: "builtin",
      candidate: "reference",
      fixturesTotal: newer.fixturesTotal,
      fixturesPassed: newer.fixturesPassed,
      score: newer.score,
    });
    expect(runs[0]?.report).toEqual(newer);
    expect(runs[0]?.report.draftQuality?.passed).toBe(2);
    expect(runs[1]?.report.draftQuality?.results).toHaveLength(2);
  });

  it("honours the limit", async () => {
    const report = await builtinReport();
    for (let i = 0; i < 3; i++) recordApplyEvalRun({ ...report, ranAt: `2026-12-0${i + 1}T00:00:00.000Z` }, { db });
    expect(listApplyEvalRuns({ db, limit: 2 })).toHaveLength(2);
  });
});
