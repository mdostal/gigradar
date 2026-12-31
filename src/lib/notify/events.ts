// The record of what the person may be told about (PANT-4782). Recording an
// event never interrupts anybody; deliver.ts is the only code that does.
import { getDb } from "../store/db.js";
import type { DbOption } from "../store/gigs.js";
import { KIND_INFO, plainText, type NotificationKind } from "./policy.js";

export interface NotificationEventInput {
  /** One happening has one key. It is told once, however often it is recorded. */
  key: string;
  kind: NotificationKind;
  /** What happened. */
  title: string;
  /** Why it matters. */
  body: string;
  /** Short name used when several are told together. Defaults to the title. */
  subject?: string;
  /** Dashboard path the one action opens, and the action's label. Default to the kind's own. */
  page?: string;
  action?: string;
  issueId?: string;
  threadId?: number;
  expiresAt?: string;
  /** Let the same key be told again once this many days have passed. */
  repeatAfterDays?: number;
  /** Once its issue is resolved, the next one is news at once (a new question on the same application). */
  againAfterResolved?: boolean;
}

export type EventOutcome = "pending" | "popup" | "summary" | "off" | "dropped";

export interface NotificationEvent {
  id: number;
  kind: NotificationKind;
  title: string;
  body: string;
  subject: string;
  page: string;
  action: string;
  createdAt: string;
  outcome: EventOutcome;
  /** Why an event meant as a popup went to the summary instead. */
  reason: string | null;
}

export interface EventRow {
  id: number; event_key: string; kind: string; title: string; body: string; subject: string; page: string; action: string;
  issue_id: string | null; thread_id: number | null; created_at: string; expires_at: string | null;
  outcome: EventOutcome; reason: string | null; decided_at: string | null; popup_id: string | null; summarized_at: string | null;
}

export type Stamp = DbOption & { now?: string };

/**
 * Records an event. Returns false when this happening was already recorded.
 * It is recorded again when `repeatAfterDays` have passed; when the issue it
 * was about is resolved and the person was never told; and, with
 * `againAfterResolved`, when that issue is resolved at all.
 */
export function recordNotificationEvent(input: NotificationEventInput, opts: Stamp = {}): boolean {
  const db = opts.db ?? getDb();
  const now = opts.now ?? new Date().toISOString();
  const again = input.repeatAfterDays === undefined ? null : new Date(Date.parse(now) - input.repeatAfterDays * 86_400_000).toISOString();
  const result = db.prepare(`
    INSERT INTO notification_events (event_key, kind, title, body, subject, page, action, issue_id, thread_id, created_at, expires_at)
    VALUES (:key, :kind, :title, :body, :subject, :page, :action, :issue, :thread, :now, :expires)
    ON CONFLICT (event_key) DO UPDATE SET
      kind = excluded.kind, title = excluded.title, body = excluded.body, subject = excluded.subject, page = excluded.page,
      action = excluded.action, issue_id = excluded.issue_id, thread_id = excluded.thread_id, created_at = excluded.created_at,
      expires_at = excluded.expires_at, outcome = 'pending', reason = NULL, decided_at = NULL, popup_id = NULL, summarized_at = NULL
    WHERE (:again IS NOT NULL AND notification_events.created_at <= :again)
      OR (:issue IS NOT NULL
        AND EXISTS (SELECT 1 FROM issues WHERE issues.id = notification_events.issue_id AND issues.resolved_at IS NOT NULL)
        AND (:afterResolved = 1 OR notification_events.outcome IN ('pending', 'dropped')
          OR (notification_events.outcome = 'summary' AND notification_events.summarized_at IS NULL)))
  `).run({
    key: input.key, kind: input.kind, title: plainText(input.title), body: plainText(input.body),
    subject: plainText(input.subject ?? input.title), page: input.page ?? KIND_INFO[input.kind].page,
    action: input.action ?? KIND_INFO[input.kind].action, issue: input.issueId ?? null, thread: input.threadId ?? null,
    now, expires: input.expiresAt ?? null, again, afterResolved: input.againAfterResolved ? 1 : 0,
  });
  return Number(result.changes) > 0;
}

/** What was recorded lately and what became of it, newest first. */
export function listNotificationEvents(opts: DbOption & { limit?: number } = {}): NotificationEvent[] {
  const db = opts.db ?? getDb();
  const rows = db.prepare(`SELECT * FROM notification_events WHERE outcome <> 'dropped' ORDER BY created_at DESC, id DESC LIMIT ?`)
    .all(opts.limit ?? 50) as unknown as EventRow[];
  return rows.map((row) => ({
    id: row.id, kind: row.kind as NotificationKind, title: row.title, body: row.body, subject: row.subject, page: row.page,
    action: row.action, createdAt: row.created_at, outcome: row.outcome, reason: row.reason,
  }));
}
