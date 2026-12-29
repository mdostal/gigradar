import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { afterEach, describe, expect, it } from "vitest";
import { openIsolatedDb } from "../../store/db.js";
import { STORE_SCHEMA } from "../../store/schema-version.js";
import { SnapshotError, createSnapshot, listSnapshots, pruneSnapshots, restoreSnapshot, verifySnapshot } from "../snapshot.js";

const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite");
const dirs: string[] = [];

/** An install with invented data: a store with one gig and a config with an env reference. */
function install() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "gigradar-snapshot-"));
  dirs.push(dataDir);
  const dbPath = path.join(dataDir, "gigs.db");
  const db = openIsolatedDb(dbPath);
  db.exec("CREATE TABLE fixture_rows (id INTEGER PRIMARY KEY, title TEXT)");
  db.prepare("INSERT INTO fixture_rows (title) VALUES (?)").run("Fractional CTO, Example Co");
  db.close();
  fs.writeFileSync(path.join(dataDir, "config.json"), JSON.stringify({ schedule: "0 7 * * *", llm: { apiKey: "env:EXAMPLE_KEY" } }));
  fs.writeFileSync(path.join(dataDir, "example-session.json"), JSON.stringify({ v: 1, iv: "AAAA", tag: "AAAA", data: "AAAA" }));
  return { dataDir, dbPath };
}

const titles = (dbPath: string) => {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    return (db.prepare("SELECT title FROM fixture_rows ORDER BY id").all() as Array<{ title: string }>).map((row) => row.title);
  } finally {
    db.close();
  }
};

afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("update snapshots", () => {
  it("copies the store and config, checks them and records the schema and expiry", async () => {
    const location = install();
    const now = new Date("2026-12-01T10:00:00.000Z");
    const snapshot = await createSnapshot(location, { fromVersion: "1.0.0", toVersion: "2.0.0", retentionDays: 3, now });
    expect(snapshot.schema).toEqual({ version: STORE_SCHEMA.version, oldestReader: STORE_SCHEMA.oldestReader });
    expect(snapshot.expiresAt).toBe("2026-12-04T10:00:00.000Z");
    expect(snapshot.files.map((file) => [file.name, file.sha256 === null])).toEqual([
      ["config.json", false],
      [".env", true],
      ["update-channel.json", true],
      ["example-session.json", false],
    ]);
    // Config is copied as it is: the reference stays a reference.
    expect(fs.readFileSync(path.join(snapshot.dir, "files", "config.json"), "utf8")).toContain("env:EXAMPLE_KEY");
    expect(titles(path.join(snapshot.dir, "gigs.db"))).toEqual(["Fractional CTO, Example Co"]);
    expect(verifySnapshot(snapshot.dir)).toEqual([]);
  });

  it("never copies a plaintext .env or session file, and a restore leaves them alone", async () => {
    const location = install();
    fs.writeFileSync(path.join(location.dataDir, ".env"), "EXAMPLE_KEY=invented-plaintext\n");
    fs.writeFileSync(path.join(location.dataDir, "example-session.json"), "{\"cookies\":[]}");
    const snapshot = await createSnapshot(location, { fromVersion: "1.0.0", toVersion: "2.0.0" });
    expect(snapshot.files.filter((file) => file.kept).map((file) => file.name)).toEqual([".env", "example-session.json"]);
    expect(fs.readdirSync(path.join(snapshot.dir, "files"))).toEqual(["config.json"]);
    expect(verifySnapshot(snapshot.dir)).toEqual([]);
    fs.writeFileSync(path.join(location.dataDir, ".env"), "EXAMPLE_KEY=changed-later\n");
    restoreSnapshot(location, snapshot.id);
    expect(fs.readFileSync(path.join(location.dataDir, ".env"), "utf8")).toBe("EXAMPLE_KEY=changed-later\n");
    expect(fs.existsSync(path.join(location.dataDir, "example-session.json"))).toBe(true);
  });

  it("takes the same checked copy with VACUUM INTO where Node has no backup()", async () => {
    const location = install();
    const snapshot = await createSnapshot(location, { fromVersion: "1.0.0", toVersion: "2.0.0", method: "vacuum-into" });
    expect(snapshot.method).toBe("vacuum-into");
    expect(titles(path.join(snapshot.dir, "gigs.db"))).toEqual(["Fractional CTO, Example Co"]);
    expect(verifySnapshot(snapshot.dir)).toEqual([]);
  });

  it("finds a damaged copy when it is checked again", async () => {
    const location = install();
    const snapshot = await createSnapshot(location, { fromVersion: "1.0.0", toVersion: "2.0.0" });
    fs.appendFileSync(path.join(snapshot.dir, "files", "config.json"), " ");
    fs.writeFileSync(path.join(snapshot.dir, "gigs.db"), "not a database");
    const problems = verifySnapshot(snapshot.dir);
    expect(problems.join("\n")).toMatch(/store copy/);
    expect(problems).toContain("config.json does not match its recorded hash");
    expect(() => restoreSnapshot(location, snapshot.id)).toThrow(SnapshotError);
  });

  it("refuses to snapshot an install without a store and leaves nothing behind", async () => {
    const location = install();
    fs.rmSync(location.dbPath);
    await expect(createSnapshot({ ...location }, { fromVersion: "1.0.0", toVersion: "2.0.0" })).rejects.toThrow(SnapshotError);
    expect(listSnapshots(location)).toEqual([]);
  });

  it("restores the store and config, and removes files that did not exist then", async () => {
    const location = install();
    const snapshot = await createSnapshot(location, { fromVersion: "1.0.0", toVersion: "2.0.0" });
    const db = openIsolatedDb(location.dbPath);
    db.prepare("INSERT INTO fixture_rows (title) VALUES (?)").run("Written by the new version");
    db.close();
    fs.writeFileSync(path.join(location.dataDir, "config.json"), JSON.stringify({ schedule: "changed" }));
    fs.writeFileSync(path.join(location.dataDir, ".env"), "EXAMPLE_KEY=invented\n");

    restoreSnapshot(location, snapshot.id);
    expect(titles(location.dbPath)).toEqual(["Fractional CTO, Example Co"]);
    expect(JSON.parse(fs.readFileSync(path.join(location.dataDir, "config.json"), "utf8")).schedule).toBe("0 7 * * *");
    expect(fs.existsSync(path.join(location.dataDir, ".env"))).toBe(false);
  });

  it("rejects an id that points outside the snapshots folder", () => {
    const location = install();
    expect(() => restoreSnapshot(location, "../..")).toThrow(SnapshotError);
  });

  it("lists newest first and deletes only expired snapshots", async () => {
    const location = install();
    const old = await createSnapshot(location, { fromVersion: "1.0.0", toVersion: "1.1.0", retentionDays: 1, now: new Date("2026-12-01T00:00:00Z") });
    const fresh = await createSnapshot(location, { fromVersion: "1.1.0", toVersion: "1.2.0", retentionDays: 14, now: new Date("2026-12-02T00:00:00Z") });
    const now = new Date("2026-12-03T00:00:00Z");
    expect(listSnapshots(location, now).map((s) => [s.id, s.expired])).toEqual([[fresh.id, false], [old.id, true]]);
    expect(pruneSnapshots(location, now)).toEqual([old.id]);
    expect(listSnapshots(location, now).map((s) => s.id)).toEqual([fresh.id]);
  });
});
