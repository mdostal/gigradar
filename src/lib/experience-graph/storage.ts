// Storage port of the Experience Graph (PANT-2178). The graph owns its
// tables but not the database: the host application (gigradar wires it in
// src/lib/store/career-graph.ts) supplies the default connection and its
// transaction helper. Without a host, every call must pass `opts.db`, and a
// plain BEGIN/COMMIT is used that joins a transaction already open on the
// connection. Nothing here imports the host.
import type { DatabaseSync } from "node:sqlite";

export type DbOption = { db?: DatabaseSync };

export interface ExperienceGraphStorage {
  /** The connection used when a call passes no `opts.db`. */
  defaultDb?: () => DatabaseSync;
  /** Runs `fn` in one transaction, joining one already open on `db`. */
  withTransaction?: <T>(db: DatabaseSync, fn: () => T) => T;
}

let storage: ExperienceGraphStorage = {};

/** Plugs the graph into a host's database. Later calls replace earlier ones. */
export function configureExperienceGraphStorage(next: ExperienceGraphStorage): void {
  storage = { ...next };
}

export function resolveDb(opts: DbOption): DatabaseSync {
  if (opts.db) return opts.db;
  if (!storage.defaultDb) throw new Error("Experience graph: no database configured; pass opts.db or call configureExperienceGraphStorage()");
  return storage.defaultDb();
}

// Connections with a transaction opened here. `DatabaseSync.isTransaction`
// only exists from Node 22.16, and CI pins 22.12, so nesting is tracked here
// as well; isTransaction still catches a transaction the caller opened itself.
const open = new WeakSet<DatabaseSync>();

export function inTransaction<T>(db: DatabaseSync, fn: () => T): T {
  if (storage.withTransaction) return storage.withTransaction(db, fn);
  if (open.has(db) || (db as DatabaseSync & { isTransaction?: boolean }).isTransaction) return fn();
  db.exec("BEGIN IMMEDIATE");
  open.add(db);
  try {
    const result = fn();
    db.exec("COMMIT");
    return result;
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  } finally {
    open.delete(db);
  }
}
