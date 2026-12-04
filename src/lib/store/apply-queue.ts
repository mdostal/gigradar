import { getDb, withTransaction } from "./db.js";
import type { DbOption } from "./gigs.js";

export const APPLY_DAY_MS = 86_400_000;

export type ApplyQueueResult =
  | "submitted" | "filled" | "needs-answer" | "needs-human" | "duplicate"
  | "closed" | "rate-limited" | "blocked" | "failed" | "skipped" | "interrupted";

interface QueueRow {
  gig_key: string;
  channel: string;
  state: "queued" | "running" | "parked" | "finished";
  attempts: number;
  not_before: string;
  last_result: ApplyQueueResult | null;
  created_at: string;
  updated_at: string;
  needs_check: number;
}

function toItem(row: QueueRow) {
  return {
    gigKey: row.gig_key,
    channel: row.channel,
    state: row.state,
    attempts: row.attempts,
    notBefore: row.not_before,
    lastResult: row.last_result,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    needsCheck: row.needs_check === 1,
  };
}

export type ApplyQueueItem = ReturnType<typeof toItem>;

export function enqueueApply(gigKey: string, channel: string, opts: DbOption & {
  now?: Date;
  notBefore?: Date;
} = {}): boolean {
  if (!/^[a-z0-9][a-z0-9-]*$/.test(channel)) throw new Error("Invalid apply channel");
  const db = opts.db ?? getDb();
  const now = (opts.now ?? new Date()).toISOString();
  return db.prepare(`INSERT INTO apply_queue (gig_key, channel, state, not_before, created_at, updated_at)
    VALUES (?, ?, 'queued', MAX(?, COALESCE(
      (SELECT not_before FROM apply_queue_deferrals WHERE channel = ?), ?)), ?, ?)
    ON CONFLICT (gig_key, channel) DO NOTHING`)
    .run(gigKey, channel, opts.notBefore?.toISOString() ?? now, channel, now, now, now).changes === 1;
}

export function listApplyQueue(opts: DbOption = {}): ApplyQueueItem[] {
  const rows = (opts.db ?? getDb()).prepare(
    "SELECT * FROM apply_queue ORDER BY channel, created_at, gig_key",
  ).all() as unknown as QueueRow[];
  return rows.map(toItem);
}

export function resumeApply(gigKey: string, channel: string, opts: DbOption & { now?: Date } = {}): boolean {
  const now = (opts.now ?? new Date()).toISOString();
  return (opts.db ?? getDb()).prepare(`UPDATE apply_queue SET state = 'queued', updated_at = ?
    WHERE gig_key = ? AND channel = ? AND state = 'parked'`).run(now, gigKey, channel).changes === 1;
}

function workerIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
    throw error;
  }
}

export function claimApply(channel: string, cap: number | undefined, time: Date, opts: DbOption = {}):
  | { item: ApplyQueueItem }
  | { stop: "busy" | "capped" | "deferred" | "empty" | "needs-reconciliation" } {
  const db = opts.db ?? getDb();
  const now = time.toISOString();
  return withTransaction(db, () => {
    // Drainers sharing this local database share a process namespace. A live
    // worker retains its claim even if the browser takes longer than expected.
    const workers = db.prepare("SELECT DISTINCT worker_pid FROM apply_queue WHERE state = 'running'")
      .all() as { worker_pid: number }[];
    for (const { worker_pid: pid } of workers) {
      if (workerIsAlive(pid)) continue;
      db.prepare(`UPDATE apply_queue SET state = 'queued', worker_pid = NULL,
        needs_check = 1, last_result = 'interrupted', updated_at = ?
        WHERE state = 'running' AND worker_pid = ?`).run(now, pid);
    }

    if (db.prepare("SELECT 1 FROM apply_queue WHERE channel = ? AND state = 'running'").get(channel)) {
      return { stop: "busy" };
    }
    if (db.prepare("SELECT 1 FROM apply_queue_deferrals WHERE channel = ? AND not_before > ?").get(channel, now)) {
      return { stop: "deferred" };
    }
    if (db.prepare(`SELECT 1 FROM apply_queue WHERE channel = ?
      AND state = 'parked' AND needs_check = 1`).get(channel)) {
      return { stop: "needs-reconciliation" };
    }
    if (cap !== undefined) {
      const cutoff = new Date(time.getTime() - APPLY_DAY_MS).toISOString();
      const { total } = db.prepare(`SELECT COUNT(*) AS total FROM applications
        WHERE channel = ? AND submitted_at > ? AND submitted_at <= ?`).get(channel, cutoff, now) as { total: number };
      if (total >= cap) return { stop: "capped" };
    }

    const next = db.prepare(`SELECT q.* FROM apply_queue q
      JOIN gigs g ON g.key = q.gig_key
      LEFT JOIN application_drafts d ON d.gig_key = q.gig_key
      WHERE q.channel = ? AND q.state = 'queued' AND q.not_before <= ?
        AND NOT EXISTS (SELECT 1 FROM apply_queue r WHERE r.gig_key = q.gig_key AND r.state = 'running')
      ORDER BY q.needs_check DESC, (d.gig_key IS NOT NULL) DESC,
        -- Compare the top of the posted range as annualized pay.
        COALESCE(g.rate_max, g.rate_min) * CASE g.rate_unit WHEN 'hour' THEN 2080 WHEN 'month' THEN 12 ELSE 1 END DESC,
        q.created_at, q.gig_key LIMIT 1`).get(channel, now) as unknown as QueueRow | undefined;
    if (!next) return { stop: "empty" };

    db.prepare(`UPDATE apply_queue SET state = 'running', worker_pid = ?, attempts = attempts + 1, updated_at = ?
      WHERE gig_key = ? AND channel = ?`).run(process.pid, now, next.gig_key, channel);
    return { item: toItem({ ...next, state: "running", attempts: next.attempts + 1, updated_at: now }) };
  });
}

export function finishApply(
  item: ApplyQueueItem,
  result: ApplyQueueResult,
  needsCheck: boolean,
  time: Date,
  opts: DbOption = {},
): void {
  const db = opts.db ?? getDb();
  const now = time.toISOString();
  const state = result === "rate-limited" ? "queued"
    : needsCheck || ["filled", "needs-answer", "needs-human", "blocked"].includes(result) ? "parked"
    : "finished";

  withTransaction(db, () => {
    const update = db.prepare(`UPDATE apply_queue SET state = ?, last_result = ?, needs_check = ?,
      worker_pid = NULL, updated_at = ?
      WHERE gig_key = ? AND channel = ? AND state = 'running' AND worker_pid = ? AND attempts = ?`)
      .run(state, result, Number(needsCheck), now, item.gigKey, item.channel, process.pid, item.attempts);
    if (update.changes !== 1) throw new Error("Apply queue claim was lost");

    if (result === "rate-limited") {
      const until = new Date(time.getTime() + APPLY_DAY_MS).toISOString();
      db.prepare(`INSERT INTO apply_queue_deferrals (channel, not_before) VALUES (?, ?)
        ON CONFLICT (channel) DO UPDATE SET not_before = MAX(not_before, excluded.not_before)`)
        .run(item.channel, until);
      db.prepare(`UPDATE apply_queue SET not_before = MAX(not_before, ?), updated_at = ?
        WHERE channel = ? AND state IN ('queued', 'parked')`).run(until, now, item.channel);
    }
  });
}
