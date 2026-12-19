import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { openIsolatedDb } from "../db.js";

it("recovers only missing Braintrust companies once, including archived gigs", () => {
  const dir = mkdtempSync(join(tmpdir(), "braintrust-"));
  const path = join(dir, "store.db");
  let db = openIsolatedDb(path);
  try {
    db.exec("PRAGMA user_version = 0");
    const insert = db.prepare(`
      INSERT INTO gigs (key, external_id, source_id, company, raw, status, title, url, first_seen, last_seen)
      VALUES (?, ?, ?, ?, ?, 'archived', 'Engineer', 'https://example.org', '2026-01-01', '2026-01-01')
    `);
    const raw = JSON.stringify({ employer: { name: " Acme " } });
    insert.run("a", "1", "braintrust", null, raw);
    insert.run("b", "2", "braintrust", "  ", raw);
    insert.run("c", "3", "braintrust", "Original", raw);
    insert.run("d", "4", "braintrust", null, '{"employer":null}');
    insert.run("e", "5", "braintrust", null, "{");
    insert.run("f", "6", "other", null, raw);
    db.close();

    db = openIsolatedDb(path);
    expect(db.prepare("SELECT company FROM gigs ORDER BY key").all().map(row => row.company))
      .toEqual(["Acme", "Acme", "Original", null, null, null]);
    expect(db.prepare("SELECT raw, status FROM gigs WHERE key = 'a'").get())
      .toEqual({ raw, status: "archived" });
    db.exec("UPDATE gigs SET company = NULL WHERE key = 'a'");
    db.close();

    db = openIsolatedDb(path);
    expect(db.prepare("SELECT company FROM gigs WHERE key = 'a'").get()?.company).toBeNull();
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
