// Stuck applications are derived from evidence, never stored as a state
// (PANT-3096). A browser lane reports `started`, `blocked` or `needs-answer`
// for a gig; an episode runs from the first of those reports after the gig's
// last terminal evidence (a recorded application or a `filled` report).
import { getDb, type DbOption } from "../store/index.js";

/**
 * When the gig's current stuck episode began: the observation time of the
 * first `started`, `blocked` or `needs-answer` report for the gig after its
 * last terminal evidence, up to `at`. Returns `at` when there is none.
 * Rows with a NULL status predate PANT-3096 and are never counted.
 */
export function episodeStartedAt(gigKey: string, at: string, opts: DbOption = {}): string {
  const db = opts.db ?? getDb();
  const row = db.prepare(`
    WITH terminal AS (
      SELECT MAX(t) AS t FROM (
        SELECT submitted_at AS t FROM applications WHERE gig_key = :gig AND submitted_at <= :at
        UNION ALL
        SELECT observed_at AS t FROM apply_browser_reports WHERE gig_key = :gig AND status = 'filled' AND observed_at <= :at
      )
    )
    SELECT MIN(r.observed_at) AS started
    FROM apply_browser_reports r, terminal
    WHERE r.gig_key = :gig
      AND r.status IN ('started', 'blocked', 'needs-answer')
      AND r.observed_at <= :at
      AND (terminal.t IS NULL OR r.observed_at > terminal.t)
  `).get({ gig: gigKey, at }) as { started: string | null } | undefined;
  return row?.started ?? at;
}
