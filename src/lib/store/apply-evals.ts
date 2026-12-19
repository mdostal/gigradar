// Persistence for apply-quality eval runs (PANT-1847). Thin typed layer over
// the append-only `apply_eval_runs` table (schema.ts), same shape as
// resume-reviews.ts.
import crypto from "node:crypto";
import type { EvalReport } from "../evals/apply-quality/types.js";
import { getDb } from "./db.js";
import type { DbOption } from "./gigs.js";

export interface StoredApplyEvalRun {
  id: string;
  ranAt: string;
  suite: string;
  candidate: string;
  fixturesTotal: number;
  fixturesPassed: number;
  score: number;
  report: EvalReport;
}

interface ApplyEvalRunRow {
  id: string;
  ran_at: string;
  suite: string;
  candidate: string;
  fixtures_total: number;
  fixtures_passed: number;
  score: number;
  report: string;
}

function toRun(row: ApplyEvalRunRow): StoredApplyEvalRun {
  return {
    id: row.id,
    ranAt: row.ran_at,
    suite: row.suite,
    candidate: row.candidate,
    fixturesTotal: row.fixtures_total,
    fixturesPassed: row.fixtures_passed,
    score: row.score,
    report: JSON.parse(row.report) as EvalReport,
  };
}

/** Appends one eval report; returns its id. */
export function recordApplyEvalRun(report: EvalReport, opts: DbOption = {}): string {
  const db = opts.db ?? getDb();
  const id = crypto.randomUUID();
  db.prepare(
    `INSERT INTO apply_eval_runs (id, ran_at, suite, candidate, fixtures_total, fixtures_passed, score, report)
     VALUES (:id, :ran_at, :suite, :candidate, :fixtures_total, :fixtures_passed, :score, :report)`,
  ).run({
    id,
    ran_at: report.ranAt,
    suite: report.suite,
    candidate: report.candidate,
    fixtures_total: report.fixturesTotal,
    fixtures_passed: report.fixturesPassed,
    score: report.score,
    report: JSON.stringify(report),
  });
  return id;
}

/** Most recent runs first. */
export function listApplyEvalRuns(opts: DbOption & { limit?: number } = {}): StoredApplyEvalRun[] {
  const db = opts.db ?? getDb();
  const rows = db
    .prepare("SELECT * FROM apply_eval_runs ORDER BY ran_at DESC, rowid DESC LIMIT ?")
    .all(opts.limit ?? 20) as unknown as ApplyEvalRunRow[];
  return rows.map(toRun);
}
