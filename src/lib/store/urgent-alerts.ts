/**
 * The log of urgent-text decisions (PANT-4904): every one, sent or not, and
 * why. The rules live in src/lib/urgent/; this file only stores and reads.
 */
import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import { getDb } from "./db.js";

interface DbOption {
  db?: DatabaseSync;
}

export type UrgentAlertStatus = "pending" | "sent" | "skipped" | "cancelled";

export interface UrgentAlert {
  id: number;
  dedupeKey: string | null;
  kind: string | null;
  /** `cardea`, `account` or `run`. */
  source: string;
  /** The Cardea event id, the account id or the run's reference. */
  sourceRef: string;
  status: UrgentAlertStatus;
  reason: string;
  text: string | null;
  gigKey: string | null;
  sourceUrl: string | null;
  notBefore: string | null;
  attempts: number;
  lastError: string | null;
  decidedAt: string;
  sentAt: string | null;
}

export type NewUrgentAlert = Pick<UrgentAlert, "dedupeKey" | "kind" | "source" | "sourceRef" | "status" | "reason" | "text" | "gigKey" | "sourceUrl" | "notBefore" | "decidedAt">;

type Row = Record<string, string | number | null>;

function toAlert(row: Row): UrgentAlert {
  return {
    id: Number(row.id),
    dedupeKey: row.dedupe_key as string | null,
    kind: row.kind as string | null,
    source: String(row.source),
    sourceRef: String(row.source_ref),
    status: row.status as UrgentAlertStatus,
    reason: String(row.reason),
    text: row.text as string | null,
    gigKey: row.gig_key as string | null,
    sourceUrl: row.source_url as string | null,
    notBefore: row.not_before as string | null,
    attempts: Number(row.attempts),
    lastError: row.last_error as string | null,
    decidedAt: String(row.decided_at),
    sentAt: row.sent_at as string | null,
  };
}

/** The alert that already holds this event's one text (pending or sent). */
export function findLiveUrgentAlert(dedupeKey: string, opts: DbOption = {}): UrgentAlert | undefined {
  const row = (opts.db ?? getDb()).prepare("SELECT * FROM urgent_alerts WHERE dedupe_key = ? AND status IN ('pending', 'sent')").get(dedupeKey) as Row | undefined;
  return row && toAlert(row);
}

export function insertUrgentAlert(alert: NewUrgentAlert, opts: DbOption = {}): UrgentAlert {
  return toAlert((opts.db ?? getDb()).prepare(`INSERT INTO urgent_alerts
      (dedupe_key, kind, source, source_ref, status, reason, text, gig_key, source_url, not_before, decided_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING *`).get(
    alert.dedupeKey, alert.kind, alert.source, alert.sourceRef, alert.status, alert.reason, alert.text, alert.gigKey, alert.sourceUrl, alert.notBefore, alert.decidedAt,
  ) as Row);
}

export function getUrgentAlert(id: number, opts: DbOption = {}): UrgentAlert | undefined {
  const row = (opts.db ?? getDb()).prepare("SELECT * FROM urgent_alerts WHERE id = ?").get(id) as Row | undefined;
  return row && toAlert(row);
}

/** Newest first. */
export function listUrgentAlerts(filter: { status?: UrgentAlertStatus; source?: string; sourceRef?: string; limit?: number } = {}, opts: DbOption = {}): UrgentAlert[] {
  const where: string[] = [];
  const args: SQLInputValue[] = [];
  if (filter.status) { where.push("status = ?"); args.push(filter.status); }
  if (filter.source) { where.push("source = ?"); args.push(filter.source); }
  if (filter.sourceRef) { where.push("source_ref = ?"); args.push(filter.sourceRef); }
  args.push(filter.limit ?? 200);
  return ((opts.db ?? getDb()).prepare(`SELECT * FROM urgent_alerts ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY id DESC LIMIT ?`)
    .all(...args) as Row[]).map(toAlert);
}

/** Pending alerts whose time has come, oldest first. */
export function dueUrgentAlerts(now: string, opts: DbOption = {}): UrgentAlert[] {
  return ((opts.db ?? getDb()).prepare("SELECT * FROM urgent_alerts WHERE status = 'pending' AND (not_before IS NULL OR not_before <= ?) ORDER BY id")
    .all(now) as Row[]).map(toAlert);
}

/** Marks a pending alert sent; false when it was no longer pending (sent once only). */
export function markUrgentAlertSent(id: number, at: string, opts: DbOption = {}): boolean {
  return Number((opts.db ?? getDb()).prepare("UPDATE urgent_alerts SET status = 'sent', sent_at = ?, attempts = attempts + 1, last_error = NULL WHERE id = ? AND status = 'pending'")
    .run(at, id).changes) === 1;
}

/** A failed try: the alert stays pending. */
export function markUrgentAlertFailed(id: number, error: string, opts: DbOption = {}): void {
  (opts.db ?? getDb()).prepare("UPDATE urgent_alerts SET attempts = attempts + 1, last_error = ? WHERE id = ? AND status = 'pending'").run(error.slice(0, 500), id);
}

/** Moves a pending alert's time on (the owner's hours). */
export function holdUrgentAlert(id: number, notBefore: string, opts: DbOption = {}): void {
  (opts.db ?? getDb()).prepare("UPDATE urgent_alerts SET not_before = ? WHERE id = ? AND status = 'pending'").run(notBefore, id);
}

/** Cancels a pending alert (the block cleared before the owner had to be told). */
export function cancelUrgentAlert(id: number, reason: string, opts: DbOption = {}): boolean {
  return Number((opts.db ?? getDb()).prepare("UPDATE urgent_alerts SET status = 'cancelled', reason = ? WHERE id = ? AND status = 'pending'").run(reason, id).changes) === 1;
}
