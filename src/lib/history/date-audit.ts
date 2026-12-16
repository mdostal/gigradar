// Application date audit (PANT-2770): finds recorded applications whose
// sent date is an import stamp rather than when they went out, and marks the
// ones the owner names as date unknown, so a receipt can restore the real
// date (`importApplicationHistory()`) and the per-day counts, rolling caps
// and the daily cap stop counting them on the stamp's day.
//
// A stamp shows as many applications sharing one exact timestamp: a tracker
// row "Applied 8mo ago" read on one day and computed back to a fixed hour,
// or a log imported with only the day. The audit only lists those clusters;
// which of them are stamps is the owner's call, made by naming the exact
// timestamps to `markApplicationDatesUnknown()`.
import { getDb, withTransaction } from "../store/db.js";
import type { DbOption } from "../store/gigs.js";

export interface DateCluster {
  submittedAt: string;
  count: number;
  /** Applications per channel. */
  channels: Record<string, number>;
  /** Applications per source of their first history row (`import`, `migration`, `mail`...). */
  learnedFrom: Record<string, number>;
}

export interface DateAudit {
  total: number;
  /** Applications already marked date unknown. */
  dateUnknown: number;
  /** Applications with a known date, by month sent (`YYYY-MM`). */
  datedByMonth: Record<string, number>;
  /** Exact timestamps shared by at least `minCluster` dated applications, largest first. */
  clusters: DateCluster[];
}

function tally(rows: readonly { key: string }[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const { key } of rows) counts[key] = (counts[key] ?? 0) + 1;
  return counts;
}

/** Lists the dated applications that share one exact sent timestamp (default: 5 or more). Reads only. */
export function auditApplicationDates(opts: DbOption & { minCluster?: number } = {}): DateAudit {
  const db = opts.db ?? getDb();
  const minCluster = Math.max(2, opts.minCluster ?? 5);
  const rows = db.prepare(`SELECT a.submitted_at, a.date_known, a.channel,
      (SELECT h.learned_from FROM application_stage_history h WHERE h.gig_key = a.gig_key ORDER BY h.id LIMIT 1) AS learned_from
    FROM applications a ORDER BY a.submitted_at, a.gig_key`).all() as unknown as
    { submitted_at: string; date_known: number; channel: string; learned_from: string | null }[];
  const dated = rows.filter((r) => r.date_known !== 0);
  const byStamp = new Map<string, typeof dated>();
  for (const row of dated) byStamp.set(row.submitted_at, [...(byStamp.get(row.submitted_at) ?? []), row]);
  const clusters = [...byStamp].filter(([, group]) => group.length >= minCluster)
    .map(([submittedAt, group]) => ({
      submittedAt,
      count: group.length,
      channels: tally(group.map((r) => ({ key: r.channel }))),
      learnedFrom: tally(group.map((r) => ({ key: r.learned_from ?? "none" }))),
    }))
    .sort((a, b) => b.count - a.count || a.submittedAt.localeCompare(b.submittedAt));
  return {
    total: rows.length,
    dateUnknown: rows.length - dated.length,
    datedByMonth: tally(dated.map((r) => ({ key: r.submitted_at.slice(0, 7) }))),
    clusters,
  };
}

export interface MarkDatesResult {
  dryRun: boolean;
  /** Applications marked date unknown (or that would be, on a dry run). */
  marked: number;
  /** The same, by the month of the stamp (`YYYY-MM`) and channel. */
  byMonth: Record<string, Record<string, number>>;
  /** Timestamps given that no dated application has. */
  notFound: string[];
}

/**
 * Marks every dated application sent at exactly one of `stamps` as date
 * unknown (`date_known = 0`). Its timestamp stays as it is: it is when the
 * application was seen to have been sent, until a receipt restores the
 * real date. Marking the same stamps again changes nothing.
 */
export function markApplicationDatesUnknown(stamps: readonly string[], opts: DbOption & { dryRun?: boolean } = {}): MarkDatesResult {
  const db = opts.db ?? getDb();
  const wanted = [...new Set(stamps.map((stamp) => {
    const parsed = Date.parse(stamp);
    if (Number.isNaN(parsed)) throw new Error(`"${stamp}" is not a timestamp`);
    return new Date(parsed).toISOString();
  }))];
  const result: MarkDatesResult = { dryRun: opts.dryRun === true, marked: 0, byMonth: {}, notFound: [] };
  withTransaction(db, () => {
    for (const stamp of wanted) {
      const rows = db.prepare("SELECT channel FROM applications WHERE submitted_at = ? AND date_known = 1")
        .all(stamp) as unknown as { channel: string }[];
      if (rows.length === 0) {
        result.notFound.push(stamp);
        continue;
      }
      const month = (result.byMonth[stamp.slice(0, 7)] ??= {});
      for (const { channel } of rows) month[channel] = (month[channel] ?? 0) + 1;
      result.marked += rows.length;
      if (!result.dryRun) db.prepare("UPDATE applications SET date_known = 0 WHERE submitted_at = ? AND date_known = 1").run(stamp);
    }
  });
  return result;
}
