// Persistence for the apply queue (PANT-1863): one row per gig per
// platform waiting to be applied to. The only place that writes raw SQL
// against apply_queue (schema.ts). What may be claimed when (rate limits,
// the day's cap) is policy and lives one layer up, in
// src/lib/apply/queue.ts.
//
// Every function that changes more than one thing runs in withTransaction(),
// which joins a transaction the caller already opened, so the policy layer
// can compose several of these into one.
import { getDb, withTransaction } from "./db.js";
import type { DbOption } from "./gigs.js";
import type { ApplyAttemptStatus, ApplyQueueState, StoredApplyQueueItem } from "./types.js";

/** How many claims an item gets before a `failed` (or interrupted) result parks it. */
export const DEFAULT_MAX_APPLY_ATTEMPTS = 3;
/** How long a claim is held before the item counts as abandoned. */
export const DEFAULT_APPLY_LEASE_MS = 15 * 60_000;
const DAY_MS = 86_400_000;

/** The order a platform's queue is drained in: a draft first, then highest pay, then oldest. */
const DRAIN_ORDER = "has_draft DESC, pay_top DESC NULLS LAST, created_at ASC, id ASC";

interface ApplyQueueRow {
  id: number;
  gig_key: string;
  platform: string;
  url: string;
  company: string | null;
  role: string;
  pay_top: number | null;
  has_draft: number;
  state: ApplyQueueState;
  attempts: number;
  not_before: string | null;
  last_status: ApplyAttemptStatus | null;
  last_note: string | null;
  lease_owner: string | null;
  lease_expires_at: string | null;
  created_at: string;
  updated_at: string;
}

function toStored(row: ApplyQueueRow): StoredApplyQueueItem {
  return {
    id: row.id,
    gigKey: row.gig_key,
    platform: row.platform,
    url: row.url,
    company: row.company,
    role: row.role,
    payTop: row.pay_top,
    hasDraft: row.has_draft === 1,
    state: row.state,
    attempts: row.attempts,
    notBefore: row.not_before,
    lastStatus: row.last_status,
    lastNote: row.last_note,
    leaseOwner: row.lease_owner,
    leaseExpiresAt: row.lease_expires_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/** Every timestamp is stored as a UTC ISO string so plain string comparison orders them. */
function iso(value: string | undefined): string {
  return (value === undefined ? new Date() : new Date(value)).toISOString();
}

type NowOption = DbOption & { now?: string };

export interface EnqueueApplicationInput {
  gigKey: string;
  /** The channel the application goes through; see platformForUrl() in src/lib/apply/queue.ts. */
  platform: string;
  url: string;
  company?: string | null;
  role: string;
  /** Top of the pay range, in whatever one unit the caller ranks by. */
  payTop?: number | null;
  hasDraft?: boolean;
  /** Hold the item back until this ISO datetime. */
  notBefore?: string | null;
}

/** One queue item by id. */
export function getApplyItem(id: number, opts: DbOption = {}): StoredApplyQueueItem | undefined {
  const db = opts.db ?? getDb();
  const row = db.prepare("SELECT * FROM apply_queue WHERE id = ?").get(id) as ApplyQueueRow | undefined;
  return row ? toStored(row) : undefined;
}

function requireItem(id: number, opts: DbOption): StoredApplyQueueItem {
  const item = getApplyItem(id, opts);
  if (!item) throw new Error(`gigradar store: no apply_queue item with id ${id}`);
  return item;
}

/**
 * Queues one gig on one platform. Idempotent on (gigKey, platform): a
 * repeat never changes the existing item's state, attempts or timestamps,
 * whatever state it is in. The one thing a repeat does carry over is news
 * that changes the drain order: a draft that now exists, or a pay figure.
 */
export function enqueueApplication(
  input: EnqueueApplicationInput,
  opts: NowOption = {},
): { item: StoredApplyQueueItem; created: boolean } {
  const db = opts.db ?? getDb();
  const now = iso(opts.now);
  return withTransaction(db, () => {
    const existing = db
      .prepare("SELECT * FROM apply_queue WHERE gig_key = ? AND platform = ?")
      .get(input.gigKey, input.platform) as ApplyQueueRow | undefined;
    if (existing) {
      if ((input.hasDraft && existing.has_draft === 0) || (input.payTop != null && input.payTop !== existing.pay_top)) {
        db.prepare("UPDATE apply_queue SET has_draft = MAX(has_draft, ?), pay_top = COALESCE(?, pay_top) WHERE id = ?").run(
          input.hasDraft ? 1 : 0,
          input.payTop ?? null,
          existing.id,
        );
      }
      return { item: requireItem(existing.id, { db }), created: false };
    }
    const result = db
      .prepare(
        `INSERT INTO apply_queue (gig_key, platform, url, company, role, pay_top, has_draft, state, attempts, not_before, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'queued', 0, ?, ?, ?)`,
      )
      .run(
        input.gigKey,
        input.platform,
        input.url,
        input.company?.trim() || null,
        input.role,
        input.payTop ?? null,
        input.hasDraft ? 1 : 0,
        input.notBefore ? iso(input.notBefore) : null,
        now,
        now,
      );
    return { item: requireItem(Number(result.lastInsertRowid), { db }), created: true };
  });
}

export interface ApplyQueueFilter {
  state?: ApplyQueueState | ApplyQueueState[];
  platform?: string;
  gigKey?: string;
  limit?: number;
}

/** Queue items in drain order (a draft first, then highest pay, then oldest). */
export function listApplyQueue(filter: ApplyQueueFilter = {}, opts: DbOption = {}): StoredApplyQueueItem[] {
  const db = opts.db ?? getDb();
  const clauses: string[] = [];
  const params: (string | number)[] = [];
  if (filter.state !== undefined) {
    const states = Array.isArray(filter.state) ? filter.state : [filter.state];
    if (states.length === 0) return [];
    clauses.push(`state IN (${states.map(() => "?").join(", ")})`);
    params.push(...states);
  }
  if (filter.platform !== undefined) {
    clauses.push("platform = ?");
    params.push(filter.platform);
  }
  if (filter.gigKey !== undefined) {
    clauses.push("gig_key = ?");
    params.push(filter.gigKey);
  }
  let sql = `SELECT * FROM apply_queue${clauses.length ? ` WHERE ${clauses.join(" AND ")}` : ""} ORDER BY ${DRAIN_ORDER}`;
  if (filter.limit !== undefined) {
    sql += " LIMIT ?";
    params.push(Math.max(0, Math.floor(filter.limit)));
  }
  return (db.prepare(sql).all(...params) as unknown as ApplyQueueRow[]).map(toStored);
}

export interface ClaimApplyItemInput {
  /** Claim only from this platform. Omitted: any platform. */
  platform?: string;
  /** Who is claiming; stored as the lease owner. */
  lane?: string;
  /** How long the claim is held before recoverStaleApplyItems() takes the item back. Default 15 minutes. */
  leaseMs?: number;
  now?: string;
}

/**
 * Atomically claims the next item to apply to, or returns null when
 * nothing is claimable. Candidates are `queued` items, and `deferred`
 * items whose hold has passed, with `not_before` null or not in the
 * future; the pick is a draft first, then highest pay, then oldest. The
 * item becomes `running`, its attempt is counted and it carries a lease.
 */
export function claimNextApplyItem(input: ClaimApplyItemInput = {}, opts: DbOption = {}): StoredApplyQueueItem | null {
  const db = opts.db ?? getDb();
  const now = iso(input.now);
  const leaseExpiresAt = new Date(Date.parse(now) + (input.leaseMs ?? DEFAULT_APPLY_LEASE_MS)).toISOString();
  return withTransaction(db, () => {
    const params: string[] = [now];
    let platformClause = "";
    if (input.platform !== undefined) {
      platformClause = " AND platform = ?";
      params.push(input.platform);
    }
    const next = db
      .prepare(
        `SELECT id FROM apply_queue
         WHERE state IN ('queued', 'deferred') AND (not_before IS NULL OR not_before <= ?)${platformClause}
         ORDER BY ${DRAIN_ORDER} LIMIT 1`,
      )
      .get(...params) as { id: number } | undefined;
    if (!next) return null;
    db.prepare(
      `UPDATE apply_queue SET state = 'running', attempts = attempts + 1, not_before = NULL,
         lease_owner = ?, lease_expires_at = ?, updated_at = ? WHERE id = ?`,
    ).run(input.lane ?? null, leaseExpiresAt, now, next.id);
    return requireItem(next.id, { db });
  });
}

export interface CompleteApplyItemInput {
  status: ApplyAttemptStatus;
  note?: string | null;
  /** `rate-limited` only: when the item may be tried again. Default 24h from now. */
  notBefore?: string;
  /** How many claims before `failed`/`interrupted` parks the item. Default 3. */
  maxAttempts?: number;
}

/**
 * Which queue state an attempt's terminal status leaves the item in.
 * `failed` and `interrupted` go back to `queued` until the item has been
 * claimed `maxAttempts` times, then `parked`.
 */
export function queueStateForStatus(status: ApplyAttemptStatus, attempts: number, maxAttempts = DEFAULT_MAX_APPLY_ATTEMPTS): ApplyQueueState {
  switch (status) {
    case "submitted":
    case "duplicate":
    case "closed":
    case "skipped":
      return "done";
    case "needs-answer":
    case "needs-human":
    case "blocked":
    case "filled":
      return "parked";
    case "rate-limited":
      return "deferred";
    case "failed":
    case "interrupted":
      return attempts >= maxAttempts ? "parked" : "queued";
  }
}

/**
 * Records how an item's attempt ended and moves it to the matching state
 * (see queueStateForStatus()), releasing its lease. A `rate-limited` item
 * is held until `notBefore` (default: 24h on) and the attempt is not
 * counted against it. An item already done as `submitted` stays that way:
 * a late result from a second lane cannot put it back in the queue.
 */
export function completeApplyItem(id: number, result: CompleteApplyItemInput, opts: NowOption = {}): StoredApplyQueueItem {
  const db = opts.db ?? getDb();
  const now = iso(opts.now);
  return withTransaction(db, () => {
    const item = requireItem(id, { db });
    if (item.state === "done" && item.lastStatus === "submitted") return item;

    const state = queueStateForStatus(result.status, item.attempts, result.maxAttempts);
    const rateLimited = result.status === "rate-limited";
    const notBefore = rateLimited ? iso(result.notBefore ?? new Date(Date.parse(now) + DAY_MS).toISOString()) : null;
    db.prepare(
      `UPDATE apply_queue SET state = ?, attempts = ?, not_before = ?, last_status = ?, last_note = ?,
         lease_owner = NULL, lease_expires_at = NULL, updated_at = ? WHERE id = ?`,
    ).run(state, rateLimited ? Math.max(0, item.attempts - 1) : item.attempts, notBefore, result.status, result.note ?? null, now, id);
    return requireItem(id, { db });
  });
}

/**
 * Holds back every waiting (`queued` or `deferred`) item of a platform
 * until `until`. Never shortens a longer hold an item already has. Returns
 * how many items were held.
 */
export function deferPlatform(platform: string, until: string, opts: NowOption = {}): number {
  const db = opts.db ?? getDb();
  const untilIso = iso(until);
  const result = db
    .prepare(
      `UPDATE apply_queue SET not_before = ?
       WHERE platform = ? AND state IN ('queued', 'deferred') AND (not_before IS NULL OR not_before < ?)`,
    )
    .run(untilIso, platform, untilIso);
  return Number(result.changes);
}

/**
 * Crash recovery: a `running` item whose lease has expired was abandoned by
 * a process that died. It goes back to `queued` with `last_status`
 * `interrupted` (or to `parked` once it has been claimed `maxAttempts`
 * times, so an item that kills its runner is not retried forever). Returns
 * the recovered items. The caller should check each for an application
 * that did go through (findDuplicateApplication(), the result log) before
 * retrying it.
 */
export function recoverStaleApplyItems(now?: string, opts: DbOption & { maxAttempts?: number } = {}): StoredApplyQueueItem[] {
  const db = opts.db ?? getDb();
  const nowIso = iso(now);
  return withTransaction(db, () => {
    const stale = db
      .prepare("SELECT * FROM apply_queue WHERE state = 'running' AND (lease_expires_at IS NULL OR lease_expires_at <= ?) ORDER BY id")
      .all(nowIso) as unknown as ApplyQueueRow[];
    const update = db.prepare(
      `UPDATE apply_queue SET state = ?, last_status = 'interrupted', last_note = ?,
         lease_owner = NULL, lease_expires_at = NULL, updated_at = ? WHERE id = ?`,
    );
    return stale.map((row) => {
      const state = queueStateForStatus("interrupted", row.attempts, opts.maxAttempts);
      const note = `lease held by ${row.lease_owner ?? "an unnamed lane"} expired at ${row.lease_expires_at ?? "an unknown time"}`;
      update.run(state, note, nowIso, row.id);
      return requireItem(row.id, { db });
    });
  });
}

/**
 * Returns the `parked` items of the given gigs to `queued` with a fresh
 * attempt count (the person unblocked them, e.g. by answering a question).
 * Items in any other state are left alone. Returns the requeued items.
 */
export function requeueParked(gigKeys: string[], opts: NowOption = {}): StoredApplyQueueItem[] {
  if (gigKeys.length === 0) return [];
  const db = opts.db ?? getDb();
  const now = iso(opts.now);
  return withTransaction(db, () => {
    const marks = gigKeys.map(() => "?").join(", ");
    const parked = db
      .prepare(`SELECT id FROM apply_queue WHERE state = 'parked' AND gig_key IN (${marks}) ORDER BY id`)
      .all(...gigKeys) as unknown as { id: number }[];
    const update = db.prepare("UPDATE apply_queue SET state = 'queued', attempts = 0, not_before = NULL, updated_at = ? WHERE id = ?");
    return parked.map(({ id }) => {
      update.run(now, id);
      return requireItem(id, { db });
    });
  });
}
