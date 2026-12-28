import type { DatabaseSync } from "node:sqlite";

// Its own module, like queue-pay.ts: gigs.ts needs it, and apply-queue.ts imports gigs.ts.

/** An evicted row may come back only when no copy is active or may already have been sent, and no application is on record. */
const MAY_COME_BACK = `gig_key = :key AND state = 'parked' AND last_status = 'skipped'
  AND NOT EXISTS (SELECT 1 FROM applications WHERE gig_key = :key)
  AND NOT EXISTS (SELECT 1 FROM application_drafts WHERE gig_key = :key AND status IN ('submitting', 'submitted'))
  AND NOT EXISTS (SELECT 1 FROM apply_queue WHERE gig_key = :key
    AND (needs_check = 1 OR state IN ('queued', 'deferred', 'running') OR last_status IN ('filled', 'submitted')))`;
const BACK = "state = 'queued', last_status = NULL, last_note = :note, not_before = NULL, updated_at = :now";

/**
 * A gig that was closed is open again (#700): puts back the queue row that
 * rescoreAndPruneApplyQueue() parked only because the gig was closed. A row
 * parked for any other reason stays parked. At most one row per gig comes
 * back, the first in drain order.
 */
export function reviveReopenedApplyItem(db: DatabaseSync, gigKey: string, now: string): void {
  db.prepare(`UPDATE apply_queue SET ${BACK}
    WHERE id = (SELECT id FROM apply_queue
      WHERE ${MAY_COME_BACK}
        AND (last_note = 'evicted before apply: gig status is "archived"' OR last_note LIKE 'evicted before apply: listing marked unavailable since %')
      ORDER BY has_draft DESC, pay_top DESC NULLS LAST, created_at ASC, id ASC LIMIT 1)`).run({ key: gigKey, now, note: "the gig is open again" });
}

/** Puts one evicted row back and notes whether it has a draft now, or returns false when that could lead to a second application. */
export function reviveEvictedRow(db: DatabaseSync, row: { id: number; gigKey: string; hasDraft: boolean }, note: string, now: string): boolean {
  return db.prepare(`UPDATE apply_queue SET ${BACK}, has_draft = :draft WHERE id = :id AND ${MAY_COME_BACK}`)
    .run({ id: row.id, key: row.gigKey, draft: row.hasDraft ? 1 : 0, note, now }).changes === 1;
}
