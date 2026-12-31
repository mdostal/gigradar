// A source that fails now and then is not news (PANT-4782). Each attempt is
// reported here; a success forgets the outage. The person is told once, when
// it has lasted, and never again until the source has worked.
import { platformLabel } from "../metrics/platform-label.js";
import { getDb, withTransaction } from "../store/db.js";
import { listIssues, persistIssue, resolveIssue } from "./issues.js";
import type { Stamp } from "./events.js";
import type { NotificationSettings } from "./policy.js";

export type OutageChannel = "scan" | "tracker" | "mailbox";

/** A sign-in page can be a passing check. Two in a row, this far apart, are not. */
const SIGN_IN_RETRY_MS = 30 * 60_000;
const HOUR = 3_600_000;

interface OutageRow {
  source_id: string; channel: OutageChannel; failing_since: string; last_failed_at: string; failures: number;
  signin_since: string | null; signin_failures: number; told_at: string | null;
}

/** A busy database must not turn a working source into a failed one, or stop a scan. */
function bestEffort(write: () => void): void {
  try { write(); } catch (error) {
    console.warn("gigradar: could not record whether a source worked:", error instanceof Error ? error.message : error);
  }
}

/** This and the two below never throw. */
export function recordSourceFailure(
  failure: { sourceId: string; channel: OutageChannel; needsSignIn?: boolean },
  opts: Stamp = {},
): void {
  bestEffort(() => writeFailure(failure, opts));
}

function writeFailure(failure: Parameters<typeof recordSourceFailure>[0], opts: Stamp): void {
  const db = opts.db ?? getDb();
  const now = opts.now ?? new Date().toISOString();
  const signIn = failure.needsSignIn ? 1 : 0;
  db.prepare(`
    INSERT INTO source_outages (source_id, channel, failing_since, last_failed_at, failures, signin_since, signin_failures)
    VALUES (:id, :channel, :now, :now, 1, CASE WHEN :signIn = 1 THEN :now END, :signIn)
    ON CONFLICT (source_id, channel) DO UPDATE SET
      last_failed_at = :now, failures = failures + 1,
      signin_since = CASE WHEN :signIn = 1 THEN COALESCE(signin_since, :now) END,
      signin_failures = CASE WHEN :signIn = 1 THEN signin_failures + 1 ELSE 0 END
  `).run({ id: failure.sourceId, channel: failure.channel, now, signIn });
}

/** The source worked: the outage is over, and what was said about it is resolved. */
export function recordSourceSuccess(sourceId: string, channel: OutageChannel, opts: Stamp = {}): void {
  bestEffort(() => writeSuccess(sourceId, channel, opts));
}

function writeSuccess(sourceId: string, channel: OutageChannel, opts: Stamp): void {
  const db = opts.db ?? getDb();
  const ended = db.prepare("DELETE FROM source_outages WHERE source_id = ? AND channel = ?").run(sourceId, channel);
  if (!Number(ended.changes)) return;
  for (const issue of listIssues({ open: true }, { db })) {
    if (issue.source === issueSource(sourceId, channel)) resolveIssue(issue.id, { db, now: opts.now });
  }
}

/** The saved session was just seen working, so earlier sign-in pages were not a sign-out. */
export function recordSessionWorking(sourceId: string, opts: Stamp = {}): void {
  bestEffort(() => {
    (opts.db ?? getDb()).prepare("UPDATE source_outages SET signin_since = NULL, signin_failures = 0 WHERE source_id = ?").run(sourceId);
  });
}

const issueSource = (sourceId: string, channel: OutageChannel) => `outage:${channel}:${sourceId}`;

/** A name the person knows, never an internal id. */
export function sourceDisplayName(sourceId: string, channel: OutageChannel): string {
  if (channel === "mailbox") return "One of your mailboxes";
  const label = platformLabel(sourceId);
  return label === sourceId ? "One of your sources" : label;
}

function span(hours: number): string {
  if (hours < 48) return hours < 2 ? "over an hour" : `${Math.floor(hours)} hours`;
  return `${Math.floor(hours / 24)} days`;
}

/**
 * Raises one issue, with its notification, for each outage that has become
 * news. `isActive` leaves out sources the person has since turned off.
 */
export function reportLastingOutages(
  settings: Pick<NotificationSettings, "sourceDownAfterHours">,
  isActive: (sourceId: string, channel: OutageChannel) => boolean,
  opts: Stamp = {},
): void {
  const db = opts.db ?? getDb();
  const now = opts.now ?? new Date().toISOString();
  const nowMs = Date.parse(now);
  const rows = db.prepare("SELECT * FROM source_outages ORDER BY failing_since").all() as unknown as OutageRow[];
  // One board can fail in its scan and its status sync; that is one message.
  const told = new Set(rows.filter((row) => row.told_at).map((row) => row.source_id));
  for (const row of rows) {
    if (told.has(row.source_id) || !isActive(row.source_id, row.channel)) continue;
    const signedOut = row.signin_failures >= 2 && row.signin_since !== null
      && Date.parse(row.last_failed_at) - Date.parse(row.signin_since) >= SIGN_IN_RETRY_MS;
    const hours = (nowMs - Date.parse(row.failing_since)) / HOUR;
    // A computer that slept for a week has an old failure, not a long outage.
    const lasting = row.failures >= 2 && hours >= settings.sourceDownAfterHours
      && nowMs - Date.parse(row.last_failed_at) <= Math.max(settings.sourceDownAfterHours, 26) * HOUR;
    if (!signedOut && !lasting) continue;
    told.add(row.source_id);
    const name = sourceDisplayName(row.source_id, row.channel);
    const page = `/issues?source=${encodeURIComponent(row.source_id)}&channel=${row.channel}`;
    const missing = row.channel === "scan" ? "New gigs there are being missed."
      : row.channel === "tracker" ? "Changes to your applications there are not seen." : "Replies sent there are not seen.";
    const title = signedOut ? `${name} signed you out` : `${name} has not worked for ${span(hours)}`;
    withTransaction(db, () => {
      db.prepare("UPDATE source_outages SET told_at = ? WHERE source_id = ? AND channel = ?").run(now, row.source_id, row.channel);
      persistIssue({
        severity: "error", source: issueSource(row.source_id, row.channel), title,
        message: `${missing} gigradar tried ${row.failures} times and keeps trying.`,
        context: { sourceId: row.source_id, channel: row.channel, kind: signedOut ? "signed-out" : "source-down" },
        notify: {
          kind: signedOut ? "signed-out" : "source-down", subject: name, page,
          title, body: `${missing} ${signedOut ? "Sign in again to get them back." : "Retries have not helped."}`,
          action: signedOut ? "Sign in" : "Fix it",
          key: `outage:${row.channel}:${row.source_id}:${row.failing_since}`,
        },
      }, { db, now });
    });
  }
}
