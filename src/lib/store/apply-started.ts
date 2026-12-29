import type { DatabaseSync } from "node:sqlite";

/** Why such a gig is held back, in the batch and in `check_submit`. */
export const STARTED_WITHOUT_OUTCOME = "started without an outcome: look for proof of a send first";

/**
 * Gigs whose newest browser report is `started`, with when that was. The run
 * may have died between the send and `record_application`, so the
 * application may exist. A later `blocked`, `needs-answer` or `filled` report
 * says the attempt ended before the submit step, and an application is the
 * outcome itself; neither is listed. A run still at work is listed too:
 * callers tell it by its live reservation.
 */
export function startedWithoutOutcome(db: DatabaseSync, gigKey?: string): Map<string, string> {
  const rows = db.prepare(`
    SELECT gig_key, MAX(CASE WHEN status = 'started' THEN observed_at END) AS started,
      MAX(CASE WHEN status IN ('blocked','needs-answer','filled') THEN observed_at END) AS ended
    FROM apply_browser_reports
    WHERE gig_key IS NOT NULL AND (:gigKey IS NULL OR gig_key = :gigKey)
      AND NOT EXISTS (SELECT 1 FROM applications a WHERE a.gig_key = apply_browser_reports.gig_key)
    GROUP BY gig_key HAVING started > COALESCE(ended, '')`).all({ gigKey: gigKey ?? null });
  return new Map(rows.map((row) => [String(row.gig_key), String(row.started)]));
}

export function hasLiveReservation(db: DatabaseSync, gigKey: string, now: string): boolean {
  return db.prepare("SELECT 1 FROM apply_reservations WHERE gig_key=? AND state='live' AND expires_at>?").get(gigKey, now) !== undefined;
}
