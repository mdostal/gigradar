// Board care store (#661): the rota's stored weekdays, each check's result,
// and the status of every fix and owner task the checks raised.
import type { SiteCheck } from "../accounts/board-care/check.js";
import type { PlannedFix } from "../accounts/board-care/fixes.js";
import type { OwnerTask } from "../accounts/board-care/owner-queue.js";
import type { RotaAssignment, StoredAssignment, Weekday } from "../accounts/board-care/rota.js";
import { getDb, withTransaction } from "./db.js";
import type { DbOption } from "./gigs.js";

export const CARE_ITEM_STATUSES = ["open", "applied", "approved", "done", "dismissed"] as const;
export type CareItemStatus = typeof CARE_ITEM_STATUSES[number];

export type CareItem =
  | { kind: "fix"; status: CareItemStatus; createdAt: string; updatedAt: string; item: PlannedFix }
  | { kind: "owner"; status: CareItemStatus; createdAt: string; updatedAt: string; item: OwnerTask };

export function readRotaAssignments(opts: DbOption = {}): Map<string, StoredAssignment> {
  const rows = (opts.db ?? getDb()).prepare("SELECT account_id, weekday, assigned_at FROM board_care_rota").all() as
    { account_id: string; weekday: Weekday; assigned_at: string }[];
  return new Map(rows.map((r) => [r.account_id, { day: r.weekday, assignedAt: r.assigned_at }]));
}

/** Stores the planned days of new and moved accounts; an owner's day is stored too, so unpinning keeps it. */
export function saveRotaAssignments(assignments: readonly RotaAssignment[], opts: DbOption = {}): void {
  const db = opts.db ?? getDb();
  const upsert = db.prepare(`INSERT INTO board_care_rota VALUES (?, ?, ?)
    ON CONFLICT(account_id) DO UPDATE SET weekday = excluded.weekday`);
  withTransaction(db, () => {
    for (const a of assignments) upsert.run(a.accountId, a.day, a.assignedAt);
  });
}

/** Last check per account (ISO). */
export function lastCareChecks(opts: DbOption = {}): Map<string, string> {
  const rows = (opts.db ?? getDb()).prepare(
    "SELECT account_id, MAX(checked_at) AS at FROM board_care_checks GROUP BY account_id").all() as { account_id: string; at: string }[];
  return new Map(rows.map((r) => [r.account_id, r.at]));
}

/**
 * Stores a check and its items. A fix in `apply` mode is still recorded
 * `open`: it becomes `applied` only when whoever applied it says so.
 */
export function recordCareCheck(check: SiteCheck, opts: DbOption = {}): void {
  const db = opts.db ?? getDb();
  const insertItem = db.prepare("INSERT OR IGNORE INTO board_care_items VALUES (?, ?, ?, ?, 'open', ?, ?)");
  withTransaction(db, () => {
    db.prepare("INSERT INTO board_care_checks (account_id, checked_at, result) VALUES (?, ?, ?)")
      .run(check.accountId, check.checkedAt, JSON.stringify(check));
    for (const fix of check.fixes) insertItem.run(fix.id, fix.accountId, "fix", check.checkedAt, check.checkedAt, JSON.stringify(fix));
    for (const task of check.ownerTasks) insertItem.run(task.id, task.accountId, "owner", check.checkedAt, check.checkedAt, JSON.stringify(task));
  });
}

export function latestCareChecks(opts: DbOption = {}): SiteCheck[] {
  const rows = (opts.db ?? getDb()).prepare(`
    SELECT result FROM (
      SELECT result, ROW_NUMBER() OVER (PARTITION BY account_id ORDER BY checked_at DESC, id DESC) AS recency
      FROM board_care_checks
    ) WHERE recency = 1`).all() as { result: string }[];
  return rows.map((r) => JSON.parse(r.result) as SiteCheck);
}

export function listCareItems(filter: { status?: CareItemStatus; updatedSince?: string } = {}, opts: DbOption = {}): CareItem[] {
  const rows = (opts.db ?? getDb()).prepare(`
    SELECT kind, status, created_at, updated_at, item FROM board_care_items
    WHERE (? IS NULL OR status = ?) AND (? IS NULL OR updated_at >= ?)
    ORDER BY created_at, id`).all(filter.status ?? null, filter.status ?? null, filter.updatedSince ?? null, filter.updatedSince ?? null) as
    { kind: "fix" | "owner"; status: CareItemStatus; created_at: string; updated_at: string; item: string }[];
  return rows.map((r) => ({ kind: r.kind, status: r.status, createdAt: r.created_at, updatedAt: r.updated_at, item: JSON.parse(r.item) }) as CareItem);
}

/** Returns false for an unknown id. */
export function setCareItemStatus(id: string, status: CareItemStatus, at: string, opts: DbOption = {}): boolean {
  const result = (opts.db ?? getDb()).prepare("UPDATE board_care_items SET status = ?, updated_at = ? WHERE id = ?").run(status, at, id);
  return Number(result.changes) > 0;
}
