import type { DatabaseSync } from "node:sqlite";

/** Why such a gig is held back, in the batch and in `check_submit`. */
export const STARTED_WITHOUT_OUTCOME = "started without an outcome: look for proof of a send first";

/** Blocked reasons that can also appear after the click on submit, so they do not say the attempt ended before it. */
const MAY_FOLLOW_SUBMIT = "'page-error','form-tool-failure','other'";

/**
 * Gigs with a `started` browser report and no report since that ended the
 * attempt, with when the attempt began. The run may have died between the
 * send and `record_application`, so the application may exist. A later
 * `needs-answer` or `filled` report ends it, and so does `blocked`, unless
 * its reason can also follow the submit step and it has no checkpoint. An
 * application is the outcome itself. A second `started` report changes
 * nothing. A run still at work is listed too: callers tell it by its slot.
 */
export function startedWithoutOutcome(db: DatabaseSync, gigKey?: string): Map<string, string> {
  const rows = db.prepare(`
    WITH reports AS (
      SELECT gig_key, status, observed_at, status IN ('needs-answer','filled') OR (status = 'blocked' AND (
        reason NOT IN (${MAY_FOLLOW_SUBMIT}) OR EXISTS (SELECT 1 FROM stuck_work w WHERE w.gig_key = r.gig_key
          AND json_extract(w.checkpoint_json, '$.questionId') = r.report_id))) AS ends
      FROM apply_browser_reports r
      WHERE gig_key IS NOT NULL AND (:gigKey IS NULL OR gig_key = :gigKey)
        AND NOT EXISTS (SELECT 1 FROM applications a WHERE a.gig_key = r.gig_key)
    )
    SELECT s.gig_key, MIN(s.observed_at) AS started FROM reports s
    WHERE s.status = 'started' AND NOT EXISTS (
      SELECT 1 FROM reports e WHERE e.gig_key = s.gig_key AND e.ends AND e.observed_at >= s.observed_at)
    GROUP BY s.gig_key`).all({ gigKey: gigKey ?? null });
  return new Map(rows.map((row) => [String(row.gig_key), String(row.started)]));
}

/** Whether someone looked for proof of a send, found none, and still holds the gig. */
function cleared(db: DatabaseSync, gigKey: string, now: string): boolean {
  return db.prepare("SELECT 1 FROM stuck_work WHERE gig_key=? AND state='owner-cleared' AND lease_until>?").get(gigKey, now) !== undefined;
}

/**
 * Whether the gig may have been sent and nobody has settled it. Such a gig
 * gets no slot, so a live slot always belongs to the run that started it or
 * to one that looked first.
 */
export function unsettledStart(db: DatabaseSync, gigKey: string, now: string): boolean {
  return startedWithoutOutcome(db, gigKey).size > 0 && !cleared(db, gigKey, now);
}
