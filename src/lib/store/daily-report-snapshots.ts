import { getDb } from "./db.js";
import type { DbOption } from "./gigs.js";
import type { DailyReport } from "../status/daily-report.js";

// Keep per-stream high water marks with the frozen payload. Reading a snapshot
// never needs to re-run the report with today's config to discover late inserts.
const streams = {
  apply_hold_events: "at", platform_limit_observations: "found_at", apply_reservations: "created_at",
  applications: "submitted_at", application_stage_history: "at", source_runs: "ran_at",
  mailbox_runs: "ran_at", inbox_followups: "received_at", apply_browser_reports: "observed_at",
  apply_attempts: "coalesce(finished_at, started_at)", apply_platform_holds: "updated_at", apply_queue: "updated_at",
};

export function writeDailyReportSnapshot(report: DailyReport, generatedAt: string, opts: DbOption = {}) {
  if (report.state !== "closed") throw new Error("Only closed days can be saved");
  const db = opts.db ?? getDb();
  const marks = Object.fromEntries(Object.keys(streams).map(table =>
    [table, db.prepare(`SELECT max(rowid) AS id FROM ${table}`).get()?.id ?? 0]));
  db.prepare(`INSERT INTO daily_report_snapshots(day, generated_at, model_version, model_json)
    VALUES (?, ?, 1, ?) ON CONFLICT(day) DO NOTHING`).run(report.day, generatedAt,
      JSON.stringify({ ...report, reconstructed: false, marks }));
}

export function readDailyReportSnapshot(day: string, opts: DbOption = {}): DailyReport | undefined {
  const db = opts.db ?? getDb();
  const row = db.prepare("SELECT model_json FROM daily_report_snapshots WHERE day=? AND model_version=1").get(day);
  if (!row) return;
  const { marks, ...report } = JSON.parse(String(row.model_json)) as DailyReport & { marks: Record<string, number> };
  const addedAfterClose = Object.entries(streams).filter(([table, column]) => {
    if (!(table in marks)) return false;
    const time = table === "inbox_followups" ? "received_at" : `unixepoch(${column}, 'subsec') * 1000`;
    return db.prepare(`SELECT 1 FROM ${table} WHERE rowid > ? AND ${time} >= ? AND ${time} < ? LIMIT 1`)
      .get(marks[table]!, Date.parse(report.start), Date.parse(report.end));
  }).map(([table]) => table);
  return { ...report, addedAfterClose };
}
