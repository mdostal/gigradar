// Board care store (#661): the rota's stored weekdays, each check's result,
// and the status of every fix and owner task the checks raised.
import type { SiteCheck } from "../accounts/board-care/check.js";
import type { PlannedFix } from "../accounts/board-care/fixes.js";
import type { OwnerTask } from "../accounts/board-care/owner-queue.js";
import type { RotaAssignment, StoredAssignment, Weekday } from "../accounts/board-care/rota.js";
import { getDb, withTransaction } from "./db.js";
import type { DbOption } from "./gigs.js";

/** `resolved`: a later check no longer found it (set by the store, not by hand). */
export const CARE_ITEM_STATUSES = ["open", "applied", "approved", "done", "dismissed", "resolved"] as const;
export type CareItemStatus = typeof CARE_ITEM_STATUSES[number];

/** The statuses each kind of item can be set to. */
export const CARE_STATUSES_BY_KIND: Record<"fix" | "owner", readonly CareItemStatus[]> = {
  fix: ["open", "applied", "approved", "dismissed"],
  owner: ["open", "done", "dismissed"],
};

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
 * The area whose reading can show an item gone: a sign-in from the session,
 * a setup step from the setup steps. A task the reader reported, and a new
 * feature (the watch lists only what was added, not what is still unused),
 * have none: they stay until marked.
 */
function resolvingArea(kind: "fix" | "owner", item: PlannedFix | OwnerTask): string | undefined {
  if (kind === "fix") return (item as PlannedFix).area === "features" ? undefined : (item as PlannedFix).area;
  const task = item as OwnerTask;
  return task.kind === "sign-in" ? "signed-in" : task.source === "setup" ? "setup" : undefined;
}

/**
 * Stores a check and its items. A fix in `apply` mode is still recorded
 * `open`: it becomes `applied` only when whoever applied it says so. An
 * open or approved item of this account the check no longer raised becomes
 * `resolved`, but only when the check read its area (an area left unknown
 * says nothing). A resolved item raised again opens again, and so does an
 * applied one: the board still shows the problem.
 */
export function recordCareCheck(check: SiteCheck, opts: DbOption = {}): void {
  const db = opts.db ?? getDb();
  const insertItem = db.prepare(`INSERT INTO board_care_items VALUES (?, ?, ?, ?, 'open', ?, ?)
    ON CONFLICT(id) DO UPDATE SET status = 'open', updated_at = excluded.updated_at, item = excluded.item WHERE status IN ('resolved', 'applied')`);
  const read = new Set(check.areas.filter((a) => a.status !== "unknown").map((a) => a.area as string));
  const raised = new Set([...check.fixes.map((f) => f.id), ...check.ownerTasks.map((t) => t.id)]);
  withTransaction(db, () => {
    db.prepare("INSERT INTO board_care_checks (account_id, checked_at, result) VALUES (?, ?, ?)")
      .run(check.accountId, check.checkedAt, JSON.stringify(check));
    const open = db.prepare("SELECT id, kind, item FROM board_care_items WHERE account_id = ? AND status IN ('open', 'approved')").all(check.accountId) as
      { id: string; kind: "fix" | "owner"; item: string }[];
    const resolve = db.prepare("UPDATE board_care_items SET status = 'resolved', updated_at = ? WHERE id = ?");
    for (const row of open) {
      if (raised.has(row.id)) continue;
      const area = resolvingArea(row.kind, JSON.parse(row.item) as PlannedFix | OwnerTask);
      if (area && read.has(area)) resolve.run(check.checkedAt, row.id);
    }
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

/** Returns false for an unknown id; throws for a status the item's kind cannot take (a fix is never "done"). */
export function setCareItemStatus(id: string, status: CareItemStatus, at: string, opts: DbOption = {}): boolean {
  const db = opts.db ?? getDb();
  const row = db.prepare("SELECT kind FROM board_care_items WHERE id = ?").get(id) as { kind: "fix" | "owner" } | undefined;
  if (!row) return false;
  const allowed = CARE_STATUSES_BY_KIND[row.kind];
  if (!allowed.includes(status)) throw new Error(`a board care ${row.kind === "fix" ? "fix" : "owner task"} can be set to ${allowed.join(", ")}, not "${status}"`);
  db.prepare("UPDATE board_care_items SET status = ?, updated_at = ? WHERE id = ?").run(status, at, id);
  return true;
}
