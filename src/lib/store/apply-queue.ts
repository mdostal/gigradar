import { KEPT_RED_NOTE, keptDespiteRed, queueEvictionReason, refreshStoredMatch } from "../apply/pacing.js";
import { levelPosition, queueRanking, type ApplyConfigSource, type LevelPosition } from "../apply/queue-ranking.js";
import { findDuplicateApplication } from "../apply/dedupe.js";
import { evaluateCompanyCap } from "../apply/company-caps.js";
import { checkCompanySlot, type CompanySlotPlan } from "../apply/company-slots.js";
import type { Config } from "../types.js";
import { listSlotCandidates, recordEmployerHold } from "./company-slots.js";
import { deferForCompany } from "./company-policies.js";
// Persistence for the apply queue (PANT-1863): one row per gig per
// platform waiting to be applied to. The only place that writes raw SQL
// against apply_queue and apply_platform_holds (schema.ts). What may be
// claimed when (rate limits, the day's cap) is policy and lives one layer
// up, in src/lib/apply/queue.ts.
//
// The rules here exist to make a double submission impossible to reach by
// accident:
// - a claim is a lease with its own token (`claim_seq`), and only that
//   claim (while the row is still `running`) can change the row; a late
//   result from a claim that lost the row is ignored, whatever the lane is
//   called. The one exception is `submitted`, accepted from anyone in any
//   state, because a real submission must never be lost.
// - at most one row per gig is `running`, whatever the platform (a partial
//   unique index, and the claim skips such gigs).
// - a row whose lane died is flagged `needsCheck`, and stays flagged until
//   something verified whether an application went out. Until then other
//   copies of the same role are held back behind it.
//
// Every function that changes more than one thing runs in withTransaction(),
// which joins a transaction the caller already opened, so the policy layer
// can compose several of these into one.
import type { DatabaseSync } from "node:sqlite";
import { startedWithoutOutcome, STARTED_WITHOUT_OUTCOME } from "./apply-started.js";
import { hasLiveReservation } from "./reservation-state.js";
import { finishApplyAttempt, startApplyAttempt } from "./apply-attempts.js";
import { getDb, withTransaction } from "./db.js";
import { getDraft } from "./drafts.js";
import { getGig, type DbOption } from "./gigs.js";
import { reviveEvictedRow } from "./queue-revive.js";
import type { ApplyAttemptStatus, ApplyQueueLastStatus, ApplyQueueState, StoredApplyQueueItem } from "./types.js";

/** How many claims an item gets before a `failed` (or interrupted) result parks it. */
export const DEFAULT_MAX_APPLY_ATTEMPTS = 3;
/** How long a claim is held before the item counts as abandoned. Extend it with extendApplyLease(). */
export const DEFAULT_APPLY_LEASE_MS = 15 * 60_000;
/** A `failed` item waits this long times its attempt count before it is claimable again. */
export const FAILED_RETRY_BACKOFF_MS = 5 * 60_000;
const DAY_MS = 86_400_000;

/** Stable tie-break order within a platform: a draft first, then highest pay, then oldest. */
const DRAIN_ORDER = "has_draft DESC, pay_top DESC NULLS LAST, created_at ASC, id ASC";

export { refreshQueuePay } from "./queue-pay.js";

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
  claim_seq: number | null;
  duplicate_of: number | null;
  needs_check: number;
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
    claimSeq: row.claim_seq,
    duplicateOf: row.duplicate_of,
    needsCheck: row.needs_check === 1,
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
  /** Top of the posted pay as a yearly figure, from effectiveAnnualPostedPay(). */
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
  config?: Pick<Config, "apply">;
  /** Claim only from this platform. Omitted: any platform. */
  platform?: string;
  /** Who is claiming; stored as the lease owner. */
  lane?: string;
  /** How long the claim is held before recoverStaleApplyItems() takes the item back. Default 15 minutes. */
  leaseMs?: number;
  now?: string;
  /**
   * Claim only an item flagged `needsCheck`. Used when a platform's daily
   * cap is used up: checking an item that may already have been sent adds
   * no application the cap has not counted.
   */
  needsCheckOnly?: boolean;
  rankKey?: (gigKey: string, needsCheck: boolean, meta: Pick<StoredApplyQueueItem, "payTop" | "hasDraft" | "createdAt">) => readonly number[];
  /** Caller policy for a cross-platform preview. */
  skipReason?: (item: StoredApplyQueueItem, countedCheck: boolean) => string | null;
  /** Optional priority before the standard drain order, evaluated within the claim transaction. */
  priority?: (
    gigKey: string,
    needsCheck: boolean,
    meta?: { payTop: number | null; hasDraft: boolean; createdAt: string },
  ) => number;
}

/**
 * Atomically claims the next item to apply to, or returns null when
 * nothing is claimable. Candidates are `queued` items, and `deferred`
 * items whose hold has passed, with `not_before` null or not in the
 * future, on a platform with no active hold (deferPlatform()), whose gig
 * is not already running on another platform. A row whose gig is no longer
 * `new`, or whose listing is unavailable, is passed over unless it needs a
 * check; a gig that is not in the store does not hold its row back. Rank ties prefer a draft first,
 * then highest pay, then oldest. The item becomes `running`, its attempt
 * is counted and it carries a lease: keep it alive with extendApplyLease()
 * for work that may outlast `leaseMs`.
 *
 * A returned item with `needsCheck: true` was abandoned mid-attempt by a
 * lane at some point and nobody has verified the outcome since: verify no
 * application exists before filling it again. Its `claimSeq` is this
 * claim's token; pass it to extendApplyLease() and startApplyAttempt().
 */
export function claimNextApplyItem(input: ClaimApplyItemInput = {}, opts: DbOption = {}): StoredApplyQueueItem | null {
  const db = opts.db ?? getDb();
  const now = iso(input.now);
  const leaseExpiresAt = new Date(Date.parse(now) + (input.leaseMs ?? DEFAULT_APPLY_LEASE_MS)).toISOString();
  return withTransaction(db, () => {
    const { items } = orderedCandidates(input, db, now, true);
    const first = items[0];
    return first ? claimApplyItem(db, first.item.id, input.lane, now, leaseExpiresAt) : null;
  });
}

/** The same candidate snapshot as a claim, without deferrals, slot writes or leases. */
export function peekOrderedApplyItems(input: ClaimApplyItemInput = {}, opts: DbOption = {}) {
  return orderedCandidates(input, opts.db ?? getDb(), iso(input.now), false);
}

/** Preview the first non-duplicate using the same ranking as nextApplyItem. */
export function peekNextApplyItem(input: { platform: string; config: ApplyConfigSource; now: string }, opts: DbOption = {}) {
  const snapshot = { db: opts.db ?? getDb(), now: input.now, readOnly: true };
  const { items } = peekOrderedApplyItems({ ...input, ...queueRanking(input.config, snapshot) }, snapshot);
  for (const { item, rankKey } of items) {
    const { gigKey, company, role, id: queueId } = item;
    if (!findDuplicateApplication({ gigKey, company, role, queueId }, snapshot)) return { item, rankKey };
  }
  return null;
}

export function compareApplyRankKeys(a: readonly number[], b: readonly number[]) {
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    if (a[i] !== b[i]) return b[i]! - a[i]!;
  }
  return b.length - a.length;
}

function orderedCandidates(input: ClaimApplyItemInput, db: DatabaseSync, now: string, claiming: boolean) {
  const hasWork = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='stuck_work'").get();
  const lease = hasWork ? `WHEN EXISTS (SELECT 1 FROM stuck_work w WHERE w.gig_key=q.gig_key
    AND w.state NOT IN ('submitted','abandoned') AND (w.checkpoint_json IS NOT NULL
      OR w.lease_until > :now OR CASE WHEN json_valid(w.blocker_json)
        THEN json_extract(w.blocker_json,'$.reason') IN ('sign-in','verification') END)) THEN 'stuck work leased'` : "";
  // Preserve SQL order for ties. Keep excluded rows for the preview's explanations.
  const rows = db.prepare(`
    SELECT q.*, g.company AS employer, g.priority_level,
      CASE
        -- A closed gig is no longer work, unless an earlier attempt still needs checking.
        WHEN q.needs_check = 0 AND g.status <> 'new' THEN 'gig is ' || g.status
        WHEN q.needs_check = 0 AND g.unavailable_since IS NOT NULL THEN 'listing unavailable'
        WHEN EXISTS (SELECT 1 FROM apply_platform_holds h WHERE h.platform=q.platform AND h.until > :now) THEN 'platform hold'
        WHEN q.not_before > :now THEN 'not before ' || q.not_before
        WHEN EXISTS (SELECT 1 FROM apply_queue r WHERE r.gig_key=q.gig_key AND r.state='running') THEN 'already running'
        ${lease}
      END AS reason,
      q.needs_check = 1 AND EXISTS (SELECT 1 FROM apply_attempts a WHERE a.queue_id=q.id
        AND (a.status='interrupted' OR a.outcome_unknown=1) AND a.finished_at > :since) AS counted
    FROM apply_queue q LEFT JOIN (SELECT key,company,priority_level,status,unavailable_since FROM gigs) g ON g.key=q.gig_key
    WHERE q.state IN ('queued','deferred') AND (:platform IS NULL OR q.platform=:platform)
    ORDER BY ${DRAIN_ORDER}`).all({
      now, platform: input.platform ?? null, since: new Date(Date.parse(now) - DAY_MS).toISOString(),
    }) as unknown as (ApplyQueueRow & {
      employer: string | null; priority_level: string | null; reason: string | null; counted: number;
    })[];
  // `group` counts together reasons whose words differ per employer or date.
  const skipped: { gigKey: string; reason: string; group?: string }[] = [];
  const items: { item: StoredApplyQueueItem; rankKey: readonly number[]; levelId: string | null; slot: LevelPosition["slot"];
    countedCheck: boolean; companyKey: string; remaining: number | null }[] = [];
  const plans = new Map<string, CompanySlotPlan>();
  // listSlotCandidates scans all open gigs. Group once for the entire claim.
  let grouped: ReturnType<typeof listSlotCandidates> | undefined;
  const candidates = () => (grouped ??= listSlotCandidates({ db }));
  const config = input.config ?? {};
  const levels = config.apply?.priorityLevels ?? [];
  const started = startedWithoutOutcome(db);
  for (const row of rows) {
    const item = toStored(row);
    const { gigKey, needsCheck } = item;
    const countedCheck = row.counted === 1;
    const levelId = levels.find(l => l.id === row.priority_level)?.id ?? null;
    const slot = levelId ? "level" : levels.length ? levelPosition(getGig(gigKey, { db, readOnly: !claiming }), config).slot : "none";
    // A row that needs a check is handed out to be checked, and the batch marks it.
    const unsettled = !needsCheck && started.has(gigKey) && !hasLiveReservation(db, gigKey, now);
    const reason = row.reason ?? (unsettled ? STARTED_WITHOUT_OUTCOME : input.needsCheckOnly && !countedCheck ? "platform cap reached"
      : levels.length && slot === "none" && config.apply?.unleveled === "hold" ? "unleveled: held by config"
      : input.skipReason?.(item, countedCheck));
    if (reason) {
      skipped.push({ gigKey, reason, ...(reason.startsWith("not before ") && { group: "held until a later time" }) });
      continue;
    }
    const company = row.employer ?? item.company;
    const cap = evaluateCompanyCap(company, config, { db, now, excludeGigKey: gigKey });
    if (!cap.allowed) {
      if (claiming) {
        if (cap.capReason && !cap.activeHold) recordEmployerHold(db, cap.companyKey, gigKey, now, "employer-cap", cap.capReason);
        deferForCompany(item.id, cap.nextAvailableAt!, { db, now });
      }
      skipped.push({ gigKey, reason: cap.reason!, group: "company cap reached" });
      continue;
    }
    if (!needsCheck) {
      const companySlot = checkCompanySlot(gigKey, company, config, { db, now, plans, candidates, dryRun: !claiming });
      if (!companySlot.allowed) {
        skipped.push({ gigKey, reason: companySlot.reason!, group: "company slot kept for another role" });
        continue;
      }
    }
    const meta = { payTop: item.payTop, hasDraft: item.hasDraft, createdAt: item.createdAt };
    const rankKey = input.rankKey?.(gigKey, needsCheck, meta)
      ?? (input.priority ? [input.priority(gigKey, needsCheck, meta)] : []);
    items.push({ item, rankKey, levelId, slot, countedCheck, companyKey: cap.companyKey, remaining: cap.remaining });
  }
  items.sort((a, b) => compareApplyRankKeys(a.rankKey, b.rankKey));
  return { items, skipped };
}

function claimApplyItem(db: DatabaseSync, id: number, lane: string | undefined, now: string, leaseExpiresAt: string): StoredApplyQueueItem {
  db.prepare(
    `UPDATE apply_queue SET state = 'running', attempts = attempts + 1, not_before = NULL,
       lease_owner = ?, lease_expires_at = ?, claimed_at = ?, updated_at = ?,
       claim_seq = (SELECT COALESCE(MAX(claim_seq), 0) + 1 FROM apply_queue) WHERE id = ?`,
  ).run(lane ?? null, leaseExpiresAt, now, now, id);
  return requireItem(id, { db });
}

/**
 * Puts rows that cleanup evicted back to `queued` when their gig is open and
 * now has a position (levelPosition()), for example because it gained a level.
 * A row that cleanup would evict again stays parked, and so does one parked for
 * any other reason, or whose draft the owner rejected. At most one row per gig comes
 * back, the first in drain order. `gigKeys` limits it to those gigs.
 */
export function reviveEvictedApplyItems(config: ApplyConfigSource, opts: NowOption & { gigKeys?: ReadonlySet<string> } = {}): StoredApplyQueueItem[] {
  if (!config.apply?.priorityLevels?.length) return [];
  const db = opts.db ?? getDb();
  const now = iso(opts.now);
  return withTransaction(db, () => listApplyQueue({ state: "parked" }, { db }).filter((item) => {
    if (item.lastStatus !== "skipped" || !item.lastNote?.startsWith("evicted before apply")) return false;
    if (opts.gigKeys && !opts.gigKeys.has(item.gigKey)) return false;
    const stored = getGig(item.gigKey, { db });
    if (!stored || stored.status !== "new") return false;
    // Judged by the current config, as cleanup judges a waiting row.
    const gig = refreshStoredMatch(stored, config, db);
    if (levelPosition(gig, config).slot === "none") return false;
    const draft = getDraft(item.gigKey, { db });
    if (draft?.status === "rejected") return false; // the owner turned this application down
    if (queueEvictionReason(gig, { createdAt: item.createdAt, hasDraft: draft !== undefined }, config, Date.parse(now))) return false;
    return reviveEvictedRow(db, { ...item, hasDraft: draft !== undefined }, keptDespiteRed(gig, config) ? KEPT_RED_NOTE : "back in the queue: the gig has a position now", now);
  }).map((item) => requireItem(item.id, { db })));
}

/** Claims an idle row only to record work that already happened outside the queue. */
export function claimApplyItemForReport(id: number, lane: string, opts: NowOption = {}): StoredApplyQueueItem | null {
  const db = opts.db ?? getDb();
  const now = iso(opts.now);
  return withTransaction(db, () => {
    const item = requireItem(id, { db });
    const eligible = db.prepare(
      `SELECT 1 FROM apply_queue
       WHERE id = ? AND state IN ('queued', 'parked', 'deferred') AND duplicate_of IS NULL
         AND NOT EXISTS (SELECT 1 FROM apply_queue WHERE gig_key = ? AND state = 'running')
         AND NOT EXISTS (SELECT 1 FROM applications WHERE gig_key = ?)
         AND NOT EXISTS (SELECT 1 FROM apply_attempts WHERE gig_key = ? AND status = 'submitted')`,
    ).get(id, item.gigKey, item.gigKey, item.gigKey);
    if (!eligible) return null;
    return claimApplyItem(db, id, lane, now, now);
  });
}

/**
 * Heartbeat: pushes a running item's lease out to `leaseMs` from now, so a
 * slow but live runner is not mistaken for a dead one. Returns the item,
 * or null when the caller no longer holds it (the item is not running, its
 * lease belongs to another lane, or `claimSeq` is not the item's current
 * claim). On null the caller must stop working on the item: another lane
 * has it, or it is finished.
 *
 * Pass `claimSeq` (from the item the lane was handed). The lane name alone
 * cannot tell two unnamed lanes, or two processes sharing a name, apart:
 * without the token a lane whose item was taken back and claimed again by
 * a lane of the same name would keep the other's lease alive and carry on.
 */
export function extendApplyLease(
  id: number,
  input: { lane?: string | null; leaseMs?: number; now?: string; claimSeq?: number | null } = {},
  opts: DbOption = {},
): StoredApplyQueueItem | null {
  const db = opts.db ?? getDb();
  const now = iso(input.now);
  const leaseExpiresAt = new Date(Date.parse(now) + (input.leaseMs ?? DEFAULT_APPLY_LEASE_MS)).toISOString();
  const params: (string | number | null)[] = [leaseExpiresAt, id, input.lane ?? null];
  let claimClause = "";
  if (input.claimSeq !== undefined) {
    claimClause = " AND claim_seq IS ?";
    params.push(input.claimSeq);
  }
  const result = db
    .prepare(`UPDATE apply_queue SET lease_expires_at = ? WHERE id = ? AND state = 'running' AND lease_owner IS ?${claimClause}`)
    .run(...params);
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
  /**
   * The claim the result comes from (`claimSeq` of the item the lane was
   * handed; recordApplyResult() takes it from the attempt). When given, a
   * result other than `submitted` is only applied if this is still the
   * item's current claim. This is what keeps two unnamed lanes, or two
   * processes sharing a lane name, from finishing each other's items.
   */
  claimSeq?: number | null;
  /**
   * The lane checked the site and found that no application had been sent
   * for this item. Clears the item's `needsCheck` flag whatever the status.
   * Only say so after actually looking: this is what lets other copies of
   * the role go ahead.
   */
  verifiedNotSent?: boolean;
  /**
   * The submit control was used but no confirmation was seen: an
   * application may or may not exist. Sets the item's `needsCheck` flag
   * whatever the status (other than `submitted`), and even when the result
   * is otherwise ignored. Wins over `verifiedNotSent`.
   */
  outcomeUnknown?: boolean;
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

/**
 * An application that may still become a submission, or may already be
 * one: being worked on, waiting to be, filled and waiting to be sent, or
 * abandoned by a lane that died with nobody having verified the outcome
 * since (`needsCheck`, in whatever state the item now is).
 */
function isInFlight(item: StoredApplyQueueItem): boolean {
  return (
    item.needsCheck ||
    item.state === "running" ||
    item.state === "queued" ||
    item.state === "deferred" ||
    (item.state === "parked" && item.lastStatus === "filled")
  );
}

const isSubmitted = (item: StoredApplyQueueItem): boolean => item.state === "done" && item.lastStatus === "submitted";

function hasSubmittedAttempt(db: DatabaseSync, id: number): boolean {
  return db.prepare("SELECT 1 FROM apply_attempts WHERE queue_id = ? AND status = 'submitted' LIMIT 1").get(id) !== undefined;
}

/** Finishes an item as submitted and settles the items waiting on it. */
export function finishAsSubmitted(db: DatabaseSync, id: number, now: string, note: string): StoredApplyQueueItem {
  db.prepare(
    `UPDATE apply_queue SET state = 'done', last_status = 'submitted', needs_check = 0, not_before = NULL, duplicate_of = NULL,
       last_note = ?, lease_owner = NULL, lease_expires_at = NULL, updated_at = ? WHERE id = ?`,
  ).run(note, now, id);
  settleDuplicatesOf(db, id, now);
  return requireItem(id, { db });
}

const FROM_RESULT_LOG = "finished from the result log: an attempt on this item was recorded as submitted";

/**
 * A `submitted` attempt is final whatever the queue row says. A lane that
 * logged its submission with finishApplyAttempt() and died before
 * completeApplyItem() leaves an item that is not `done`/`submitted` with a
 * submitted attempt behind it; this finishes every such item as submitted
 * (clearing `needsCheck`, settling what was parked behind it) and returns
 * them. nextApplyItem() runs it before every claim.
 */
export function reconcileSubmittedApplyItems(now?: string, opts: DbOption = {}): StoredApplyQueueItem[] {
  const db = opts.db ?? getDb();
  const nowIso = iso(now);
  return withTransaction(db, () => {
    const rows = db
      .prepare(
        `SELECT q.id FROM apply_queue q
         WHERE NOT (q.state = 'done' AND q.last_status IS 'submitted')
           AND EXISTS (SELECT 1 FROM apply_attempts a WHERE a.queue_id = q.id AND a.status = 'submitted')
         ORDER BY q.id`,
      )
      .all() as unknown as { id: number }[];
    return rows.map(({ id }) => finishAsSubmitted(db, id, nowIso, FROM_RESULT_LOG));
  });
}

/**
 * An application for `gigKey` was recorded (by the owner, an agent's
 * `record_application`, an import or a confirmation mail), so none of its
 * queue rows may be sent again (PANT-3180). Every row for the gig, on any
 * platform, that is not running and not already finished (or finished
 * with `needsCheck` still set) moves to `done`/`submitted`, with a note
 * carrying the submission time and the evidence. A running row is left to
 * its lane: it is either the lane recording this very submission, or one
 * whose late result applyOverview() keeps out of `awaitingSend`. Returns
 * the rows it closed.
 */
export function closeApplyItemsForRecordedSubmission(
  gigKey: string,
  input: { submittedAt: string; evidence?: string | null },
  opts: NowOption = {},
): StoredApplyQueueItem[] {
  const db = opts.db ?? getDb();
  const now = iso(opts.now);
  const evidence = input.evidence?.trim();
  const note = `closed: an application for this gig was recorded as submitted at ${iso(input.submittedAt)}${evidence ? ` (evidence: ${evidence})` : ""}`;
  return withTransaction(db, () => {
    const rows = db
      .prepare(
        `SELECT id FROM apply_queue
         WHERE gig_key = ? AND state <> 'running' AND (state <> 'done' OR needs_check = 1)
           AND NOT (state = 'done' AND last_status IS 'submitted')
         ORDER BY id`,
      )
      .all(gigKey) as unknown as { id: number }[];
    return rows.map(({ id }) => finishAsSubmitted(db, id, now, note));
  });
}

const FROM_APPLICATIONS = "the application this gig had recorded";

/**
 * Closes the queue rows of every gig that already has a recorded
 * application and a parked (or needs-check) row, the rows no claim would
 * look at again (left open before PANT-3180, or parked by a lane that was
 * running when the application was recorded). Queued and deferred rows are
 * left to the claim-time duplicate check, which logs them as duplicates.
 * Run before every claim with reconcileSubmittedApplyItems().
 */
export function reconcileRecordedApplications(now?: string, opts: DbOption = {}): StoredApplyQueueItem[] {
  const db = opts.db ?? getDb();
  return withTransaction(db, () => {
    const gigs = db
      .prepare(
        `SELECT DISTINCT q.gig_key AS gig_key, a.submitted_at AS submitted_at FROM apply_queue q JOIN applications a ON a.gig_key = q.gig_key
         WHERE q.state = 'parked' OR (q.state = 'done' AND q.needs_check = 1 AND q.last_status IS NOT 'submitted')
         ORDER BY q.gig_key`,
      )
      .all() as unknown as { gig_key: string; submitted_at: string }[];
    return gigs.flatMap((gig) => closeApplyItemsForRecordedSubmission(gig.gig_key, { submittedAt: gig.submitted_at, evidence: FROM_APPLICATIONS }, { db, now }));
  });
}

/** Sets the sticky flag on an item that is not already known to be submitted. */
function flagNeedsCheck(db: DatabaseSync, id: number): void {
  db.prepare("UPDATE apply_queue SET needs_check = 1 WHERE id = ? AND NOT (state = 'done' AND last_status IS 'submitted')").run(id);
}

/**
 * Flags an item `needsCheck`: an application for it may exist and nobody
 * has verified it. For the caller that used a submit control and saw no
 * confirmation but has no result to complete the item with (its attempt
 * was already written off). A submitted item is left alone. Returns the item.
 */
export function markApplyItemNeedsCheck(id: number, opts: DbOption = {}): StoredApplyQueueItem {
  const db = opts.db ?? getDb();
  return withTransaction(db, () => {
    requireItem(id, { db });
    flagNeedsCheck(db, id);
    return requireItem(id, { db });
  });
}

/**
 * The owner says "I sent this one by hand" or "I checked, it went
 * through". Moves an item that is not running to `done`/`submitted`,
 * clears `needsCheck`, finishes the items parked as `duplicate-pending`
 * behind it as duplicates, and writes a `submitted` attempt to the result
 * log (lane "owner", no driver, `confirmation` defaulting to "confirmed by
 * the owner"), so the application counts against the platform's daily cap
 * like any other. An item already recorded as submitted is returned as it
 * is, with nothing written. Throws for a running item: its lane must
 * finish or lose its lease first.
 *
 * This writes the queue and the result log only. Recording the
 * application itself (`applications`, the gig's status) is
 * recordApplication()'s job, for the caller.
 */
export function markApplyItemSent(id: number, opts: NowOption & { confirmation?: string } = {}): StoredApplyQueueItem {
  const db = opts.db ?? getDb();
  const now = iso(opts.now);
  return withTransaction(db, () => {
    const item = requireItem(id, { db });
    if (isSubmitted(item)) return item;
    if (item.state === "running") {
      throw new Error(`gigradar store: apply_queue item ${id} is running; it cannot be marked as sent until its attempt ends`);
    }
    const confirmation = opts.confirmation?.trim() || "confirmed by the owner";
    // A lane working on this gig's copy on another platform must not send
    // it now. Its claim is revoked: its heartbeat returns null, its result
    // is ignored, and once its lease runs out the copy is recovered and
    // closed as a duplicate of this one.
    db.prepare("UPDATE apply_queue SET claim_seq = (SELECT COALESCE(MAX(claim_seq), 0) + 1 FROM apply_queue), lease_owner = NULL WHERE gig_key = ? AND id <> ? AND state = 'running'").run(item.gigKey, id);
    const attemptId = startApplyAttempt({ queueId: id, gigKey: item.gigKey, platform: item.platform, driverId: null, lane: "owner", claimSeq: item.claimSeq }, { db, now });
    finishApplyAttempt(attemptId, { status: "submitted", confirmation, reasons: ["marked as sent by the owner"] }, { db, now });
    return finishAsSubmitted(db, id, now, confirmation);
  });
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
  if (pending.length === 0) return [];
  if (isSubmitted(other)) {
    const finish = db.prepare("UPDATE apply_queue SET state = 'done', last_status = 'duplicate', updated_at = ? WHERE id = ?");
    for (const row of pending) finish.run(now, row.id);
    return [];
  }
  if (isInFlight(other)) return [];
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
 * - Any other result is applied only to an item that is `running`, whose
 *   current claim is `claimSeq` (when given) and whose lease `lane` holds
 *   (when given). Otherwise nothing changes and the outcome says `ignored`
 *   with the reason: a lane that lost its claim cannot requeue or finish an
 *   item another lane now holds.
 * - `needsCheck` is cleared only by `submitted`, by a `duplicate` that
 *   finishes the item, or by `verifiedNotSent: true`. Every other result
 *   leaves it set: a lane that could not verify what the dead lane did
 *   (`failed`, `rate-limited`, `needs-answer`, `blocked`, ...) must not
 *   erase the warning for the next one. `filled`, `closed` and `skipped`
 *   keep it too unless reported with `verifiedNotSent`: on their own they
 *   say what this lane did, not what the dead one had done.
 * - `outcomeUnknown: true` SETS `needsCheck` (submit was clicked, nothing
 *   was seen), whatever the status and even when the result is ignored.
 * - `failed` that goes back to the queue waits FAILED_RETRY_BACKOFF_MS
 *   times the attempt count first.
 * - `rate-limited` holds the item until `notBefore` (default 24h on) and
 *   does not count the attempt.
 * - `duplicate` with `duplicateOf` naming an item still in flight parks
 *   this one as `duplicate-pending` (attempt not counted) until that item
 *   is settled. Naming an item that ended without a submission sends this
 *   one back to `queued` after FAILED_RETRY_BACKOFF_MS, never claimable at
 *   once, so a caller that keeps finding the same match cannot spin.
 */
export function completeApplyItem(id: number, result: CompleteApplyItemInput, opts: NowOption = {}): CompleteApplyItemOutcome {
  const db = opts.db ?? getDb();
  const now = iso(opts.now);
  return withTransaction(db, () => {
    const item = requireItem(id, { db });
    const unknown = result.outcomeUnknown === true && result.status !== "submitted";
    const ignore = (reason: string): CompleteApplyItemOutcome => {
      // Even a result that may not change the item still tells us an application may exist.
      if (unknown) flagNeedsCheck(db, id);
      return { item: unknown ? requireItem(id, { db }) : item, ignored: true, reason, released: [] };
    };
    const write = (
      state: ApplyQueueState,
      lastStatus: ApplyQueueLastStatus,
      extra: { attempts?: number; notBefore?: string | null; duplicateOf?: number | null } = {},
    ) => {
      // Only a result that settles whether an application went out clears the flag; one that used submit blind sets it.
      const verified = result.verifiedNotSent === true || lastStatus === "submitted" || (lastStatus === "duplicate" && state === "done");
      // A lane that reports its own attempt as interrupted does not know how far it got either.
      const needsCheck = unknown || lastStatus === "interrupted" ? 1 : verified ? 0 : null;
      db.prepare(
        `UPDATE apply_queue SET state = ?, attempts = ?, not_before = ?, last_status = ?, last_note = ?, duplicate_of = ?,
           needs_check = COALESCE(?, needs_check),
           lease_owner = NULL, lease_expires_at = NULL, updated_at = ? WHERE id = ?`,
      ).run(
        state,
        extra.attempts ?? item.attempts,
        extra.notBefore ?? null,
        lastStatus,
        result.note ?? null,
        extra.duplicateOf ?? null,
        needsCheck,
        now,
        id,
      );
      const released = settleDuplicatesOf(db, id, now);
      return { item: requireItem(id, { db }), ignored: false, reason: null, released };
    };

    if (isSubmitted(item)) {
      return ignore(`item ${id} is done: its submission is already recorded`);
    }
    if (result.status === "submitted") return write("done", "submitted");

    if (item.state !== "running") {
      return ignore(`item ${id} is ${item.state}${item.lastStatus ? ` (${item.lastStatus})` : ""}, not running: a late "${result.status}" does not change it`);
    }
    if (result.claimSeq !== undefined && (result.claimSeq ?? null) !== item.claimSeq) {
      return ignore(
        `item ${id} has been claimed again since (its current claim is ${item.claimSeq ?? "none"}, not ${result.claimSeq ?? "none"}): ` +
          `a "${result.status}" from an earlier claim does not change it`,
      );
    }
    if (result.lane !== undefined && (result.lane ?? null) !== item.leaseOwner) {
      return ignore(`item ${id}'s lease is held by ${item.leaseOwner ?? "an unnamed lane"}, not ${result.lane ?? "an unnamed lane"}`);
    }

    const uncounted = Math.max(0, item.attempts - 1);
    if (result.status === "duplicate" && result.duplicateOf != null && result.duplicateOf !== id) {
      let other = getApplyItem(result.duplicateOf, { db });
      // The result log outranks the queue row: a submitted attempt means the other item was sent.
      if (other && !isSubmitted(other) && hasSubmittedAttempt(db, other.id)) other = finishAsSubmitted(db, other.id, now, FROM_RESULT_LOG);
      if (other && !isSubmitted(other) && isInFlight(other)) {
        return write("parked", "duplicate-pending", { attempts: uncounted, duplicateOf: other.id });
      }
      if (other && !isSubmitted(other)) {
        // The match ended without a submission between the check and this call: not a duplicate after all.
        // Back to the queue, but never claimable at once: the caller's check may find the same match again.
        const notBefore = new Date(Date.parse(now) + FAILED_RETRY_BACKOFF_MS).toISOString();
        return write("queued", "duplicate", { attempts: uncounted, notBefore });
      }
      return write("done", "duplicate", { duplicateOf: other?.id ?? null });
    }

    const state = queueStateForStatus(result.status, item.attempts, result.maxAttempts);
    if (result.status === "rate-limited") {
      const notBefore = iso(result.notBefore ?? new Date(Date.parse(now) + DAY_MS).toISOString());
      return write(state, result.status, { attempts: uncounted, notBefore });
    }
    if (result.status === "blocked" && result.notBefore) {
      return write("deferred", result.status, { attempts: uncounted, notBefore: iso(result.notBefore) });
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

/**
 * Sets the platform's hold to end exactly at `until`, shorter or longer than
 * any hold it had (PANT-3121): a valid observed hit closes the platform until
 * its stated reset, not later. deferPlatform() only ever lengthens a hold.
 * Returns how many items wait behind the hold.
 */
export function setPlatformHold(platform: string, until: string, opts: NowOption = {}): number {
  const db = opts.db ?? getDb();
  const untilIso = iso(until);
  const now = iso(opts.now);
  return withTransaction(db, () => {
    db.prepare(
      `INSERT INTO apply_platform_holds (platform, until, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(platform) DO UPDATE SET until = excluded.until, updated_at = excluded.updated_at`,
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

/** Latest fresh browser budget per platform, plus platforms on an active hold. */
export function listApplyPlatformSignals(now: string, opts: DbOption = {}): {
  platform: string;
  reserveSlots: number | null;
  observedAt: string | null;
}[] {
  const db = opts.db ?? getDb();
  const cutoff = new Date(Date.parse(now) - 86_400_000).toISOString();
  return db.prepare(`
    WITH budgets AS (
      SELECT platform, reserve_slots, observed_at,
        ROW_NUMBER() OVER (PARTITION BY platform ORDER BY observed_at DESC, rowid DESC) AS rank
      FROM apply_browser_reports
      WHERE reserve_slots IS NOT NULL AND observed_at > ?
    )
    SELECT platform, reserve_slots AS reserveSlots, observed_at AS observedAt
    FROM budgets WHERE rank = 1
    UNION ALL
    SELECT platform, NULL, NULL FROM apply_platform_holds h
    WHERE until > ? AND NOT EXISTS (SELECT 1 FROM budgets b WHERE b.platform = h.platform)
  `).all(cutoff, now) as unknown as { platform: string; reserveSlots: number | null; observedAt: string | null }[];
}

/**
 * Lifts a platform's hold early (the person knows the limit has reset).
 * The platform's items that were deferred by the rate limit lose their own
 * `not_before` as well, so they are claimable again at once instead of
 * waiting out the rest of the day. Returns whether there was a hold.
 */
export function clearPlatformHold(platform: string, opts: DbOption = {}): boolean {
  const db = opts.db ?? getDb();
  return withTransaction(db, () => {
    const had = Number(db.prepare("DELETE FROM apply_platform_holds WHERE platform = ?").run(platform).changes) > 0;
    db.prepare("UPDATE apply_queue SET not_before = NULL WHERE platform = ? AND state = 'deferred' AND last_status = 'rate-limited'").run(platform);
    return had;
  });
}

/**
 * Crash recovery: a `running` item whose lease has expired was abandoned by
 * a lane that died (or stopped sending extendApplyLease()). It goes back to
 * `queued` with `last_status` `interrupted` (or to `parked` once it has
 * been claimed `maxAttempts` times, so an item that kills its runner is not
 * retried forever). Returns the recovered items; each has `needsCheck:
 * true`, and keeps it through later claims, results and requeues until the
 * outcome is verified (see completeApplyItem()): the lane may have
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
      `UPDATE apply_queue SET state = ?, last_status = 'interrupted', last_note = ?, needs_check = 1,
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

/**
 * Parked for an answer, and every question it was waiting on is answered.
 * A dismissed question was never answered: the form still cannot be
 * completed, so an item waiting on one stays parked just as it does for an
 * open one.
 */
const ANSWERED_AND_PARKED = `q.state = 'parked' AND q.last_status = 'needs-answer'
  AND NOT EXISTS (
    SELECT 1 FROM needs_answer_gigs l JOIN needs_answer n ON n.id = l.needs_answer_id
    WHERE l.gig_key = q.gig_key AND l.platform = q.platform AND n.status <> 'answered')`;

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
 * still open or dismissed. Items parked for any other reason (`filled`,
 * `blocked`, `needs-human`, ...) are never touched, and `needsCheck` is
 * kept. Returns the requeued items.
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
 * those parked as `needs-answer` whose questions are all answered go back
 * to `queued`. An item with a question still open, or dismissed, stays
 * parked. Nothing parked for another reason is touched; use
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
 *
 * `needsCheck` is kept unless `verifiedNotSent: true` is passed: that is
 * the owner saying "I checked the site, it was not sent", and it clears
 * the flag, so the item is handed out as an ordinary one and stops
 * counting against its platform's daily cap.
 */
export function requeueApplyItem(id: number, opts: NowOption & { verifiedNotSent?: boolean } = {}): StoredApplyQueueItem {
  const db = opts.db ?? getDb();
  const now = iso(opts.now);
  return withTransaction(db, () => {
    const item = requireItem(id, { db });
    if (item.state === "running") throw new Error(`gigradar store: apply_queue item ${id} is running; it cannot be requeued until its attempt ends`);
    if (item.state === "done" && item.lastStatus === "submitted") {
      throw new Error(`gigradar store: apply_queue item ${id} is already submitted; it cannot be requeued`);
    }
    db.prepare(
      `UPDATE apply_queue SET state = 'queued', attempts = 0, not_before = NULL, duplicate_of = NULL,
         needs_check = CASE WHEN ? = 1 THEN 0 ELSE needs_check END, updated_at = ? WHERE id = ?`,
    ).run(opts.verifiedNotSent === true ? 1 : 0, now, id);
    return requireItem(id, { db });
  });
}

/** How long a `duplicate-pending` item waits on an earlier copy that sits untouched in the queue before it is released. */
export const DUPLICATE_PENDING_STALE_MS = 7 * DAY_MS;

/**
 * A `duplicate-pending` item waits for the earlier copy to be settled. If
 * that copy sits `queued` or `deferred` on a platform nobody drains any
 * more, it never is. This releases (back to `queued`) the pending items
 * whose earlier copy has not been touched for `staleMs` (default 7 days),
 * is not running, and is not flagged `needsCheck`. That is safe: nothing
 * was sent for the earlier copy, and if it is ever claimed after the
 * released one was submitted, the duplicate check finishes it as a
 * duplicate.
 *
 * Never released this way: an item waiting on a copy that is `filled` and
 * waiting to be sent, or flagged `needsCheck`. Either may be (or become) a
 * real application at any moment; those wait for the person, and show in
 * listApplyQueue() as `duplicate-pending` with `duplicateOf`.
 */
export function releaseStaleDuplicatePending(now?: string, opts: DbOption & { staleMs?: number } = {}): StoredApplyQueueItem[] {
  const db = opts.db ?? getDb();
  const nowIso = iso(now);
  const cutoff = new Date(Date.parse(nowIso) - (opts.staleMs ?? DUPLICATE_PENDING_STALE_MS)).toISOString();
  return withTransaction(db, () => {
    const rows = db
      .prepare(
        `SELECT p.id, o.id AS other FROM apply_queue p JOIN apply_queue o ON o.id = p.duplicate_of
         WHERE p.state = 'parked' AND p.last_status = 'duplicate-pending'
           AND o.state IN ('queued', 'deferred') AND o.needs_check = 0 AND o.updated_at <= ?
         ORDER BY p.id`,
      )
      .all(cutoff) as unknown as { id: number; other: number }[];
    const release = db.prepare(
      `UPDATE apply_queue SET state = 'queued', last_status = NULL, duplicate_of = NULL, not_before = NULL, last_note = ?, updated_at = ? WHERE id = ?`,
    );
    return rows.map((row) => {
      release.run(`released: the earlier application (queue item ${row.other}) has sat in the queue untouched since before ${cutoff}`, nowIso, row.id);
      return requireItem(row.id, { db });
    });
  });
}
