import type { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { closeDb, getDb } from "../db.js";
import { listProcessInstances, writeProcessInstance } from "../process-runtime.js";
import { SCHEMA_SQL } from "../schema.js";

const { DatabaseSync: Sqlite } = createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite");
/** The schema of the build before `process_instances`. */
const OLD_SCHEMA = SCHEMA_SQL.replace(/CREATE TABLE IF NOT EXISTS process_instances \([\s\S]*?\) STRICT;/, "");
const OLD_WRITE = `INSERT INTO process_runtime (role, version, commit_sha, started_at, launch_mode, packaged, updated_at)
  VALUES ('mcp', ?, NULL, '2026-12-01', 'terminal', 0, '2026-12-01') ON CONFLICT(role) DO UPDATE SET version = excluded.version`;

let tmp: string;
beforeEach(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), "gigradar-instances-test-")); });
afterEach(() => {
  closeDb();
  fs.rmSync(tmp, { recursive: true, force: true });
});

function withOldBuild<T>(file: string, use: (db: DatabaseSync) => T): T {
  const db = new Sqlite(file);
  try {
    db.exec(OLD_SCHEMA);
    return use(db);
  } finally {
    db.close();
  }
}

it("adds the table to a store from before it, keeps every other row, and still serves the older build", () => {
  const file = path.join(tmp, "gigs.db");
  withOldBuild(file, (db) => {
    expect(db.prepare("SELECT name FROM sqlite_master WHERE name = 'process_instances'").get()).toBeUndefined();
    db.prepare(OLD_WRITE).run("0.1.0");
    db.exec("INSERT INTO daily_action_acks VALUES ('k', '2026-12-01')");
  });

  const db = getDb({ path: file });
  expect(listProcessInstances("", { db })).toEqual([]);
  expect(db.prepare("SELECT version FROM process_runtime").all()).toEqual([{ version: "0.1.0" }]);
  expect(db.prepare("SELECT action_key FROM daily_action_acks").all()).toEqual([{ action_key: "k" }]);
  writeProcessInstance({ id: "x", role: "mcp", copyId: "c", version: "1", commit: null, startedAt: "2026-12-02", launchMode: "terminal", packaged: false, pid: 1, clientName: null }, "2026-12-02", { db });
  closeDb();

  withOldBuild(file, (old) => {
    old.prepare(OLD_WRITE).run("0.0.9");
    expect(old.prepare("SELECT version FROM process_runtime").all()).toEqual([{ version: "0.0.9" }]);
  });
  expect(listProcessInstances("", { db: getDb({ path: file }) })).toHaveLength(1);
});
