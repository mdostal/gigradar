// Durable, severity-tiered "needs attention" issues (notifications-epic).
// The one place anything in gigradar reports something a human should see
// and act on -- not just a console.error line invisible unless someone is
// watching the terminal. See design-discussion.md in this epic's docs for
// the full rationale (the owner's own directive after the GoFractional
// Cloudflare-verification finding: "we just note it... add a notifications
// epic... a warning, then the error symbol for different levels of issues").
import crypto from "node:crypto";
import { recordNotificationEvent, type NotificationEventInput } from "./events.js";
import { sendIssueWebhook } from "./webhook.js";
import { getDb } from "../store/db.js";
import type { DbOption } from "../store/gigs.js";

export type IssueSeverity = "warning" | "error";

export interface RaiseIssueInput {
  dedupeKey?: string;
  severity: IssueSeverity;
  /** e.g. "runRadar:gofractional", "autofire-submit:braintrust:123" -- combined with `title` as the dedupe key (see raiseIssue()'s own doc comment). */
  source: string;
  title: string;
  message: string;
  context?: Record<string, unknown>;
  /**
   * What the person may be told about this issue (PANT-4782). Omitted: its
   * title, as a line of the daily summary. `false`: nothing beyond the
   * Issues page.
   */
  notify?: false | (Omit<NotificationEventInput, "key" | "issueId"> & { key?: string });
}

export interface StoredIssue {
  dedupeKey?: string;
  id: string;
  severity: IssueSeverity;
  source: string;
  title: string;
  message: string;
  context: Record<string, unknown> | null;
  raisedAt: string;
  resolvedAt: string | null;
}

interface IssueRow {
  dedupe_key: string | null;
  id: string;
  severity: string;
  source: string;
  title: string;
  message: string;
  context: string | null;
  raised_at: string;
  resolved_at: string | null;
}

function toStoredIssue(row: IssueRow): StoredIssue {
  return {
    id: row.id,
    ...(row.dedupe_key === null ? {} : { dedupeKey: row.dedupe_key }),
    severity: row.severity as IssueSeverity,
    source: row.source,
    title: row.title,
    message: row.message,
    context: row.context ? (JSON.parse(row.context) as Record<string, unknown>) : null,
    raisedAt: row.raised_at,
    resolvedAt: row.resolved_at,
  };
}

/**
 * Reports something needing attention. Dedupes on `(source, title)`
 * against currently-OPEN issues only: if an open issue already exists with
 * the same pair, this returns ITS id unchanged -- no new row, no new
 * notification event, no bump to `raised_at`. A RESOLVED issue with the
 * same pair does NOT suppress a new raise (see design-discussion.md §4) --
 * that's a fresh occurrence, not a repeat of the still-open one.
 *
 * Storing an issue interrupts nobody (PANT-4782): it records a notification
 * event, and deliver.ts decides from the person's settings what becomes of
 * it. A new `error` issue also POSTs `{title, kind}` to the optional
 * `notify.webhookUrl` (webhook.ts), even when desktop notifications are
 * disabled; it never throws and is bounded by a 5-second timeout.
 */
export async function raiseIssue(input: RaiseIssueInput, opts: DbOption & { now?: string } = {}): Promise<string> {
  const result = persistIssue(input, opts);
  await result.notification;
  return result.id;
}

// Synchronous callers (browser reporting) need the insertion result before
// returning. Webhook delivery is best effort and runs only for the winner.
export function persistIssue(input: RaiseIssueInput, opts: DbOption & { now?: string } = {}) {
  const db = opts.db ?? getDb();
  const now = opts.now ?? new Date().toISOString();
  const existing = () => (input.dedupeKey === undefined
    ? db.prepare("SELECT id FROM issues WHERE source = ? AND title = ? AND resolved_at IS NULL").get(input.source, input.title)
    : db.prepare("SELECT id FROM issues WHERE dedupe_key = ? AND resolved_at IS NULL").get(input.dedupeKey)
  ) as { id: string } | undefined;
  const open = existing();
  if (open) {
    // The issue nobody closed can still stand for a new happening (an application that was tried again and stopped again).
    if (input.notify && input.notify.again) recordIssueEvent(input, open.id, { db, now });
    return { id: open.id, inserted: false };
  }

  const id = crypto.randomUUID();
  const result = db.prepare(
    `INSERT INTO issues (dedupe_key, id, severity, source, title, message, context, raised_at, resolved_at)
     VALUES (:key, :id, :severity, :source, :title, :message, :context, :raised_at, NULL) ON CONFLICT DO NOTHING`,
  ).run({
    key: input.dedupeKey ?? null,
    id,
    severity: input.severity,
    source: input.source,
    title: input.title,
    message: input.message,
    context: input.context ? JSON.stringify(input.context) : null,
    raised_at: now,
  });

  if (!result.changes) return { id: existing()!.id, inserted: false };
  recordIssueEvent(input, id, { db, now });
  // PANT-3099: error issues also go to the optional webhook, whatever
  // GIGRADAR_DISABLE_NOTIFICATIONS says. Body is the title and kind only.
  const notification = input.severity === "error"
    ? sendIssueWebhook({ title: input.title, kind: typeof input.context?.kind === "string" ? input.context.kind : null }).catch(() => undefined)
    : Promise.resolve();

  return { id, inserted: true, notification };
}

/**
 * The same need raised again after it was resolved is not news for a week;
 * a problem may be one summary line a day.
 */
function recordIssueEvent(input: RaiseIssueInput, issueId: string, stamp: DbOption & { now: string }): void {
  if (input.notify === false) return;
  const event = input.notify ?? { kind: "problem" as const, title: input.title, body: "" };
  const key = event.key ?? ["issue", input.dedupeKey ?? input.source, input.title, ...(event.kind === "problem" ? [] : [event.body])].join("|");
  recordNotificationEvent({ repeatAfterDays: event.kind === "problem" ? 1 : 7, ...event, key, issueId }, stamp);
}

/** Marks an issue resolved. Throws if no issue exists with that id -- same "throw on missing row" convention as setDraftStatus()/setStatus(). */
export function resolveIssue(id: string, opts: DbOption & { now?: string } = {}): void {
  const db = opts.db ?? getDb();
  const now = opts.now ?? new Date().toISOString();
  const result = db.prepare(`UPDATE issues SET resolved_at = :now WHERE id = :id`).run({ now, id });
  if (Number(result.changes) === 0) {
    throw new Error(`gigradar notify: resolveIssue: no issue with id "${id}"`);
  }
}

/** Lists issues, open stuck first, then newest-raised-first. `filter.open === true` -> only unresolved; `false` -> only resolved; omitted -> both. */
export function listIssues(filter: { open?: boolean } = {}, opts: DbOption = {}): StoredIssue[] {
  const db = opts.db ?? getDb();
  const where = filter.open === true ? "WHERE resolved_at IS NULL" : filter.open === false ? "WHERE resolved_at IS NOT NULL" : "";
  const rows = db.prepare(`SELECT * FROM issues ${where} ORDER BY
    CASE WHEN resolved_at IS NULL AND json_valid(context)
      THEN CASE WHEN json_extract(context, '$.kind') = 'stuck-application' THEN 0 ELSE 1 END
      ELSE 1 END, raised_at DESC`).all() as unknown as IssueRow[];
  return rows.map(toStoredIssue);
}

/**
 * source-status-features epic, auto-resolve-stale-issues story: resolves
 * every OPEN issue whose `context.sourceId` matches `sourceId` -- called by
 * the scheduler for every source that succeeded this cycle (see
 * src/scheduler/index.ts's runCycle()), so a transient failure that
 * self-heals on a later scan stops sitting in the Issues list forever
 * waiting for a manual "mark resolved" click. Live-verified this story:
 * builtin/linkedin/fractionaljobs/fractionus/braintrust had all
 * successfully re-fetched days after their "Source fetch failed" issue was
 * raised, with nothing to ever clear it.
 *
 * A no-op (never throws) when there's nothing open for this source --
 * every scan cycle calls this for every successful source, so "nothing to
 * resolve" is the common case, not an error.
 */
export function resolveIssuesForSource(sourceId: string, opts: DbOption & { now?: string } = {}): number {
  const open = listIssues({ open: true }, opts);
  let resolvedCount = 0;
  for (const issue of open) {
    if (issue.context?.sourceId !== sourceId) continue;
    // A scan that works says nothing about the board's status sync.
    if (issue.context.channel !== undefined && issue.context.channel !== "scan") continue;
    resolveIssue(issue.id, opts);
    resolvedCount++;
  }
  return resolvedCount;
}
