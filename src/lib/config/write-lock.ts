import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

/** Serializes config writers across processes. SQLite releases the lock even if a writer exits. */
export function withConfigWriteLock<T>(configPath: string, write: () => T): T {
  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  const lock = new DatabaseSync(`${configPath}.lock.sqlite`);
  try {
    lock.exec("PRAGMA busy_timeout = 5000");
    lock.exec("BEGIN IMMEDIATE");
    return write();
  } finally {
    // No data is stored in the lock database. Closing releases the transaction.
    lock.close();
  }
}
