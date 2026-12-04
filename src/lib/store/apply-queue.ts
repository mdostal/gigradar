// Persistence for the apply queue (PANT-1863): one row per gig per
// platform waiting to be applied to. The only place that writes raw SQL
// against apply_queue and apply_platform_holds (schema.ts). What may be
// claimed when (rate limits, the day's cap) is policy and lives one layer
// up, in src/lib/apply/queue.ts.
//
// The rules here exist to make a double submission impossible to reach by
// accident:
// - a claim is a lease, and only the lane holding it (while the row is
//   still `running`) can change the row; a late result from a lane that
//   lost its lease is ignored. The one exception is `submitted`, accepted
//   from anyone in any state, because a real submission must never be lost.
// - at most one row per gig is `running`, whatever the platform (a partial
//   unique index, and the claim skips such gigs).
// - a row whose lane died comes back flagged `needsCheck`.
//
// Every function that changes more than one thing runs in withTransaction(),
// which joins a transaction the caller already opened, so the policy layer
// can compose several of these into one.
import type { DatabaseSync } from "node:sqlite";
import { getDb, withTransaction } from "./db.js";
import type { DbOption } from "./gigs.js";
import type { ApplyAttemptStatus, ApplyQueueLastStatus, ApplyQueueState, StoredApplyQueueItem } from "./types.js";

/** How many claims an item gets before a `failed` (or interrupted) result parks it. */
export const DEFAULT_MAX_APPLY_ATTEMPTS = 3;
/** How long a claim is held before the item counts as abandoned. Extend it with extendApplyLease(). */
export const DEFAULT_APPLY_LEASE_MS = 15 * 60_000;
/** A `failed` item waits this long times its attempt count before it is claimable again. */
export const FAILED_RETRY_BACKOFF_MS = 5 * 60_000;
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
  last_status: ApplyQueueLastStatus | null;
  last_note: string | null;
  lease_owner: string | null;
  lease_expires_at: string | null;
  claimed_at: string | null;
  duplicate_of: number | null;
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
    claimedAt: row.claimed_at,
    duplicateOf: row.duplicate_of,
    needsCheck: row.last_status === "interrupted",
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
 * repeat never changes the existing item's state or attempts, whatever
 * state it is in. The one thing a repeat does carry over is news that
 * changes the drain order: a draft that now exists, or a pay figure.
 *
 * The same gig may be queued on two platforms; only one of the two rows
 * can be running at a time, and findDuplicateApplication() reports the
 * second as a duplicate once the first is submitted.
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
        db.prepare("UPDATE apply_queue SET has_draft = MAX(has_draft, ?), pay_top = COALESCE(?, pay_top), updated_at = ? WHERE id = ?").run(
          input.hasDraft ? 1 : 0,
          input.payTop ?? null,
          now,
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
 * future, on a platform with no active hold (deferPlatform()), whose gig
 * is not already running on another platform. The pick is a draft first,
 * then highest pay, then oldest. The item becomes `running`, its attempt
 * is counted and it carries a lease: keep it alive with extendApplyLease()
 * for work that may outlast `leaseMs`.
 *
 * A returned item with `needsCheck: true` was abandoned mid-attempt by its
 * previous lane: verify no application exists before filling it again.
 */
export function claimNextApplyItem(input: ClaimApplyItemInput = {}, opts: DbOption = {}): StoredApplyQueueItem | null {
  const db = opts.db ?? getDb();
  const now = iso(input.now);
  const leaseExpiresAt = new Date(Date.parse(now) + (input.leaseMs ?? DEFAULT_APPLY_LEASE_MS)).toISOString();
  return withTransaction(db, () => {
    const params: string[] = [now, now];
    let platformClause = "";
    if (input.platform !== undefined) {
      platformClause = " AND q.platform = ?";
      params.push(input.platform);
    }
    const next = db
      .prepare(
        `SELECT q.id FROM apply_queue q
         WHERE q.state IN ('queued', 'deferred') AND (q.not_before IS NULL OR q.not_before <= ?)
           AND NOT EXISTS (SELECT 1 FROM apply_platform_holds h WHERE h.platform = q.platform AND h.until > ?)
           AND NOT EXISTS (SELECT 1 FROM apply_queue r WHERE r.gig_key = q.gig_key AND r.state = 'running')${platformClause}
         ORDER BY ${DRAIN_ORDER} LIMIT 1`,
      )
      .get(...params) as { id: number } | undefined;
    if (!next) return null;
    db.prepare(
      `UPDATE apply_queue SET state = 'running', attempts = attempts + 1, not_before = NULL,
         lease_owner = ?, lease_expires_at = ?, claimed_at = ?, updated_at = ?,
         claim_seq = (SELECT COALESCE(MAX(claim_seq), 0) + 1 FROM apply_queue) WHERE id = ?`,
    ).run(input.lane ?? null, leaseExpiresAt, now, now, next.id);
    return requireItem(next.id, { db });
  });
}

/**
 * Heartbeat: pushes a running item's lease out to `leaseMs` from now, so a
 * slow but live runner is not mistaken for a dead one. Returns the item,
 * or null when the caller no longer holds it (the item is not running, or
 * its lease belongs to another lane). On null the caller must stop working
 * on the item: another lane has it, or it is finished.
 */
export function extendApplyLease(
  id: number,
  input: { lane?: string | null; leaseMs?: number; now?: string } = {},
  opts: DbOption = {},
): StoredApplyQueueItem | null {
  const db = opts.db ?? getDb();
  const now = iso(input.now);
  const leaseExpiresAt = new Date(Date.parse(now) + (input.leaseMs ?? DEFAULT_APPLY_LEASE_MS)).toISOString();
  const result = db
    .prepare("UPDATE apply_queue SET lease_expires_at = ? WHERE id = ? AND state = 'running' AND lease_owner IS ?")
    .run(leaseExpiresAt, id, input.lane ?? null);
  return Number(result.changes) === 1 ? requireItem(id, { db }) : null;
}

export interface CompleteApplyItemInput {
  status: ApplyAttemptStatus;
  note?: string | null;
  /**
   * The lane reporting the result. When given, a result other than
   * `submitted` is only applied if this lane holds the item's lease.
   * Omitted: only the item's state is checked (it must be `running`).
   */
  lane?: string | null;
  /** `rate-limited` only: when the item may be tried again. Default 24h from now. */
  notBefore?: string;
  /** How many claims before `failed`/`interrupted` parks the item. Default 3. */
  maxAttempts?: number;
  /**
   * `duplicate` only: the queue item the duplicate check matched
   * (DuplicateApplication.queueId). When that item's application is still
   * in flight this one is parked as `duplicate-pending` instead of done,
   * and is released if the other ends without a submission.
   */
  duplicateOf?: number | null;
}

export interface CompleteApplyItemOutcome {
  /** The item after the call (unchanged when `ignored`). */
  item: StoredApplyQueueItem;
  /** True when the result was not applied to the queue; see `reason`. */
  ignored: boolean;
  reason: string | null;
  /** Items that were parked as duplicates of this one and went back to the queue because it ended without a submission. */
  released: StoredApplyQueueItem[];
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

/** An application that may still become a submission: being worked on, waiting to be, or filled and waiting to be sent. */
function isInFlight(item: StoredApplyQueueItem): boolean {
  return (
    item.state === "running" || item.state === "queued" || item.state === "deferred" || (item.state === "parked" && item.lastStatus === "filled")
  );
}

/**
 * Settles the items parked as `duplicate-pending` on `id` after its state
 * changed: finished duplicates once it is submitted, back to the queue
 * once it ended any other way, left waiting while it is still in flight.
 */
function settleDuplicatesOf(db: DatabaseSync, id: number, now: string): StoredApplyQueueItem[] {
  const other = requireItem(id, { db });
  const pending = db
    .prepare("SELECT id FROM apply_queue WHERE duplicate_of = ? AND state = 'parked' AND last_status = 'duplicate-pending' ORDER BY id")
    .all(id) as unknown as { id: number }[];
  if (pending.length === 0 || isInFlight(other)) return [];
  if (other.state === "done" && other.lastStatus === "submitted") {
    const finish = db.prepare("UPDATE apply_queue SET state = 'done', last_status = 'duplicate', updated_at = ? WHERE id = ?");
    for (const row of pending) finish.run(now, row.id);
    return [];
  }
  const release = db.prepare(
    `UPDATE apply_queue SET state = 'queued', last_status = NULL, duplicate_of = NULL, not_before = NULL, last_note = ?, updated_at = ? WHERE id = ?`,
  );
  const note = `released: the earlier application (queue item ${id}) ended as ${other.lastStatus ?? other.state} without a submission`;
  return pending.map((row) => {
    release.run(note, now, row.id);
    return requireItem(row.id, { db });
  });
}

/**
 * Records how an item's attempt ended and moves it to the matching state
 * (see queueStateForStatus()), releasing its lease.
 *
 * - `submitted` is applied whoever reports it and whatever state the item
 *   is in: a real submission is never lost. It is final; later results are
 *   ignored.
 * - Any other result is applied only to an item that is `running` and, when
 *   `lane` is given, whose lease that lane holds. Otherwise nothing changes
 *   and the outcome says `ignored` with the reason: a lane that lost its
 *   lease cannot requeue or finish an item another lane now holds.
 * - `failed` that goes back to the queue waits FAILED_RETRY_BACKOFF_MS
 *   times the attempt count first.
 * - `rate-limited` holds the item until `notBefore` (default 24h on) and
 *   does not count the attempt.
 * - `duplicate` with `duplicateOf` naming an item still in flight parks
 *   this one as `duplicate-pending` (attempt not counted) until that item
 *   is settled.
 */
export function completeApplyItem(id: number, result: CompleteApplyItemInput, opts: NowOption = {}): CompleteApplyItemOutcome {
  const db = opts.db ?? getDb();
  const now = iso(opts.now);
  return withTransaction(db, () => {
    const item = requireItem(id, { db });
    const ignore = (reason: string): CompleteApplyItemOutcome => ({ item, ignored: true, reason, released: [] });
    const write = (
      state: ApplyQueueState,
      lastStatus: ApplyQueueLastStatus,
      extra: { attempts?: number; notBefore?: string | null; duplicateOf?: number | null } = {},
    ) => {
      db.prepare(
        `UPDATE apply_queue SET state = ?, attempts = ?, not_before = ?, last_status = ?, last_note = ?, duplicate_of = ?,
           lease_owner = NULL, lease_expires_at = NULL, updated_at = ? WHERE id = ?`,
      ).run(state, extra.attempts ?? item.attempts, extra.notBefore ?? null, lastStatus, result.note ?? null, extra.duplicateOf ?? null, now, id);
      const released = settleDuplicatesOf(db, id, now);
      return { item: requireItem(id, { db }), ignored: false, reason: null, released };
    };

    if (item.state === "done" && item.lastStatus === "submitted") {
      return ignore(`item ${id} is done: its submission is already recorded`);
    }
    if (result.status === "submitted") return write("done", "submitted");

    if (item.state !== "running") {
      return ignore(`item ${id} is ${item.state}${item.lastStatus ? ` (${item.lastStatus})` : ""}, not running: a late "${result.status}" does not change it`);
    }
    if (result.lane !== undefined && (result.lane ?? null) !== item.leaseOwner) {
      return ignore(`item ${id}'s lease is held by ${item.leaseOwner ?? "an unnamed lane"}, not ${result.lane ?? "an unnamed lane"}`);
    }

    const uncounted = Math.max(0, item.attempts - 1);
    if (result.status === "duplicate" && result.duplicateOf != null && result.duplicateOf !== id) {
      const other = getApplyItem(result.duplicateOf, { db });
      if (other && isInFlight(other)) {
        return write("parked", "duplicate-pending", { attempts: uncounted, duplicateOf: other.id });
      }
      if (other && !(other.state === "done" && other.lastStatus === "submitted")) {
        // The match ended without a submission between the check and this call: not a duplicate after all.
        return write("queued", "duplicate", { attempts: uncounted });
      }
      return write("done", "duplicate", { duplicateOf: other?.id ?? null });
    }

    const state = queueStateForStatus(result.status, item.attempts, result.maxAttempts);
    if (result.status === "rate-limited") {
      const notBefore = iso(result.notBefore ?? new Date(Date.parse(now) + DAY_MS).toISOString());
      return write(state, result.status, { attempts: uncounted, notBefore });
    }
    if (result.status === "failed" && state === "queued") {
      const notBefore = new Date(Date.parse(now) + FAILED_RETRY_BACKOFF_MS * item.attempts).toISOString();
      return write(state, result.status, { notBefore });
    }
    return write(state, result.status);
  });
}

/**
 * Holds a whole platform until `until`: nothing on it is claimable before
 * then, including items enqueued later. Never shortens a longer hold.
 * Returns how many items are waiting behind the hold right now.
 */
export function deferPlatform(platform: string, until: string, opts: NowOption = {}): number {
  const db = opts.db ?? getDb();
  const untilIso = iso(until);
  const now = iso(opts.now);
  return withTransaction(db, () => {
    db.prepare(
      `INSERT INTO apply_platform_holds (platform, until, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(platform) DO UPDATE SET until = excluded.until, updated_at = excluded.updated_at
       WHERE excluded.until > apply_platform_holds.until`,
    ).run(platform, untilIso, now);
    const row = db
      .prepare("SELECT COUNT(*) AS total FROM apply_queue WHERE platform = ? AND state IN ('queued', 'deferred')")
      .get(platform) as { total: number };
    return row.total;
  });
}

/** When the platform's hold ends, or null when it has none in force at `now`. */
export function getPlatformHold(platform: string, opts: NowOption = {}): string | null {
  const db = opts.db ?? getDb();
  const row = db.prepare("SELECT until FROM apply_platform_holds WHERE platform = ? AND until > ?").get(platform, iso(opts.now)) as
    | { until: string }
    | undefined;
  return row?.until ?? null;
}

/** Lifts a platform's hold early (the person knows the limit has reset). Returns whether there was one. */
export function clearPlatformHold(platform: string, opts: DbOption = {}): boolean {
  const db = opts.db ?? getDb();
  return Number(db.prepare("DELETE FROM apply_platform_holds WHERE platform = ?").run(platform).changes) > 0;
}

/**
 * Crash recovery: a `running` item whose lease has expired was abandoned by
 * a lane that died (or stopped sending extendApplyLease()). It goes back to
 * `queued` with `last_status` `interrupted` (or to `parked` once it has
 * been claimed `maxAttempts` times, so an item that kills its runner is not
 * retried forever). Returns the recovered items; each has `needsCheck:
 * true`, and still has it when it is claimed again: the lane may have
 * submitted before it died, so verify no application exists
 * (findDuplicateApplication(), the site itself) before filling the form.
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
      settleDuplicatesOf(db, row.id, nowIso);
      return requireItem(row.id, { db });
    });
  });
}

/** Parked for an answer, and no question it was waiting on is still open. */
const ANSWERED_AND_PARKED = `q.state = 'parked' AND q.last_status = 'needs-answer'
  AND NOT EXISTS (
    SELECT 1 FROM needs_answer_gigs l JOIN needs_answer n ON n.id = l.needs_answer_id
    WHERE l.gig_key = q.gig_key AND l.platform = q.platform AND n.status = 'open')`;

function requeueRows(db: DatabaseSync, ids: { id: number }[], now: string): StoredApplyQueueItem[] {
  const update = db.prepare("UPDATE apply_queue SET state = 'queued', attempts = 0, not_before = NULL, updated_at = ? WHERE id = ?");
  return ids.map(({ id }) => {
    update.run(now, id);
    return requireItem(id, { db });
  });
}

/**
 * After a needs-answer item was answered: returns to `queued` (with a
 * fresh attempt count) the postings linked to it, matched on gig AND
 * platform, that were parked as `needs-answer` and have no other question
 * still open. Items parked for any other reason (`filled`, `blocked`,
 * `needs-human`, ...) are never touched. Returns the requeued items.
 */
export function requeueAnswered(needsAnswerId: number, opts: NowOption = {}): StoredApplyQueueItem[] {
  const db = opts.db ?? getDb();
  const now = iso(opts.now);
  return withTransaction(db, () => {
    const ids = db
      .prepare(
        `SELECT q.id FROM apply_queue q
         JOIN needs_answer_gigs mine ON mine.gig_key = q.gig_key AND mine.platform = q.platform AND mine.needs_answer_id = ?
         WHERE ${ANSWERED_AND_PARKED} ORDER BY q.id`,
      )
      .all(needsAnswerId) as unknown as { id: number }[];
    return requeueRows(db, ids, now);
  });
}

/**
 * The same as requeueAnswered(), by gig key: of the given gigs' items,
 * those parked as `needs-answer` with no question still open go back to
 * `queued`. Nothing parked for another reason is touched; use
 * requeueApplyItem() for a deliberate retry of one of those.
 */
export function requeueParked(gigKeys: string[], opts: NowOption = {}): StoredApplyQueueItem[] {
  if (gigKeys.length === 0) return [];
  const db = opts.db ?? getDb();
  const now = iso(opts.now);
  return withTransaction(db, () => {
    const ids = db
      .prepare(`SELECT q.id FROM apply_queue q WHERE q.gig_key IN (${gigKeys.map(() => "?").join(", ")}) AND ${ANSWERED_AND_PARKED} ORDER BY q.id`)
      .all(...gigKeys) as unknown as { id: number }[];
    return requeueRows(db, ids, now);
  });
}

/**
 * A deliberate retry of one item, whatever it was parked, deferred or
 * finished for: back to `queued` with a fresh attempt count and no hold.
 * Throws for an item that is running or whose submission is recorded.
 */
export function requeueApplyItem(id: number, opts: NowOption = {}): StoredApplyQueueItem {
  const db = opts.db ?? getDb();
  const now = iso(opts.now);
  return withTransaction(db, () => {
    const item = requireItem(id, { db });
    if (item.state === "running") throw new Error(`gigradar store: apply_queue item ${id} is running; it cannot be requeued until its attempt ends`);
    if (item.state === "done" && item.lastStatus === "submitted") {
      throw new Error(`gigradar store: apply_queue item ${id} is already submitted; it cannot be requeued`);
    }
    db.prepare("UPDATE apply_queue SET state = 'queued', attempts = 0, not_before = NULL, duplicate_of = NULL, updated_at = ? WHERE id = ?").run(now, id);
    return requireItem(id, { db });
  });
}
