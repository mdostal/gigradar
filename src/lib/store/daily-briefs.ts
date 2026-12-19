// Storage for the daily brief (PANT-1910): the ranked list per local day
// and line of work, and the actions the owner ticked off.
import { getDb } from "./db.js";
import type { DbOption } from "./gigs.js";

/** Briefs older than this are deleted when a new one is saved. */
export const DAILY_BRIEF_KEEP_DAYS = 30;

export interface StoredDailyBrief<T = unknown> {
  localDay: string;
  groupId: string;
  /** Which refresh of the day built it (0-based). */
  slot: number;
  builtAt: string;
  content: T;
}

/** Saves the brief for one day and line, replacing the one already there. */
export function saveDailyBrief<T>(brief: StoredDailyBrief<T>, opts: DbOption = {}): void {
  const db = opts.db ?? getDb();
  db.prepare(`INSERT INTO daily_briefs (local_day, group_id, slot, built_at, content) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(local_day, group_id) DO UPDATE SET slot = excluded.slot, built_at = excluded.built_at, content = excluded.content`)
    .run(brief.localDay, brief.groupId, brief.slot, brief.builtAt, JSON.stringify(brief.content));
  const cutoff = new Date(Date.parse(`${brief.localDay}T00:00:00Z`) - DAILY_BRIEF_KEEP_DAYS * 86_400_000).toISOString().slice(0, 10);
  db.prepare("DELETE FROM daily_briefs WHERE local_day < ?").run(cutoff);
}

export function getDailyBrief<T = unknown>(localDay: string, groupId: string, opts: DbOption = {}): StoredDailyBrief<T> | undefined {
  const row = (opts.db ?? getDb())
    .prepare("SELECT local_day, group_id, slot, built_at, content FROM daily_briefs WHERE local_day = ? AND group_id = ?")
    .get(localDay, groupId) as { local_day: string; group_id: string; slot: number; built_at: string; content: string } | undefined;
  if (!row) return undefined;
  return { localDay: row.local_day, groupId: row.group_id, slot: row.slot, builtAt: row.built_at, content: JSON.parse(row.content) as T };
}

/** Marks one action done. Doing it twice keeps the first time. */
export function ackDailyAction(actionKey: string, opts: DbOption & { now?: string } = {}): void {
  (opts.db ?? getDb())
    .prepare("INSERT INTO daily_action_acks (action_key, acked_at) VALUES (?, ?) ON CONFLICT(action_key) DO NOTHING")
    .run(actionKey, opts.now ?? new Date().toISOString());
}

/** Puts a ticked-off action back on the list. */
export function unackDailyAction(actionKey: string, opts: DbOption = {}): void {
  (opts.db ?? getDb()).prepare("DELETE FROM daily_action_acks WHERE action_key = ?").run(actionKey);
}

/** Every ticked-off action key, with when it was ticked. */
export function listDailyActionAcks(opts: DbOption = {}): Map<string, string> {
  const rows = (opts.db ?? getDb()).prepare("SELECT action_key, acked_at FROM daily_action_acks").all() as { action_key: string; acked_at: string }[];
  return new Map(rows.map((r) => [r.action_key, r.acked_at]));
}
