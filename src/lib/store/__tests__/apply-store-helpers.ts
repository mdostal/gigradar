// Shared setup for the apply-queue / result-log / needs-answer / consent
// store tests: a real temp SQLite db per test, same style as prep.test.ts.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach } from "vitest";
import { closeDb, getDb } from "../db.js";

export function useTempDb(label: string): { db: () => DatabaseSync } {
  let tmpDir: string;
  let db: DatabaseSync;
  beforeEach(() => {
    // Resolved, so it matches the canonical path SQLite reports where the temp dir is a symlink (macOS /tmp).
    tmpDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `gigradar-${label}-test-`)));
    db = getDb({ path: path.join(tmpDir, "gigs.db") });
  });
  afterEach(() => {
    closeDb();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });
  return { db: () => db };
}

/** ISO datetime `minutes` after 2026-03-02T09:00Z. */
export function at(minutes: number): string {
  return new Date(Date.UTC(2026, 2, 2, 9, 0, 0) + minutes * 60_000).toISOString();
}
