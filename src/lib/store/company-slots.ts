// Persistence for best-fit role locking (#434): company_role_locks
// (schema.ts) and the apply_queue rows it holds back. Which roles get a slot
// is policy and lives in src/lib/apply/company-slots.ts.
import type { DatabaseSync } from "node:sqlite";
import { canonicalCompanyKey } from "../apply/dedupe.js";
import { raiseIssue } from "../notify/issues.js";
import { recordHoldEvent } from "./apply-hold-events.js";
import { hasTable } from "./company-occupancy.js";
import { getDb } from "./db.js";
import type { DbOption } from "./gigs.js";

export type SlotState = "locked" | "waitlisted" | "released";
export type LockSource = "auto" | "manual";
export const SLOT_QUEUE_STATUSES = ["company-slot-waitlisted", "company-slot-holdback"] as const;

export interface CompanyRoleLock {
  gigKey: string;
  companyKey: string;
  slotState: SlotState;
  lockSource: LockSource;
  slotRank: number;
  fitScore: number;
  holdbackUntil: string | null;
  rationale: string | null;
  updatedAt: string;
}

/** A role that may compete for one of its employer's slots. */
export interface SlotCandidateRow {
  key: string;
  company: string;
  title: string;
  tier: string | null;
  matchScore: number | null;
  rankBucket: string | null;
  firstSeen: string;
  levelId: string | null;
  queued: boolean;
}

function toLock(row: Record<string, unknown>, opts: DbOption): CompanyRoleLock | undefined {
  if (!["locked", "released", "waitlisted"].includes(String(row.slot_state))
    || !["manual", "auto"].includes(String(row.lock_source)) || Number(row.slot_rank) < 0
    || !Number.isFinite(row.fit_score) || (row.holdback_until != null && !Number.isFinite(Date.parse(String(row.holdback_until))))) {
    void raiseIssue({ severity: "warning", source: "company-slots:" + row.gig_key, title: "Malformed company lock",
      message: "Review this role and lock it again if needed." }, opts).catch(() => console.warn("Unable to report malformed lock"));
    return;
  }
  return {
    gigKey: String(row.gig_key), companyKey: String(row.company_key), slotState: row.slot_state as SlotState,
    lockSource: row.lock_source as LockSource, slotRank: Number(row.slot_rank), fitScore: Number(row.fit_score),
    holdbackUntil: row.holdback_until == null ? null : String(row.holdback_until),
    rationale: row.rationale == null ? null : String(row.rationale), updatedAt: String(row.updated_at),
  };
}

export function listCompanyRoleLocks(companyKey: string, opts: DbOption = {}): CompanyRoleLock[] {
  return (opts.db ?? getDb()).prepare("SELECT * FROM company_role_locks WHERE company_key = ? ORDER BY slot_rank, gig_key")
    .all(companyKey).map(row => toLock(row, opts)).filter(lock => lock !== undefined);
}

/** Every lock row still in the running (locked or waitlisted), across employers. */
export function listActiveCompanyRoleLocks(opts: DbOption = {}): CompanyRoleLock[] {
  return (opts.db ?? getDb()).prepare("SELECT * FROM company_role_locks WHERE slot_state <> 'released' ORDER BY company_key, slot_rank")
    .all().map(row => toLock(row, opts)).filter(lock => lock !== undefined);
}

export function getCompanyRoleLock(gigKey: string, opts: DbOption = {}): CompanyRoleLock | undefined {
  const row = (opts.db ?? getDb()).prepare("SELECT * FROM company_role_locks WHERE gig_key = ?").get(gigKey);
  return row ? toLock(row, opts) : undefined;
}

/**
 * Roles that may compete for an employer's slots, grouped by canonical
 * employer key: open (`new`, still listed) and not red-tier, or already on
 * the apply queue waiting; never one with an application or one being
 * applied to right now. `companyKeys` limits the result.
 */
export function listSlotCandidates(opts: DbOption & { companyKeys?: ReadonlySet<string> } = {}): Map<string, SlotCandidateRow[]> {
  const db = opts.db ?? getDb();
  const rows = db.prepare(
    `SELECT g.key, g.company, g.title, g.tier, g.match_score, g.rank_bucket, g.first_seen, g.priority_level,
       EXISTS (SELECT 1 FROM apply_queue q WHERE q.gig_key = g.key AND q.state IN ('queued', 'deferred')) AS queued
     FROM gigs g
     WHERE g.status = 'new' AND g.unavailable_since IS NULL
       AND NOT EXISTS (SELECT 1 FROM applications a WHERE a.gig_key = g.key)
       AND NOT EXISTS (SELECT 1 FROM apply_queue r WHERE r.gig_key = g.key AND (r.state = 'running' OR r.needs_check = 1 OR (r.state = 'done' AND r.last_status IS 'submitted')))`,
  ).all();
  const byCompany = new Map<string, SlotCandidateRow[]>();
  for (const row of rows) {
    const queued = Number(row.queued) === 1;
    if (!queued && row.tier === "red") continue;
    const companyKey = canonicalCompanyKey(String(row.company ?? ""));
    if (opts.companyKeys && !opts.companyKeys.has(companyKey)) continue;
    const list = byCompany.get(companyKey) ?? [];
    list.push({
      key: String(row.key), company: String(row.company ?? ""), title: String(row.title),
      tier: row.tier == null ? null : String(row.tier), matchScore: row.match_score == null ? null : Number(row.match_score),
      levelId: row.priority_level == null ? null : String(row.priority_level),
      rankBucket: row.rank_bucket == null ? null : String(row.rank_bucket), firstSeen: String(row.first_seen), queued,
    });
    byCompany.set(companyKey, list);
  }
  return byCompany;
}

/**
 * Roles at one employer being applied to right now (a running attempt, or
 * one awaiting a check) with no application recorded yet. They are not
 * candidates, since the cap already counts them as reserved, but they keep
 * their lock row and may go on spending the slot they were claimed with.
 */
export function listInFlightSlotKeys(companyKey: string, opts: DbOption = {}): string[] {
  return (opts.db ?? getDb()).prepare(
    `SELECT DISTINCT g.key, g.company FROM gigs g JOIN apply_queue r ON r.gig_key = g.key
     WHERE (r.state = 'running' OR r.needs_check = 1) AND g.company IS NOT NULL
       AND NOT EXISTS (SELECT 1 FROM applications a WHERE a.gig_key = g.key)`,
  ).all().filter((row) => canonicalCompanyKey(String(row.company ?? "")) === companyKey).map((row) => String(row.key));
}

/** Count distinct open gigs, including work already in progress. */
export function countOpenApplications(companyKey: string, opts: DbOption & {
  since?: string; now?: string; pending?: string[];
} = {}): number {
  const db = opts.db ?? getDb();
  const keys = new Set(opts.pending);
  const rows = db.prepare(`SELECT g.key,g.company FROM gigs g JOIN applications a ON a.gig_key=g.key
    WHERE a.stage IN ('applied','screen','interview') AND a.submitted_at > ? AND a.submitted_at <= ?`)
    .all(opts.since ?? "", opts.now ?? new Date().toISOString());
  for (const row of rows) {
    if (canonicalCompanyKey(String(row.company ?? "")) === companyKey) keys.add(String(row.key));
  }
  return keys.size;
}

export function recordEmployerHold(db: DatabaseSync, employerKey: string, gigKey: string, at: string,
  limitType: "employer-cap" | "employer-open-at-once" | "employer-sibling", detail: string) {
  if (!hasTable(db, "apply_hold_events")) return;
  recordHoldEvent({ employerKey, gigKey, at, limitType, detail, reasonCode: limitType,
    clock: "utc-day", windowStart: at.slice(0, 10) }, { db });
}

/** Every employer key with a lock row, for a rebalance that must also release employers with no candidates left. */
export function listLockedCompanyKeys(opts: DbOption = {}): string[] {
  return (opts.db ?? getDb()).prepare("SELECT DISTINCT company_key FROM company_role_locks WHERE slot_state <> 'released'")
    .all().map((row) => String(row.company_key));
}

export function writeCompanyRoleLock(db: DatabaseSync, lock: Omit<CompanyRoleLock, "updatedAt">, now: string) {
  db.prepare(
    `INSERT INTO company_role_locks (gig_key, company_key, slot_state, lock_source, slot_rank, fit_score, holdback_until, rationale, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(gig_key) DO UPDATE SET
       company_key = excluded.company_key, slot_state = excluded.slot_state, lock_source = excluded.lock_source,
       slot_rank = excluded.slot_rank, fit_score = excluded.fit_score, holdback_until = excluded.holdback_until,
       rationale = excluded.rationale, updated_at = excluded.updated_at`,
  ).run(lock.gigKey, lock.companyKey, lock.slotState, lock.lockSource, lock.slotRank, lock.fitScore,
    lock.holdbackUntil, lock.rationale, now);
}

/**
 * Releases one employer's rows for roles no longer in `keep`. Manual pins are
 * released too: the role left the running. Callers keep in-flight roles.
 */
export function releaseCompanyRoleLocks(db: DatabaseSync, companyKey: string, keep: ReadonlySet<string>, now: string) {
  const stmt = db.prepare("UPDATE company_role_locks SET slot_state = 'released', holdback_until = NULL, updated_at = ? WHERE gig_key = ?");
  for (const lock of listCompanyRoleLocks(companyKey, { db })) {
    if (lock.slotState !== "released" && !keep.has(lock.gigKey)) stmt.run(now, lock.gigKey);
  }
}

/** Drops an employer's auto rows (it is no longer budgeted); manual pins stay for when it is again. */
export function clearAutoCompanyRoleLocks(db: DatabaseSync, companyKey: string) {
  db.prepare("DELETE FROM company_role_locks WHERE company_key = ? AND lock_source = 'auto'").run(companyKey);
}

/**
 * Mirrors a role's slot on its idle queue rows: waitlisted rows are
 * deferred with no date, rows in holdback are deferred until it ends, and
 * rows this file deferred go back to `queued` once their role may go.
 * Rows held for another reason (a company hold, a rate limit) are left
 * alone; the claim checks the slot either way.
 */
export function syncQueueForSlot(db: DatabaseSync, gigKey: string, slot: { state: SlotState; holdbackUntil: string | null } | null, now: string) {
  const ours = "(last_status IS NULL OR last_status IN ('company-slot-waitlisted', 'company-slot-holdback'))";
  const where = `gig_key = ? AND state IN ('queued', 'deferred') AND needs_check = 0 AND ${ours}`;
  if (slot?.state === "waitlisted") {
    db.prepare(`UPDATE apply_queue SET state = 'deferred', not_before = NULL, last_status = 'company-slot-waitlisted', updated_at = ?
      WHERE ${where} AND last_status IS NOT 'company-slot-waitlisted'`).run(now, gigKey);
  } else if (slot?.state === "locked" && slot.holdbackUntil && slot.holdbackUntil > now) {
    db.prepare(`UPDATE apply_queue SET state = 'deferred', not_before = ?, last_status = 'company-slot-holdback', updated_at = ?
      WHERE ${where} AND NOT (last_status IS 'company-slot-holdback' AND not_before IS ?)`).run(slot.holdbackUntil, now, gigKey, slot.holdbackUntil);
  } else {
    db.prepare(`UPDATE apply_queue SET state = 'queued', not_before = NULL, last_status = NULL, updated_at = ?
      WHERE gig_key = ? AND state = 'deferred' AND last_status IN ('company-slot-waitlisted', 'company-slot-holdback')`).run(now, gigKey);
  }
}
