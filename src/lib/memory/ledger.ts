// Which records the configured second memory backend already has, so that
// copying them again (syncToMemory(), a backfill run twice) sends nothing
// new. A note-style service only appends: without this, every re-run would
// add a duplicate note for every record.
//
// One row per (backend, target, kind, key) with the hash of what was sent.
// `target` is a hash of the raw `Config.memory` section (env references,
// never resolved values), so pointing gigradar at another instance or home
// starts a fresh ledger. The table is created here on first use, the same
// way people.ts creates its own tables.
import crypto from "node:crypto";
import type { DatabaseSync } from "node:sqlite";

import { getDb } from "../store/db.js";
import type { MemoryConfig } from "../types.js";
import type { MemoryRecord } from "./backend.js";

const prepared = new WeakSet<DatabaseSync>();

function ledgerDb(db?: DatabaseSync): DatabaseSync {
  const conn = db ?? getDb();
  if (!prepared.has(conn)) {
    conn.exec(`CREATE TABLE IF NOT EXISTS memory_sync_ledger (
      backend   TEXT NOT NULL,
      target    TEXT NOT NULL,
      kind      TEXT NOT NULL,
      key       TEXT NOT NULL,
      hash      TEXT NOT NULL,
      synced_at TEXT NOT NULL,
      PRIMARY KEY (backend, target, kind, key)
    ) STRICT`);
    prepared.add(conn);
  }
  return conn;
}

/** Identifies one configured backend instance. Built from the raw config section, which holds env references, never secrets. */
export function memoryTarget(config: MemoryConfig): string {
  const { backend, plugin, settings } = config;
  return crypto.createHash("sha256").update(JSON.stringify([backend, plugin ?? null, settings ?? {}])).digest("hex").slice(0, 16);
}

/** What a record would send, without its save time: saving unchanged content again hashes the same. */
export function memoryRecordHash(record: MemoryRecord): string {
  const { kind, key, text, match, fields, source } = record;
  const sortedFields = Object.fromEntries(Object.entries(fields).sort(([a], [b]) => a.localeCompare(b)));
  return crypto.createHash("sha256").update(JSON.stringify([kind, key, text, match ?? null, sortedFields, source])).digest("hex");
}

export function alreadySynced(config: MemoryConfig, record: MemoryRecord, db?: DatabaseSync): boolean {
  const row = ledgerDb(db)
    .prepare("SELECT hash FROM memory_sync_ledger WHERE backend = ? AND target = ? AND kind = ? AND key = ?")
    .get(config.backend, memoryTarget(config), record.kind, record.key) as { hash: string } | undefined;
  return row?.hash === memoryRecordHash(record);
}

export function markSynced(config: MemoryConfig, record: MemoryRecord, opts: { db?: DatabaseSync; now?: string } = {}): void {
  ledgerDb(opts.db)
    .prepare(
      `INSERT INTO memory_sync_ledger (backend, target, kind, key, hash, synced_at) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (backend, target, kind, key) DO UPDATE SET hash = excluded.hash, synced_at = excluded.synced_at`,
    )
    .run(config.backend, memoryTarget(config), record.kind, record.key, memoryRecordHash(record), opts.now ?? new Date().toISOString());
}

export function forgetSynced(config: MemoryConfig, kind: string, key: string, db?: DatabaseSync): void {
  ledgerDb(db).prepare("DELETE FROM memory_sync_ledger WHERE backend = ? AND target = ? AND kind = ? AND key = ?").run(config.backend, memoryTarget(config), kind, key);
}

/** How many records the ledger holds for this backend instance, by kind. */
export function syncedCounts(config: MemoryConfig, db?: DatabaseSync): Record<string, number> {
  const rows = ledgerDb(db)
    .prepare("SELECT kind, COUNT(*) AS n FROM memory_sync_ledger WHERE backend = ? AND target = ? GROUP BY kind ORDER BY kind")
    .all(config.backend, memoryTarget(config)) as Array<{ kind: string; n: number }>;
  return Object.fromEntries(rows.map((r) => [r.kind, Number(r.n)]));
}
