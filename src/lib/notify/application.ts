// Wording for "this application is stopped until you act" (PANT-4782). The
// apply loop, the stuck sweep and the submit runner can all notice the same
// stop; they share one key, so the person hears about each stop once, and
// about the next one when the application was tried again and stopped again.
import { getDb } from "../store/db.js";
import type { DbOption } from "../store/gigs.js";
import type { RaiseIssueInput } from "./issues.js";
import { plainText } from "./policy.js";

/** "Role at Company", or a neutral phrase. Never the gig key. */
export function applicationName(gig: { role?: string | null; company?: string | null } | undefined): string {
  return gig?.role ? `${gig.role}${gig.company ? ` at ${gig.company}` : ""}` : "One of your applications";
}

export function applicationNameFor(gigKey: string, opts: DbOption = {}): string {
  const row = (opts.db ?? getDb()).prepare("SELECT title AS role, company FROM gigs WHERE key = ?").get(gigKey) as
    { role: string | null; company: string | null } | undefined;
  return applicationName(row);
}

type Notice = Exclude<RaiseIssueInput["notify"], false | undefined>;

/**
 * Whether an application stopped anew since the person was last told about
 * it: it was tried again, or an agent met a blocker that says something else
 * or came after the person had acted. Resolving the issue alone changes
 * nothing about the application, so it is no new stop.
 */
function stoppedAgain(key: string, gigKey: string, body: string, opts: DbOption & { stoppingNow?: boolean }): boolean {
  const db = opts.db ?? getDb();
  const told = db.prepare("SELECT created_at, body FROM notification_events WHERE event_key = ?").get(key) as { created_at: string; body: string } | undefined;
  if (!told) return false;
  // An agent's own report also writes an attempt; the reports below cover it. Only a report reopens work as 'system'.
  return db.prepare(`
    SELECT 1 WHERE EXISTS (
      SELECT 1 FROM apply_attempts WHERE gig_key = :gig AND julianday(started_at) > julianday(:told)
        AND lane IS NOT 'browser-agent'
        AND (:stopping = 1 OR (finished_at IS NOT NULL AND status IN ('needs-answer', 'needs-human', 'blocked')))
    ) OR EXISTS (
      SELECT 1 FROM stuck_work WHERE gig_key = :gig AND state = 'reopened' AND actor = 'system' AND julianday(updated_at) > julianday(:told)
    ) OR EXISTS (
      SELECT 1 FROM apply_browser_reports r WHERE r.gig_key = :gig AND r.status IN ('blocked', 'needs-answer') AND julianday(r.observed_at) > julianday(:told)
        AND (:differs = 1 OR EXISTS (SELECT 1 FROM needs_answer a JOIN needs_answer_gigs g ON g.needs_answer_id = a.id
          WHERE g.gig_key = :gig AND julianday(a.answered_at) BETWEEN julianday(:told) AND julianday(r.observed_at)))
    )`).get({ gig: gigKey, told: told.created_at, stopping: opts.stoppingNow ? 1 : 0, differs: told.body === plainText(body) ? 0 : 1 }) !== undefined;
}

/** `stoppingNow`: the caller is the attempt that stops, so that attempt still counts as running. */
export function needsAnswerNotice(
  gigKey: string, name: string, body: string, opts: DbOption & { stoppingNow?: boolean } = {},
): Notice {
  const key = `application:${gigKey}`;
  return { ...applicationNotice(key, name, body), again: stoppedAgain(key, gigKey, body, opts) };
}

/** It was sent but not recorded: told whatever stopped before it. Reads nothing, for the database may be what failed. */
export function sentUnrecordedNotice(gigKey: string, name: string): Notice {
  return applicationNotice(`application-sent:${gigKey}`, name, "It was sent, but gigradar could not record that. Mark it as sent.");
}

function applicationNotice(key: string, name: string, body: string): Notice {
  return { key, kind: "needs-answer", subject: name, repeatAfterDays: 1, title: `Your application needs you: ${name}`, body, page: "/apply", action: "Finish it" };
}
