import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { openIsolatedDb } from "../db.js";
import { STORE_SCHEMA, StoreTooNewError, readStoredSchema } from "../schema-version.js";

const dirs: string[] = [];
function tempDbPath(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gigradar-schema-version-"));
  dirs.push(dir);
  return path.join(dir, "gigs.db");
}

afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("store schema version", () => {
  it("records the schema this code writes", () => {
    const db = openIsolatedDb();
    expect(readStoredSchema(db)).toEqual({ version: STORE_SCHEMA.version, oldestReader: STORE_SCHEMA.oldestReader });
    db.close();
  });

  it("keeps a newer version's marks when that version is still readable here", () => {
    const dbPath = tempDbPath();
    const first = openIsolatedDb(dbPath);
    first.prepare("UPDATE store_meta SET value = ? WHERE key = 'schema_version'").run(STORE_SCHEMA.version + 1);
    first.close();
    const again = openIsolatedDb(dbPath);
    expect(readStoredSchema(again)).toEqual({ version: STORE_SCHEMA.version + 1, oldestReader: STORE_SCHEMA.oldestReader });
    again.close();
  });

  it("refuses to open data a newer version marked unreadable for this one", () => {
    const dbPath = tempDbPath();
    const first = openIsolatedDb(dbPath);
    first.prepare("UPDATE store_meta SET value = ? WHERE key = 'oldest_reader'").run(STORE_SCHEMA.version + 1);
    first.close();
    expect(() => openIsolatedDb(dbPath)).toThrow(StoreTooNewError);
  });
});
