// The store's schema version (#667). `SCHEMA_SQL` and the `ensure*` helpers
// in db.ts still bring every database up to date idempotently; this number
// only says which shape the code writes, so an update can tell whether the
// version before it could still open the data.
//
// Bump `version` whenever the stored shape changes. Raise `oldestReader` to
// the new `version` only when code at the old version can no longer open or
// safely write the database (a dropped or renamed table or column, a new
// NOT NULL column without a default, a changed meaning). Additive changes
// (a new table, a new nullable column) leave `oldestReader` alone. A raise
// makes the release breaking; `src/mcp/__tests__/release-contract.test.ts`
// fails until the pending release says so.
import type { DatabaseSync } from "node:sqlite";

export const STORE_SCHEMA = { version: 2, oldestReader: 1 } as const;

export interface StoredSchema {
  version: number;
  oldestReader: number;
}

export class StoreTooNewError extends Error {
  constructor(readonly stored: StoredSchema) {
    super(
      `This database was written by a newer gigradar (schema ${stored.version}) that this version (schema ${STORE_SCHEMA.version}) cannot open. ` +
        "Update gigradar, or restore the snapshot taken before the update.",
    );
    this.name = "StoreTooNewError";
  }
}

export const STORE_META_SQL = "CREATE TABLE IF NOT EXISTS store_meta (key TEXT PRIMARY KEY, value INTEGER NOT NULL)";

/** The schema recorded in the database, or null when nothing was recorded yet. */
export function readStoredSchema(db: DatabaseSync): StoredSchema | null {
  db.exec(STORE_META_SQL);
  const rows = db.prepare("SELECT key, value FROM store_meta WHERE key IN ('schema_version', 'oldest_reader')").all() as Array<{ key: string; value: number }>;
  const value = (key: string) => rows.find((row) => row.key === key)?.value;
  const version = value("schema_version");
  if (version === undefined) return null;
  return { version: Number(version), oldestReader: Number(value("oldest_reader") ?? version) };
}

/** Throws before any schema change when newer code wrote data this code may not understand. */
export function assertStoreReadable(db: DatabaseSync): void {
  const stored = readStoredSchema(db);
  if (stored && stored.oldestReader > STORE_SCHEMA.version) throw new StoreTooNewError(stored);
}

/**
 * Records this code's schema. Never lowers a recorded value: an older reader
 * that may still open newer data leaves the newer marks in place. Writes
 * nothing when the marks are already there, so an open never waits for
 * another writer just to record them.
 */
export function recordStoreSchema(db: DatabaseSync): void {
  const stored = readStoredSchema(db);
  if (stored && stored.version >= STORE_SCHEMA.version && stored.oldestReader >= STORE_SCHEMA.oldestReader) return;
  const upsert = db.prepare(
    "INSERT INTO store_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = MAX(value, excluded.value)",
  );
  // One transaction: a crash between the two marks would leave oldest_reader
  // missing for good, because the next open sees a version and writes nothing.
  db.exec("BEGIN IMMEDIATE");
  try {
    upsert.run("schema_version", STORE_SCHEMA.version);
    upsert.run("oldest_reader", STORE_SCHEMA.oldestReader);
    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}

/** Every table and its columns, sorted, for the release contract. */
export function readStoreTables(db: DatabaseSync): Record<string, Array<{ name: string; required: boolean }>> {
  const tables = db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as Array<{ name: string }>;
  return Object.fromEntries(
    tables.map(({ name }) => {
      const columns = db.prepare(`PRAGMA table_info("${name.replaceAll('"', '""')}")`).all() as Array<{ name: string; notnull: number; dflt_value: unknown; pk: number }>;
      return [
        name,
        columns
          .map((column) => ({ name: column.name, required: column.notnull === 1 && column.dflt_value === null && column.pk === 0 }))
          .sort((a, b) => a.name.localeCompare(b.name)),
      ];
    }),
  );
}
