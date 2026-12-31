import type { DatabaseSync } from "node:sqlite";
import { getDb } from "../store/db.js";
import type { LivingListRowState } from "./types.js";

export interface LivingListDbOption {
  db?: DatabaseSync;
}

/** Lazily ensures the living-list state tables exist on the given SQLite DB. */
export function ensureLivingListTables(db: DatabaseSync = getDb()): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS living_list_state (
      id TEXT PRIMARY KEY,
      snoozed_until TEXT,
      done_at TEXT,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS living_list_meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
  `);
}

export function getLivingListRowStates({ db = getDb() }: LivingListDbOption = {}): Map<string, LivingListRowState> {
  ensureLivingListTables(db);
  const rows = db
    .prepare("SELECT id, snoozed_until, done_at, updated_at FROM living_list_state")
    .all() as unknown as {
      id: string;
      snoozed_until: string | null;
      done_at: string | null;
      updated_at: string;
    }[];
  const map = new Map<string, LivingListRowState>();
  for (const r of rows) {
    map.set(r.id, {
      id: r.id,
      snoozedUntil: r.snoozed_until,
      doneAt: r.done_at,
      updatedAt: r.updated_at,
    });
  }
  return map;
}

export function snoozeLivingListRow(
  id: string,
  untilIso: string,
  { db = getDb(), now = new Date().toISOString() }: LivingListDbOption & { now?: string } = {},
): void {
  ensureLivingListTables(db);
  db.prepare(`
    INSERT INTO living_list_state (id, snoozed_until, done_at, updated_at)
    VALUES (?, ?, NULL, ?)
    ON CONFLICT(id) DO UPDATE SET
      snoozed_until = excluded.snoozed_until,
      done_at = NULL,
      updated_at = excluded.updated_at
  `).run(id, untilIso, now);
}

export function completeLivingListRow(
  id: string,
  { db = getDb(), now = new Date().toISOString() }: LivingListDbOption & { now?: string } = {},
): void {
  ensureLivingListTables(db);
  db.prepare(`
    INSERT INTO living_list_state (id, snoozed_until, done_at, updated_at)
    VALUES (?, NULL, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      snoozed_until = NULL,
      done_at = excluded.done_at,
      updated_at = excluded.updated_at
  `).run(id, now, now);
}

export function reopenLivingListRow(
  id: string,
  { db = getDb(), now = new Date().toISOString() }: LivingListDbOption & { now?: string } = {},
): void {
  ensureLivingListTables(db);
  db.prepare(`
    INSERT INTO living_list_state (id, snoozed_until, done_at, updated_at)
    VALUES (?, NULL, NULL, ?)
    ON CONFLICT(id) DO UPDATE SET
      snoozed_until = NULL,
      done_at = NULL,
      updated_at = excluded.updated_at
  `).run(id, now);
}

export function getLastLookAt({ db = getDb() }: LivingListDbOption = {}): string | null {
  ensureLivingListTables(db);
  const row = db
    .prepare("SELECT value FROM living_list_meta WHERE key = 'last_look_at'")
    .get() as { value: string } | undefined;
  return row?.value ?? null;
}

export function markLivingListLooked(
  { db = getDb(), now = new Date().toISOString() }: LivingListDbOption & { now?: string } = {},
): string {
  ensureLivingListTables(db);
  db.prepare(`
    INSERT INTO living_list_meta (key, value) VALUES ('last_look_at', ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value
  `).run(now);
  return now;
}
