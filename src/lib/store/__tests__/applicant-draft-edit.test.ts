// PANT-3053: saving an applicant edit returns the wording the store kept, so
// the draft editor can adopt text the outbound check normalized.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { saveApplicantDraftEdit } from "../draft-learning.js";
import { closeDb, getDb, getDraft, saveDraft } from "../index.js";

let tmpDir: string;
let db: DatabaseSync;
const key = "braintrust:invented";

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gigradar-applicant-edit-test-"));
  db = getDb({ path: path.join(tmpDir, "gigs.db") });
  db.prepare(
    `INSERT INTO gigs (key, source_id, external_id, title, url, status, first_seen, last_seen)
     VALUES (?, 'braintrust', 'invented', 'Invented role', 'https://example.test/invented', 'new', ?, ?)`,
  ).run(key, "2026-01-01T00:00:00.000Z", "2026-01-01T00:00:00.000Z");
  saveDraft(key, { coverText: "Hello there.", answers: { "Availability?": "Mondays" } }, { db });
});

afterEach(() => {
  closeDb();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe("saveApplicantDraftEdit", () => {
  it("returns the normalized wording it stored", () => {
    const saved = saveApplicantDraftEdit(key, { coverText: "Hello there​, again.", answers: { "Availability?": "Tuesdays only" } }, { db });
    expect(saved).toEqual({ coverText: "Hello there, again.", answers: { "Availability?": "Tuesdays only" } });
    expect(getDraft(key, { db })?.content).toMatchObject(saved);
  });

  it("returns the current wording when nothing changed", () => {
    const content = { coverText: "Hello there.", answers: { "Availability?": "Mondays" } };
    expect(saveApplicantDraftEdit(key, content, { db })).toEqual(content);
  });
});
