// Shared setup for the tracker suites: a real temp SQLite db per test and
// small seeders. All names and ids are invented.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach } from "vitest";
import { closeDb, listApplicationLedger, listStageHistory, recordApplication, recordScan } from "../../store/index.js";
import type { Gig } from "../../types.js";

export function useTrackerDb(): void {
  let tmpDir: string;
  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gigradar-tracker-test-"));
    process.env.GIGRADAR_DB_PATH = path.join(tmpDir, "gigs.db");
  });
  afterEach(() => {
    closeDb();
    delete process.env.GIGRADAR_DB_PATH;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });
}

/** Stores one gig the way a scan would and returns its key. */
export function seedGig(gig: Pick<Gig, "sourceId" | "externalId" | "title"> & Partial<Gig>): string {
  recordScan([{ sourceId: gig.sourceId, isFullScan: false, gigs: [{ url: `https://jobs.example.com/${gig.sourceId}/${gig.externalId}`, ...gig }] }]);
  return `${gig.sourceId}:${gig.externalId}`;
}

export function seedApplication(gigKey: string, channel = "manual", submittedAt = "2026-11-02T09:00:00.000Z"): void {
  recordApplication({ gigKey, channel, resumeUsed: null, answersUsed: null, confirmation: null, submittedAt });
}

export function stageOf(gigKey: string): string | undefined {
  return listApplicationLedger().find((a) => a.gigKey === gigKey)?.stage;
}

/** [from, to, learnedFrom] for each stage change, and [event] rows as ["event", name]. */
export function historyOf(gigKey: string): (string | null)[][] {
  return listStageHistory({ gigKey }).map((h) => (h.kind === "event" ? ["event", h.event] : [h.fromStage, h.toStage, h.learnedFrom]));
}
