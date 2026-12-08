// One row per run of a status tracker (#289). Counts, gig keys and a
// src/lib-authored error message only: never a row's text from the board,
// never a config value.
import { getDb } from "./db.js";
import type { DbOption } from "./gigs.js";

/** `parse-failed`: the page showed job rows and none could be read (the board changed its layout). */
export type TrackerRunOutcome = "ok" | "partial" | "parse-failed" | "needs-sign-in" | "needs-human" | "failed";

export interface TrackerRunSummary {
  rows: number;
  reportedRows?: number;
  moved: number;
  found: number;
  current: number;
  unmatched: number;
  unknownLabels: number;
  ambiguous?: string[][];
}

export interface StoredTrackerRun {
  id: number;
  trackerId: string;
  ranAt: string;
  outcome: TrackerRunOutcome;
  summary: TrackerRunSummary | null;
  error: string | null;
}

interface Row {
  id: number;
  tracker_id: string;
  ran_at: string;
  outcome: string;
  summary: string | null;
  error: string | null;
}

function toRun(row: Row): StoredTrackerRun {
  return {
    id: row.id,
    trackerId: row.tracker_id,
    ranAt: row.ran_at,
    outcome: row.outcome as TrackerRunOutcome,
    summary: row.summary === null ? null : (JSON.parse(row.summary) as TrackerRunSummary),
    error: row.error,
  };
}

export function recordTrackerRun(
  run: { trackerId: string; outcome: TrackerRunOutcome; summary?: TrackerRunSummary; error?: string; ranAt?: string },
  opts: DbOption = {},
): void {
  (opts.db ?? getDb()).prepare("INSERT INTO tracker_runs (tracker_id, ran_at, outcome, summary, error) VALUES (?, ?, ?, ?, ?)").run(
    run.trackerId,
    new Date(run.ranAt ?? Date.now()).toISOString(),
    run.outcome,
    run.summary ? JSON.stringify(run.summary) : null,
    run.error ?? null,
  );
}

/** The most recent run of each tracker, and the most recent one that worked. */
export function latestTrackerRuns(opts: DbOption = {}): { trackerId: string; last: StoredTrackerRun; lastOk: StoredTrackerRun | null }[] {
  const db = opts.db ?? getDb();
  const last = db.prepare("SELECT * FROM tracker_runs WHERE id IN (SELECT MAX(id) FROM tracker_runs GROUP BY tracker_id) ORDER BY tracker_id").all() as unknown as Row[];
  const lastOk = db.prepare("SELECT * FROM tracker_runs WHERE id IN (SELECT MAX(id) FROM tracker_runs WHERE outcome = 'ok' GROUP BY tracker_id)").all() as unknown as Row[];
  const okById = new Map(lastOk.map((r) => [r.tracker_id, toRun(r)]));
  return last.map((r) => ({ trackerId: r.tracker_id, last: toRun(r), lastOk: okById.get(r.tracker_id) ?? null }));
}

/** Claims `localDay` for the scheduler's daily tracker sync. False when it was already claimed. */
export function claimTrackerSyncDay(localDay: string, opts: DbOption = {}): boolean {
  return Number((opts.db ?? getDb()).prepare("INSERT OR IGNORE INTO tracker_sync_days (local_day) VALUES (?)").run(localDay).changes) === 1;
}
