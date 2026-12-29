// Persistence for the apply result log (PANT-1868): one apply_attempts row
// per try at a posting, inserted when the attempt starts and updated once
// when it ends, never deleted. A run that dies leaves `running` rows behind;
// markInterruptedAttempts() turns those into `interrupted` so a restart
// knows what was touched. The per-platform daily count is read from this
// log (countAttemptsSince()), there is no separate counter.
//
// answers_used holds question labels and where each answer came from. An
// answer value is never written here.
import { getDb, withTransaction } from "./db.js";
import type { DbOption } from "./gigs.js";
import { APPLY_ATTEMPT_STATUSES, type ApplyAnswerUsed, type ApplyAttemptStatus, type StoredApplyAttempt } from "./types.js";

interface ApplyAttemptRow {
  id: number;
  queue_id: number | null;
  gig_key: string;
  platform: string;
  driver_id: string | null;
  lane: string | null;
  status: ApplyAttemptStatus | "running";
  started_at: string;
  finished_at: string | null;
  resume_used: string | null;
  answers_used: string | null;
  confirmation: string | null;
  reasons: string | null;
  claim_seq: number | null;
  outcome_unknown: number;
}

function toStored(row: ApplyAttemptRow): StoredApplyAttempt {
  return {
    id: row.id,
    queueId: row.queue_id,
    gigKey: row.gig_key,
    platform: row.platform,
    driverId: row.driver_id,
    lane: row.lane,
    status: row.status,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
    resumeUsed: row.resume_used,
    answersUsed: row.answers_used === null ? null : (JSON.parse(row.answers_used) as ApplyAnswerUsed[]),
    confirmation: row.confirmation,
    reasons: row.reasons === null ? [] : (JSON.parse(row.reasons) as string[]),
    claimSeq: row.claim_seq,
    outcomeUnknown: row.outcome_unknown === 1,
  };
}

function iso(value: string | undefined): string {
  return (value === undefined ? new Date() : new Date(value)).toISOString();
}

/** The moment an attempt counts for: when it ended, or when it started while it is still running. */
const ATTEMPT_TIME = "COALESCE(finished_at, started_at)";

type NowOption = DbOption & { now?: string };

export interface StartApplyAttemptInput {
  /** The apply_queue item this attempt works on; omitted for an attempt made outside the queue. */
  queueId?: number | null;
  gigKey: string;
  platform: string;
  driverId?: string | null;
  lane?: string | null;
  resumeUsed?: string | null;
  /**
   * The claim this attempt is made under: `claimSeq` of the item the lane
   * was handed. Omitted: read from the queue item as it is right now,
   * which is the caller's claim as long as the attempt is started straight
   * after claiming. A lane that may start its attempt late should pass it.
   */
  claimSeq?: number | null;
}

export interface FinishApplyAttemptInput {
  status: ApplyAttemptStatus;
  /** What was observed after sending. Required for `submitted`. */
  confirmation?: string | null;
  reasons?: string[];
  /** Question labels and answer sources. Anything else on these objects is dropped, never stored. */
  answersUsed?: ApplyAnswerUsed[] | null;
  /** Overrides the resume recorded at the start, when the choice was made during the attempt. */
  resumeUsed?: string | null;
  /**
   * The submit control was used and no confirmation was seen. Recorded on
   * the attempt so it counts against the platform's daily cap like an
   * interrupted one, until the item is verified as not sent.
   */
  outcomeUnknown?: boolean;
}

/** One attempt by id. */
export function getApplyAttempt(id: number, opts: DbOption = {}): StoredApplyAttempt | undefined {
  const db = opts.db ?? getDb();
  const row = db.prepare("SELECT * FROM apply_attempts WHERE id = ?").get(id) as ApplyAttemptRow | undefined;
  return row ? toStored(row) : undefined;
}

/**
 * Writes the `running` row for an attempt that is about to touch a posting.
 * Returns its id. For an attempt on a queue item the row records which
 * claim of the item it belongs to. Pass the claimed item's `claimSeq`.
 * Without it, a named lane that holds the lease right now adopts the
 * current claim; any other caller's attempt is logged but can never change
 * the item. recordApplyResult() only lets an attempt change the queue item
 * while its claim is still the item's claim. Throws when the item does not
 * exist or is a different gig or platform.
 */
/** The claim token of an attempt that could not show it holds its item. Matches no claim. */
export const NO_CLAIM = -1;

export function startApplyAttempt(input: StartApplyAttemptInput, opts: NowOption = {}): number {
  const db = opts.db ?? getDb();
  return withTransaction(db, () => {
    let claimSeq = input.claimSeq ?? null;
    if (input.queueId != null) {
      const row = db.prepare("SELECT gig_key, platform, claim_seq, lease_owner, state FROM apply_queue WHERE id = ?").get(input.queueId) as
        | { gig_key: string; platform: string; claim_seq: number | null; lease_owner: string | null; state: string }
        | undefined;
      if (!row) throw new Error(`gigradar store: no apply_queue item with id ${input.queueId}`);
      if (row.gig_key !== input.gigKey || row.platform !== input.platform) {
        throw new Error(`gigradar store: apply_queue item ${input.queueId} is ${row.gig_key} on ${row.platform}, not ${input.gigKey} on ${input.platform}`);
      }
      if (input.claimSeq === undefined) {
        // Without the claim's token the only evidence of ownership is the
        // lane name, so the current claim is adopted only for a named lane
        // that holds the lease right now. Anyone else gets a token that
        // matches no claim: the attempt is logged, and its result can never
        // change an item another lane may be working on.
        const holdsLease = row.state === "running" && input.lane != null && input.lane !== "" && row.lease_owner === input.lane;
        claimSeq = holdsLease ? row.claim_seq : NO_CLAIM;
      }
    }
    const result = db
      .prepare(
        `INSERT INTO apply_attempts (queue_id, gig_key, platform, driver_id, lane, status, started_at, resume_used, claim_seq)
         VALUES (?, ?, ?, ?, ?, 'running', ?, ?, ?)`,
      )
      .run(
        input.queueId ?? null,
        input.gigKey,
        input.platform,
        input.driverId ?? null,
        input.lane ?? null,
        iso(opts.now),
        input.resumeUsed ?? null,
        claimSeq,
      );
    return Number(result.lastInsertRowid);
  });
}

/**
 * Ends an attempt with its terminal status. An attempt ends once: a second
 * result for a finished attempt throws. The exception is an attempt that
 * markInterruptedAttempts() gave up on while it was only slow: it may still
 * record what it then observed, so a real submission is never lost.
 * `submitted` requires the confirmation that was observed; a form that was
 * filled and sent with nothing seen afterwards is not a known submission.
 */
export function finishApplyAttempt(id: number, result: FinishApplyAttemptInput, opts: NowOption = {}): StoredApplyAttempt {
  const db = opts.db ?? getDb();
  if (!(APPLY_ATTEMPT_STATUSES as readonly string[]).includes(result.status)) {
    throw new Error(`gigradar store: "${String(result.status)}" is not a terminal apply attempt status`);
  }
  const confirmation = result.confirmation?.trim() || null;
  if (result.status === "submitted" && !confirmation) {
    throw new Error(
      'gigradar store: an attempt is recorded as "submitted" only with the confirmation that was observed; ' +
        'without one, record "filled" (or "failed") instead',
    );
  }
  // Rebuilt field by field so an answer value riding along on the input can never reach the row.
  const answersUsed = result.answersUsed?.map((a) => ({ label: String(a.label), source: String(a.source) })) ?? null;
  return withTransaction(db, () => {
    const existing = getApplyAttempt(id, { db });
    if (!existing) throw new Error(`gigradar store: no apply attempt with id ${id}`);
    if (existing.status !== "running" && existing.status !== "interrupted") {
      throw new Error(`gigradar store: apply attempt ${id} already finished as "${existing.status}"`);
    }
    db.prepare(
      `UPDATE apply_attempts SET status = ?, finished_at = ?, resume_used = COALESCE(?, resume_used),
         answers_used = ?, confirmation = ?, reasons = ?, outcome_unknown = ? WHERE id = ?`,
    ).run(
      result.status,
      iso(opts.now),
      result.resumeUsed ?? null,
      answersUsed === null ? null : JSON.stringify(answersUsed),
      confirmation,
      JSON.stringify(result.reasons ?? []),
      result.outcomeUnknown === true && result.status !== "submitted" ? 1 : 0,
      id,
    );
    return getApplyAttempt(id, { db })!;
  });
}

/**
 * Crash recovery: every attempt still `running` that started more than
 * `olderThanMs` before `now` becomes `interrupted`. Returns them.
 *
 * - `queueIds` limits this to the attempts of those queue items (used with
 *   `olderThanMs: 0` right after their leases were found expired).
 * - `detached: true` limits it to attempts no running queue item stands
 *   behind: made outside the queue (`queue_id` NULL), or whose queue item
 *   is no longer `running`. An attempt whose item is still running under a
 *   live lease is left alone however old it is.
 */
export function markInterruptedAttempts(
  now: string | undefined,
  olderThanMs: number,
  opts: DbOption & { queueIds?: number[]; detached?: boolean } = {},
): StoredApplyAttempt[] {
  const db = opts.db ?? getDb();
  const nowIso = iso(now);
  if (opts.queueIds?.length === 0) return [];
  const cutoff = new Date(Date.parse(nowIso) - olderThanMs).toISOString();
  return withTransaction(db, () => {
    const params: (string | number)[] = [cutoff];
    let extra = "";
    if (opts.queueIds) {
      extra += ` AND queue_id IN (${opts.queueIds.map(() => "?").join(", ")})`;
      params.push(...opts.queueIds);
    }
    if (opts.detached) {
      extra += " AND (queue_id IS NULL OR NOT EXISTS (SELECT 1 FROM apply_queue q WHERE q.id = apply_attempts.queue_id AND q.state = 'running'))";
    }
    const stale = db
      .prepare(`SELECT id FROM apply_attempts WHERE status = 'running' AND started_at <= ?${extra} ORDER BY id`)
      .all(...params) as unknown as { id: number }[];
    const update = db.prepare(
      "UPDATE apply_attempts SET status = 'interrupted', finished_at = ?, reasons = ? WHERE id = ? AND status = 'running'",
    );
    return stale.map(({ id }) => {
      update.run(nowIso, JSON.stringify(["the process ended before this attempt reported a result"]), id);
      return getApplyAttempt(id, { db })!;
    });
  });
}

/**
 * How many of a platform's attempts ended (or, for `running`, started)
 * strictly after `sinceIso` with one of `statuses`. The rolling daily count
 * behind the rate limits is this with `["submitted"]` and now minus 24h.
 */
export function countAttemptsSince(
  platform: string,
  sinceIso: string,
  statuses: readonly (ApplyAttemptStatus | "running")[],
  opts: DbOption = {},
): number {
  if (statuses.length === 0) return 0;
  const db = opts.db ?? getDb();
  const row = db
    .prepare(
      `SELECT COUNT(*) AS total FROM apply_attempts
       WHERE platform = ? AND ${ATTEMPT_TIME} > ? AND status IN (${statuses.map(() => "?").join(", ")})`,
    )
    .get(platform, iso(sinceIso), ...statuses) as { total: number };
  return row.total;
}

/**
 * When each application counted against a platform's daily cap was sent,
 * strictly after `sinceIso`, oldest first; its length is the count. The
 * platform's own limit does not care how an application was sent, so this
 * is wider than countAttemptsSince(platform, since, ["submitted"]). One
 * entry per gig, from any of:
 *
 * 1. an attempt on the platform that ended `submitted`;
 * 2. an attempt on the platform that ended `interrupted` (its lane died,
 *    perhaps after sending), or that was recorded with `outcomeUnknown`
 *    (submit was used, no confirmation seen), for as long as nobody has verified that nothing
 *    was sent: its queue item still has `needs_check` set, or was finished
 *    as `submitted` or as a `duplicate`. The time used is when the attempt
 *    was marked interrupted. It stops counting once the item is reported
 *    with `verifiedNotSent` (a result, or requeueApplyItem()). Counting an
 *    application that may not exist costs a slot for a day; not counting
 *    one that does overshoots the platform's limit;
 * 3. a recorded application (`applications`) whose `channel` IS the
 *    platform id, e.g. one sent by hand and recorded with channel
 *    "linkedin-easy-apply". The mapping is exact string equality: an
 *    application recorded under any other channel name ("manual",
 *    "unknown") cannot be attributed to a platform and is not counted.
 *
 * A gig that appears in more than one of these is counted once, at its
 * earliest time.
 */
export function platformSubmissionTimes(platform: string, sinceIso: string, opts: DbOption & { through?: string } = {}): string[] {
  const db = opts.db ?? getDb();
  const since = iso(sinceIso);
  const rows = db
    .prepare(
      `SELECT gig_key, MIN(t) AS t FROM (
         SELECT gig_key, finished_at AS t FROM apply_attempts
           WHERE platform = ? AND status = 'submitted' AND finished_at > ?
         UNION ALL
         SELECT a.gig_key, a.finished_at AS t FROM apply_attempts a JOIN apply_queue q ON q.id = a.queue_id
           WHERE a.platform = ? AND (a.status = 'interrupted' OR a.outcome_unknown = 1) AND a.finished_at > ?
             AND (q.needs_check = 1 OR (q.state = 'done' AND q.last_status IN ('submitted', 'duplicate')))
         UNION ALL
         SELECT gig_key, submitted_at AS t FROM applications WHERE channel = ? AND submitted_at > ?
       ) WHERE (? IS NULL OR t <= ?) GROUP BY gig_key ORDER BY t, gig_key`,
    )
    .all(platform, since, platform, since, platform, since, opts.through ?? null, opts.through ?? null) as unknown as { t: string }[];
  return rows.map((r) => r.t);
}

/**
 * Every application known to be sent, as (gig_key, platform, t): each
 * attempt that ended `submitted`, plus each recorded application
 * (`applications`) with no such attempt, whose platform is its `channel`.
 * Most applications are recorded directly, without an attempt (#463). An
 * application with no known send date (`date_known = 0`) is left out: its
 * stored time is when gigradar first saw it.
 */
const SUBMISSIONS = `
  SELECT gig_key, platform, ${ATTEMPT_TIME} AS t FROM apply_attempts WHERE status = 'submitted'
  UNION ALL
  SELECT gig_key, channel AS platform, submitted_at AS t FROM applications a
    WHERE date_known = 1
      AND NOT EXISTS (SELECT 1 FROM apply_attempts s WHERE s.gig_key = a.gig_key AND s.status = 'submitted')`;

export interface ApplyTallyRow {
  /** UTC date (YYYY-MM-DD) the attempts ended on. Only present with `byDay`. */
  day?: string;
  platform: string;
  status: ApplyAttemptStatus | "running";
  count: number;
}

/**
 * Counts by platform and status (and by UTC day with `byDay`), optionally
 * only after `sinceIso`. Sorted by day, platform, status. `submitted`
 * counts applications sent, recorded with or without an attempt, each gig
 * once (once per day with `byDay`, under the platform it was first sent
 * on); every other status counts attempts.
 */
export function applyTally(filter: { sinceIso?: string; untilIso?: string; byDay?: boolean } = {}, opts: DbOption = {}): ApplyTallyRow[] {
  const db = opts.db ?? getDb();
  const since = filter.sinceIso === undefined ? [] : [iso(filter.sinceIso)];
  // Bounded windows include local midnight. Keep the legacy exclusive cursor.
  const clauses = since.length ? [filter.untilIso ? "t >= ?" : "t > ?"] : [];
  if (filter.untilIso !== undefined) {
    clauses.push("t < ?");
    since.push(iso(filter.untilIso));
  }
  const after = clauses.length ? "WHERE " + clauses.join(" AND ") : "";
  const group = filter.byDay ? "day, platform, status" : "platform, status";
  const rows = db
    .prepare(
      `SELECT ${filter.byDay ? "substr(t, 1, 10) AS day, " : ""}platform, status, COUNT(*) AS count FROM (
         SELECT * FROM (SELECT platform, status, ${ATTEMPT_TIME} AS t FROM apply_attempts WHERE status <> 'submitted') ${after}
         UNION ALL
         SELECT platform, 'submitted' AS status, MIN(t) AS t FROM (${SUBMISSIONS}) ${after}
           GROUP BY gig_key${filter.byDay ? ", substr(t, 1, 10)" : ""}
       ) GROUP BY ${group} ORDER BY ${group}`,
    )
    .all(...since, ...since) as unknown as ApplyTallyRow[];
  return rows.map((r) => ({ ...(filter.byDay ? { day: r.day } : {}), platform: r.platform, status: r.status, count: r.count }));
}

/**
 * Applications sent on the UTC day `at` falls in, each gig once: the sum of
 * applyTally({ byDay: true })'s `submitted` rows for that day. The one
 * number behind every "sent today".
 */
export function submissionsOnDay(at: string | undefined, opts: DbOption = {}): number {
  const db = opts.db ?? getDb();
  const row = db
    .prepare(`SELECT COUNT(DISTINCT gig_key) AS total FROM (${SUBMISSIONS}) WHERE substr(t, 1, 10) = ?`)
    .get(iso(at).slice(0, 10)) as { total: number };
  return row.total;
}

export interface ApplyAttemptFilter {
  gigKey?: string;
  platform?: string;
  queueId?: number;
  status?: ApplyAttemptStatus | "running" | (ApplyAttemptStatus | "running")[];
  /** Only attempts that ended (or, while running, started) after this. */
  sinceIso?: string;
  limit?: number;
}

/** Attempts, newest first. */
export function listApplyAttempts(filter: ApplyAttemptFilter = {}, opts: DbOption = {}): StoredApplyAttempt[] {
  const db = opts.db ?? getDb();
  const clauses: string[] = [];
  const params: (string | number)[] = [];
  if (filter.gigKey !== undefined) {
    clauses.push("gig_key = ?");
    params.push(filter.gigKey);
  }
  if (filter.platform !== undefined) {
    clauses.push("platform = ?");
    params.push(filter.platform);
  }
  if (filter.queueId !== undefined) {
    clauses.push("queue_id = ?");
    params.push(filter.queueId);
  }
  if (filter.status !== undefined) {
    const statuses = Array.isArray(filter.status) ? filter.status : [filter.status];
    if (statuses.length === 0) return [];
    clauses.push(`status IN (${statuses.map(() => "?").join(", ")})`);
    params.push(...statuses);
  }
  if (filter.sinceIso !== undefined) {
    clauses.push(`${ATTEMPT_TIME} > ?`);
    params.push(iso(filter.sinceIso));
  }
  let sql = `SELECT * FROM apply_attempts${clauses.length ? ` WHERE ${clauses.join(" AND ")}` : ""} ORDER BY started_at DESC, id DESC`;
  if (filter.limit !== undefined) {
    sql += " LIMIT ?";
    params.push(Math.max(0, Math.floor(filter.limit)));
  }
  return (db.prepare(sql).all(...params) as unknown as ApplyAttemptRow[]).map(toStored);
}
