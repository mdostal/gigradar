import { configuredBoards, getBoardHealth } from "../board-health.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { closeDb, getDb, listSourceRuns, recordSourceRun } from "../../store/index.js";
import { canonicalCompanyKey } from "../../apply/dedupe.js";
import { recordBoardWorked, storeBoardHealthReaders } from "../board-visits.js";

// #506: record_board_worked's evidence checks and the store readers.
let tmpDir: string;
let db: DatabaseSync;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gigradar-board-visits-test-"));
  db = getDb({ path: path.join(tmpDir, "gigs.db") });
});

afterEach(() => {
  closeDb();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

const valid = { sourceId: "wellfound", tabUrl: "https://wellfound.com/jobs", listingsSeen: 12, lastListingUrl: "https://wellfound.com/jobs/123" };

describe("recordBoardWorked", () => {
  it("writes one attested row", () => {
    const { id, sourceId, platformId } = recordBoardWorked(valid, { db });
    expect({ sourceId, platformId }).toEqual({ sourceId: "wellfound", platformId: "wellfound" });
    const rows = listSourceRuns({}, { db });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      id, sourceId: "wellfound", outcome: "ok", attestedBy: "agent",
      tabUrl: valid.tabUrl, listingsSeen: 12, lastListingUrl: valid.lastListingUrl,
    });
  });

  it("keys a platform-only visit as platform:<id>", () => {
    recordBoardWorked({ platformId: "linkedin", tabUrl: "https://www.linkedin.com/jobs/search/", listingsSeen: 0 }, { db });
    expect(listSourceRuns({}, { db })[0]!.sourceId).toBe("platform:linkedin");
  });

  it("refuses a visit without tabUrl or listingsSeen", () => {
    expect(() => recordBoardWorked({ ...valid, tabUrl: undefined }, { db })).toThrow(/tabUrl/);
    expect(() => recordBoardWorked({ ...valid, listingsSeen: undefined }, { db })).toThrow(/listingsSeen/);
    expect(listSourceRuns({}, { db })).toHaveLength(0);
  });

  it("refuses a tabUrl host foreign to the platform", () => {
    expect(() => recordBoardWorked({ ...valid, tabUrl: "https://evil.example/wellfound.com" }, { db })).toThrow(/not on Wellfound/);
    expect(() => recordBoardWorked({ ...valid, tabUrl: "https://wellfound.com.evil.example/" }, { db })).toThrow(/not on Wellfound/);
    expect(() => recordBoardWorked({ ...valid, tabUrl: "javascript:alert(1)" }, { db })).toThrow();
    expect(listSourceRuns({}, { db })).toHaveLength(0);
  });

  it("refuses an unknown source or platform, both ids, or an over-long URL", () => {
    expect(() => recordBoardWorked({ ...valid, sourceId: "no-such-source" }, { db })).toThrow(/no host is known/);
    expect(() => recordBoardWorked({ ...valid, sourceId: undefined, platformId: "nowhere" }, { db })).toThrow(/Unknown platform/);
    expect(() => recordBoardWorked({ ...valid, platformId: "wellfound" }, { db })).toThrow(/exactly one/);
    expect(() => recordBoardWorked({ ...valid, lastListingUrl: `https://wellfound.com/${"x".repeat(4001)}` }, { db })).toThrow(/longer/);
  });
});

describe("storeBoardHealthReaders", () => {
  it("reads runs and visits for a board within the day", () => {
    recordSourceRun({ sourceId: "wellfound", outcome: "ok", complete: true, ranAt: "2026-12-10T09:00:00Z" }, { db });
    recordSourceRun({ sourceId: "other", outcome: "ok", ranAt: "2026-12-10T09:00:00Z" }, { db });
    recordBoardWorked({ ...valid, at: "2026-12-11T09:00:00Z" }, { db });
    const readers = storeBoardHealthReaders({ db });
    expect(readers.hasAnyRun(["wellfound"])).toBe(true);
    expect(readers.hasAnyRun(["nothing"])).toBe(false);
    expect(readers.runs(["wellfound"], "2026-12-10T00:00:00Z", "2026-12-11T00:00:00Z")).toHaveLength(1);
    expect(readers.openCoverage(["wellfound"])).toBe(0);
    expect(readers.applied(["wellfound"], "2026-12-10T00:00:00Z", "2026-12-11T00:00:00Z")).toBe(0);
  });

  it("counts open coverage: new, available, green gigs not already applied to", () => {
    const insert = db.prepare(
      `INSERT INTO gigs (key, source_id, external_id, title, company, url, tier, status, first_seen, last_seen, unavailable_since)
       VALUES (?, 'wellfound', ?, ?, 'Acme', ?, ?, ?, '2026-12-10T00:00:00Z', '2026-12-10T00:00:00Z', ?)`,
    );
    insert.run("wellfound:1", "1", "Fractional CTO", "https://wellfound.com/jobs/1", "green", "new", null);
    insert.run("wellfound:2", "2", "Fractional CFO", "https://wellfound.com/jobs/2", "yellow", "new", null);
    insert.run("wellfound:3", "3", "Fractional COO", "https://wellfound.com/jobs/3", "green", "new", "2026-12-10T00:00:00Z");
    insert.run("wellfound:4", "4", "Fractional CMO", "https://wellfound.com/jobs/4", "green", "archived", null);
    insert.run("wellfound:5", "5", "Fractional CPO", "https://wellfound.com/jobs/5", "green", "new", null);
    db.prepare(`INSERT INTO applications (gig_key, channel, submitted_at) VALUES ('wellfound:5', 'manual', '2026-12-10T12:00:00Z')`).run();
    const readers = storeBoardHealthReaders({ db, now: "2026-12-10T20:00:00Z" });
    expect(readers.openCoverage(["wellfound"])).toBe(1);
    db.exec("UPDATE gigs SET priority_level = 'alpha' WHERE external_id != '1'");
    recordBoardWorked({ ...valid, at: "2026-12-10T09:00:00Z" }, { db });
    const now = "2026-12-10T20:00:00Z";
    const levels = [{ id: "alpha", label: "Alpha" }];
    const report = getBoardHealth("2026-12-10", { now, timeZone: "UTC",
      boards: configuredBoards([{ id: "wellfound", enabled: true }], () => undefined),
      readers: storeBoardHealthReaders({ db, now, levels }),
    });
    expect(report.boards[0]).toMatchObject({ fullyWorked: false, openCoverage: 1, cause: "Open · Alpha: 1" });
    db.exec("UPDATE gigs SET priority_level = NULL");
    expect(storeBoardHealthReaders({ db, levels }).openCoverage(["wellfound"])).toEqual([{ label: "Alpha", count: 0 }]);
    expect(readers.applied(["wellfound"], "2026-12-10T00:00:00Z", "2026-12-11T00:00:00Z")).toBe(1);
  });

  it("splits coverage into unworked, held and done; held gigs carry a reason and release date (#565)", () => {
    const now = "2026-12-10T20:00:00Z";
    const insert = db.prepare(
      `INSERT INTO gigs (key, source_id, external_id, title, company, url, tier, status, first_seen, last_seen)
       VALUES (?, 'wellfound', ?, ?, ?, ?, 'green', ?, '2026-12-10T00:00:00Z', '2026-12-10T00:00:00Z')`,
    );
    const gig = (n: number, company: string, status = "new") =>
      insert.run(`wellfound:${n}`, String(n), `Fractional role ${n}`, company, `https://wellfound.com/jobs/${n}`, status);
    gig(1, "Open Co");
    gig(2, "Capped Co");
    gig(3, "Owner Co");
    gig(4, "Slot Co");
    gig(5, "Date Co");
    gig(6, "Done Co", "applied");
    gig(7, "Ignored Co", "ignored");
    db.prepare(`INSERT INTO company_apply_holds (company_key, company_name, hold_until, reason, source, created_at) VALUES (?, ?, ?, ?, ?, ?)`)
      .run(canonicalCompanyKey("Capped Co"), "Capped Co", "2026-12-31T00:00:00Z", "Employer cap reached", "cap-reached", now);
    db.prepare(`INSERT INTO company_apply_holds (company_key, company_name, hold_until, reason, source, created_at) VALUES (?, ?, ?, ?, ?, ?)`)
      .run(canonicalCompanyKey("Owner Co"), "Owner Co", "2027-01-05T00:00:00Z", "Owner paused this employer", "manual", now);
    db.prepare(`INSERT INTO company_role_locks (gig_key, company_key, slot_state, lock_source, slot_rank, fit_score, rationale, updated_at)
      VALUES ('wellfound:4', ?, 'waitlisted', 'auto', 2, 0.5, 'held: open-at-once limit reached', ?)`).run(canonicalCompanyKey("Slot Co"), now);
    db.prepare(`INSERT INTO apply_queue (gig_key, platform, url, role, state, not_before, last_note, created_at, updated_at)
      VALUES ('wellfound:5', 'wellfound', 'https://wellfound.com/jobs/5', 'Fractional role 5', 'deferred', '2026-12-14T09:00:00Z', 'Held for the start date', ?, ?)`).run(now, now);
    // An expired hold holds nothing.
    db.prepare(`INSERT INTO company_apply_holds (company_key, company_name, hold_until, reason, source, created_at) VALUES (?, ?, ?, ?, ?, ?)`)
      .run(canonicalCompanyKey("Open Co"), "Open Co", "2026-12-01T00:00:00Z", "Old hold", "manual", "2026-11-01T00:00:00Z");

    const readers = storeBoardHealthReaders({ db, now });
    expect(readers.openCoverage(["wellfound"])).toBe(1);
    expect(readers.done!(["wellfound"])).toBe(2);
    expect(readers.held!(["wellfound"]).map(g => [g.gigKey, g.kind, g.reason, g.releaseAt])).toEqual([
      ["wellfound:2", "employer-cap", "Employer cap reached", "2026-12-31T00:00:00Z"],
      ["wellfound:3", "owner", "Owner paused this employer", "2027-01-05T00:00:00Z"],
      ["wellfound:4", "employer-cap", "held: open-at-once limit reached", null],
      ["wellfound:5", "date", "Held for the start date", "2026-12-14T09:00:00Z"],
    ]);

    // Once the one unworked gig is applied to, the board is green with a held note.
    db.prepare(`INSERT INTO applications (gig_key, channel, submitted_at) VALUES ('wellfound:1', 'manual', '2026-12-10T12:00:00Z')`).run();
    recordBoardWorked({ ...valid, at: "2026-12-10T09:00:00Z" }, { db });
    const report = getBoardHealth("2026-12-10", { now, timeZone: "UTC",
      boards: configuredBoards([{ id: "wellfound", enabled: true }], () => undefined),
      readers: storeBoardHealthReaders({ db, now }),
    });
    expect(report.boards[0]).toMatchObject({
      light: "worked", fullyWorked: true, openCoverage: 0, counts: { unworked: 0, held: 4, done: 3 },
      cause: "Worked · 4 held, next release 2026-12-14",
    });
  });
});
