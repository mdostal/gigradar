// #670: a board found signed out is put to the owner once, and later paced
// slots skip it until a report shows it signed in again. Invented fixtures.
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { closeDb, enqueueApplication, getDb } from "../../store/index.js";
import { applyOverview } from "../apply-loop.js";
import { reportBrowserApply } from "../browser-report.js";
import { listApplyBatch } from "../queue.js";
import { listIssues } from "../../notify/issues.js";
import { listStuckApplications } from "../stuck.js";
import { signedOutBoard, signedOutBoards } from "../signed-out.js";

vi.mock("../../notify/desktop.js", () => ({ sendDesktopNotification: vi.fn() }));
const platform = "example-board";
const at = (minutes: number) => new Date(Date.UTC(2026, 0, 5, 9, 0, 0) + minutes * 60_000).toISOString();

beforeEach(() => {
  vi.stubEnv("GIGRADAR_DB_PATH", ":memory:");
  const db = getDb();
  for (const id of ["a", "b", "c", "d"]) {
    db.prepare(`INSERT INTO gigs(key,source_id,external_id,title,url,first_seen,last_seen)
      VALUES (?, 'board', ?, 'Example role', ?, ?, ?)`).run(`board:${id}`, id, `https://example.test/jobs/${id}`, at(-60), at(-60));
    enqueueApplication({ gigKey: `board:${id}`, platform, url: `https://example.test/jobs/${id}`, company: `Example Co ${id}`, role: "Example role" },
      { db, now: at(-60) });
  }
});
afterEach(() => { closeDb(); vi.unstubAllEnvs(); });

const signIn = (reportId: string, gig: string, minute: number) => reportBrowserApply(
  { reportId, observedAt: at(minute), platform, gigKey: `board:${gig}`, status: "blocked", reason: "sign-in" }, { now: at(minute) });

it("asks the owner on the first sign-in block only, then again after the board was signed in", () => {
  const first = signIn("slot-1", "a", 0);
  expect(first.ownerAction?.reason).toBe("sign-in");
  expect(first.signedOut).toEqual({ since: at(0), alreadyReported: false });

  const second = signIn("slot-2", "b", 120);
  expect(second.ownerAction).toBeUndefined();
  expect(second.signedOut).toEqual({ since: at(0), alreadyReported: true });

  // A retry of either observation answers the same way.
  expect(signIn("slot-1", "a", 0)).toMatchObject({ replayed: true, ownerAction: { reason: "sign-in" }, signedOut: { alreadyReported: false } });
  const replay = signIn("slot-2", "b", 120);
  expect(replay).toMatchObject({ replayed: true, signedOut: { since: at(0), alreadyReported: true } });
  expect(replay.ownerAction).toBeUndefined();

  reportBrowserApply({ reportId: "back", observedAt: at(200), platform, status: "signed-in" }, { now: at(200) });
  expect(signedOutBoard(platform, { now: at(300) })).toBeNull();
  const third = signIn("slot-3", "c", 240);
  expect(third.ownerAction?.reason).toBe("sign-in");
  expect(third.signedOut).toEqual({ since: at(240), alreadyReported: false });

  // Retries after the board came back still answer as they did when first stored.
  expect(signIn("slot-1", "a", 0).signedOut).toEqual({ since: at(0), alreadyReported: false });
  expect(signIn("slot-2", "b", 120).ownerAction).toBeUndefined();
});

it("raises one stuck notification per signed-out stretch, while every blocked gig stays listed", () => {
  signIn("s1", "a", 0);
  signIn("s2", "b", 30);
  signIn("s3", "c", 60);
  const open = listIssues({ open: true }).filter((i) => i.dedupeKey?.startsWith("stuck:"));
  expect(open.map((i) => i.context?.gigKey)).toEqual(["board:a"]);
  expect(listStuckApplications(at(60)).filter((i) => i.reason === "sign-in").map((i) => i.gigKey).sort())
    .toEqual(["board:a", "board:b", "board:c"]);
});

it("keeps the first block received as the one that asked when a block observed earlier arrives late", () => {
  signIn("first", "a", 30);
  const late = signIn("late", "b", 10);
  expect(late.ownerAction).toBeUndefined();
  expect(late.signedOut).toEqual({ since: at(30), alreadyReported: true });
  expect(signIn("first", "a", 30).signedOut).toEqual({ since: at(30), alreadyReported: false });
  expect(signedOutBoard(platform, { now: at(60) })?.reportId).toBe("first");
});

it("orders a block and a signed-in report observed at the same instant by arrival", () => {
  signIn("s1", "a", 0);
  reportBrowserApply({ reportId: "back", observedAt: at(0), platform, status: "signed-in" }, { now: at(0) });
  expect(signedOutBoard(platform, { now: at(1) })).toBeNull();
});

it("lapses after a day: the batch stops skipping and the next block asks again", () => {
  signIn("s1", "a", 0);
  expect(signedOutBoard(platform, { now: at(23 * 60) })?.reportId).toBe("s1");
  expect(signedOutBoard(platform, { now: at(24 * 60) })).toBeNull();
  expect(listApplyBatch({}, { platform }, { now: at(24 * 60) }).skipped.some((s) => s.reason === "signed out")).toBe(false);
  const again = reportBrowserApply({ reportId: "s2", observedAt: at(25 * 60), platform, gigKey: "board:b", status: "blocked", reason: "sign-in" },
    { now: at(25 * 60) });
  expect(again.ownerAction?.reason).toBe("sign-in");
  expect(again.signedOut).toEqual({ since: at(25 * 60), alreadyReported: false });
});

it("ends the stretch on a started, filled or needs-answer report on the same platform only", () => {
  signIn("s1", "a", 0);
  reportBrowserApply({ reportId: "other", observedAt: at(10), platform: "other-board", gigKey: "board:d", status: "started" }, { now: at(10) });
  expect(signedOutBoard(platform, { now: at(60) })?.reportId).toBe("s1");
  reportBrowserApply({ reportId: "open", observedAt: at(20), platform, gigKey: "board:b", status: "started" }, { now: at(20) });
  expect(signedOutBoard(platform, { now: at(300) })).toBeNull();
});

it("leaves an old sign-in block observed before the board was signed in out of the stretch", () => {
  reportBrowserApply({ reportId: "open", observedAt: at(30), platform, gigKey: "board:b", status: "started" }, { now: at(30) });
  const stale = signIn("old", "a", 10);
  expect(stale.signedOut).toBeUndefined();
  // The board is known to be signed in, so the late block asks nobody.
  expect(stale.ownerAction).toBeUndefined();
  expect(listIssues({ open: true }).filter((i) => i.dedupeKey?.startsWith("stuck:"))).toEqual([]);
  expect(signedOutBoards({ now: at(60) }).size).toBe(0);
});

it("shows the signed-out board in the overview and skips its gigs in the next batch", () => {
  const config = {};
  expect(listApplyBatch(config, { platform }, { now: at(0) }).items).toHaveLength(4);
  signIn("s1", "a", 0);
  const overview = applyOverview(config, { now: at(60) });
  expect(overview.platforms.find((p) => p.platform === platform)?.signedOutSince).toBe(at(0));
  const batch = listApplyBatch(config, { platform }, { now: at(60) });
  expect(batch.items).toEqual([]);
  expect(batch.budgets[0]?.signedOutSince).toBe(at(0));
  expect(batch.skipped.filter((s) => s.reason === "signed out").map((s) => s.gigKey).sort())
    .toEqual(["board:b", "board:c", "board:d"]);

  reportBrowserApply({ reportId: "back", observedAt: at(90), platform, status: "signed-in" }, { now: at(90) });
  expect(listApplyBatch(config, { platform }, { now: at(120) }).items.length).toBeGreaterThan(0);
});
