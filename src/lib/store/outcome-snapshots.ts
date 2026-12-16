// The outcome_weekly_snapshots table (PANT-2769): one row per ISO week.
// Rows are derived; src/lib/metrics/outcome-trend.ts computes them and
// calls replaceOutcomeWeeks() to write them.
import { getDb, withTransaction } from "./db.js";
import type { DbOption } from "./gigs.js";

/** The counts kept per week, in column order. */
export const OUTCOME_WEEK_COUNTS = [
  "sent", "replied", "screen", "interview", "assessment", "proposed", "offer", "rejected", "expired", "pulled",
] as const;
export type OutcomeWeekCount = (typeof OUTCOME_WEEK_COUNTS)[number];
export type OutcomeWeekCounts = Record<OutcomeWeekCount, number>;

export interface OutcomeWeek extends OutcomeWeekCounts {
  /** ISO week, e.g. "2026-W51". */
  week: string;
  /** The Monday the week starts on, YYYY-MM-DD (UTC). */
  weekStart: string;
  /** The same counts per channel group. */
  byGroup: Record<string, OutcomeWeekCounts>;
}

const COLUMNS = ["week", "week_start", ...OUTCOME_WEEK_COUNTS, "by_group"];

/**
 * Replaces every stored week from `fromWeekStart` (a Monday, inclusive;
 * every week when null) with `weeks`, in one transaction.
 */
export function replaceOutcomeWeeks(fromWeekStart: string | null, weeks: readonly OutcomeWeek[], opts: DbOption = {}): void {
  const db = opts.db ?? getDb();
  withTransaction(db, () => {
    if (fromWeekStart === null) db.prepare("DELETE FROM outcome_weekly_snapshots").run();
    else db.prepare("DELETE FROM outcome_weekly_snapshots WHERE week_start >= ?").run(fromWeekStart);
    const insert = db.prepare(`INSERT INTO outcome_weekly_snapshots (${COLUMNS.join(", ")}) VALUES (${COLUMNS.map(() => "?").join(", ")})`);
    for (const w of weeks) {
      if (fromWeekStart !== null && w.weekStart < fromWeekStart) continue;
      insert.run(w.week, w.weekStart, ...OUTCOME_WEEK_COUNTS.map((c) => w[c]), JSON.stringify(w.byGroup));
    }
  });
}

/** Stored weeks, oldest first. */
export function listOutcomeWeeks(opts: DbOption = {}): OutcomeWeek[] {
  const rows = (opts.db ?? getDb()).prepare(`SELECT ${COLUMNS.join(", ")} FROM outcome_weekly_snapshots ORDER BY week_start`).all() as Record<string, unknown>[];
  return rows.map((r) => ({
    week: String(r.week),
    weekStart: String(r.week_start),
    ...(Object.fromEntries(OUTCOME_WEEK_COUNTS.map((c) => [c, Number(r[c])])) as OutcomeWeekCounts),
    byGroup: JSON.parse(String(r.by_group)) as Record<string, OutcomeWeekCounts>,
  }));
}
