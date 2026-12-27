import type { DatabaseSync } from "node:sqlite";

// Its own module, like queue-pay.ts: gigs.ts needs it, and apply-queue.ts imports gigs.ts.

/**
 * A gig that was closed is open again (#700): puts back the queue row that
 * rescoreAndPruneApplyQueue() parked only because the gig was closed. A row
 * parked for any other reason stays parked. At most one row per gig comes
 * back, the first in drain order, and none when a copy is already active,
 * may already have been sent, or an application is on record.
 */
export function reviveReopenedApplyItem(db: DatabaseSync, gigKey: string, now: string): void {
  db.prepare(`UPDATE apply_queue SET state = 'queued', last_status = NULL, last_note = 'the gig is open again', not_before = NULL, updated_at = :now
    WHERE id = (SELECT id FROM apply_queue
      WHERE gig_key = :key AND state = 'parked' AND last_status = 'skipped'
        AND (last_note = 'evicted before apply: gig status is "archived"' OR last_note LIKE 'evicted before apply: listing marked unavailable since %')
        AND NOT EXISTS (SELECT 1 FROM applications WHERE gig_key = :key)
        AND NOT EXISTS (SELECT 1 FROM application_drafts WHERE gig_key = :key AND status IN ('submitting', 'submitted'))
        AND NOT EXISTS (SELECT 1 FROM apply_queue WHERE gig_key = :key
          AND (needs_check = 1 OR state IN ('queued', 'deferred', 'running') OR last_status IN ('filled', 'submitted')))
      ORDER BY has_draft DESC, pay_top DESC NULLS LAST, created_at ASC, id ASC LIMIT 1)`).run({ key: gigKey, now });
}
