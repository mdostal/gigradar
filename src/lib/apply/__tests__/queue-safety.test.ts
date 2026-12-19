// Double-submission scenarios against the apply queue's policy layer: a
// lane that dies after submitting, twins of an unverified item, stale lanes
// that report late, a duplicate check that cannot settle, and the daily cap
// after a crash. Real temp SQLite db, same setup as queue.test.ts.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { closeDb, getDb } from "../../store/db.js";
import {
  claimNextApplyItem,
  enqueueApplication,
  extendApplyLease,
  finishApplyAttempt,
  getApplyAttempt,
  getApplyItem,
  markInterruptedAttempts,
  recoverStaleApplyItems,
  requeueApplyItem,
  startApplyAttempt,
  type StoredApplyQueueItem,
} from "../../store/index.js";
import type { Config } from "../../types.js";
import { nextApplyItem, recordApplyResult, remainingToday } from "../queue.js";

const DAY = 24 * 60;
const LEASE = 10 * 60_000;
/** ISO datetime `minutes` after 2026-03-02T09:00Z. */
const at = (minutes: number) => new Date(Date.UTC(2026, 2, 2, 9, 0, 0) + minutes * 60_000).toISOString();

let tmpDir: string;
let db: DatabaseSync;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gigradar-apply-queue-safety-test-"));
  vi.stubEnv("GIGRADAR_DB_PATH", path.join(tmpDir, "gigs.db"));
  vi.stubEnv("XDG_DATA_HOME", tmpDir);
  db = getDb();
});

afterEach(() => {
  vi.unstubAllEnvs();
  closeDb();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

const cfg = (apply?: Config["apply"]): Pick<Config, "apply"> => ({ apply });

function enqueue(gigKey: string, platform: string, extra: { company?: string; role?: string; payTop?: number } = {}) {
  return enqueueApplication(
    { gigKey, platform, url: `https://example.test/${platform}/${gigKey}`, company: `Example Co ${gigKey}`, role: "Staff Engineer", ...extra },
    { db, now: at(-60) },
  ).item;
}

function next(platform: string, minute: number, lane?: string, config = cfg()) {
  return nextApplyItem({ platform, lane, config, now: at(minute), leaseMs: LEASE }, { db });
}

/** Starts the attempt for a claimed item the way a lane does. */
function start(item: StoredApplyQueueItem, minute: number, lane?: string) {
  return startApplyAttempt({ queueId: item.id, gigKey: item.gigKey, platform: item.platform, lane }, { db, now: at(minute) });
}

describe("a lane that submitted on the site and died", () => {
  it("the item is handed out flagged until an attempt verifies the outcome, whatever unverified results come between", () => {
    const item = enqueue("src:1", "greenhouse");
    const a = next("greenhouse", 0, "lane-a").item!;
    start(a, 0, "lane-a");
    // lane-a submits on the site and dies before reporting.

    const b = next("greenhouse", 11, "lane-b").item!;
    expect(b).toMatchObject({ id: item.id, needsCheck: true });
    // lane-b cannot verify (the site is down) and reports failed.
    recordApplyResult(b.id, start(b, 11, "lane-b"), { status: "failed", reasons: ["site unreachable"] }, { db, now: at(12) });
    expect(getApplyItem(item.id, { db })).toMatchObject({ state: "queued", lastStatus: "failed", needsCheck: true });

    const c = next("greenhouse", 60, "lane-c").item!;
    expect(c).toMatchObject({ id: item.id, needsCheck: true });
    // lane-c finds the application on the site.
    const outcome = recordApplyResult(c.id, start(c, 60, "lane-c"), { status: "submitted", confirmation: "Already applied" }, { db, now: at(61) });
    expect(outcome.item).toMatchObject({ state: "done", lastStatus: "submitted", needsCheck: false });
  });

  it("the same gig on another platform is not handed out while the first is unverified", () => {
    const lever = enqueue("src:1", "lever", { company: "Example Co" });
    const greenhouse = enqueue("src:1", "greenhouse", { company: "Example Co" });
    start(next("lever", 0, "lane-a").item!, 0, "lane-a");
    // lane-a submits on lever and dies.

    const result = next("greenhouse", 11, "lane-b");
    expect(result.item).toBeNull();
    expect(result.duplicates.map((d) => d.item.id)).toEqual([greenhouse.id]);
    expect(getApplyItem(lever.id, { db })).toMatchObject({ state: "queued", lastStatus: "interrupted", needsCheck: true });
    expect(getApplyItem(greenhouse.id, { db })).toMatchObject({ state: "parked", lastStatus: "duplicate-pending", duplicateOf: lever.id });

    // The lever item itself can still be claimed, flagged, so it can be verified.
    const again = next("lever", 12, "lane-b").item!;
    expect(again).toMatchObject({ id: lever.id, needsCheck: true });
    // Verified as not sent and the posting has closed: the other copy comes back.
    const closed = recordApplyResult(again.id, start(again, 12, "lane-b"), { status: "closed", verifiedNotSent: true }, { db, now: at(13) });
    expect(closed.released.map((i) => i.id)).toEqual([greenhouse.id]);
    expect(next("greenhouse", 14, "lane-b").item).toMatchObject({ id: greenhouse.id, needsCheck: false });
  });

  it("the same role under another gig key is not handed out while the first is unverified", () => {
    const first = enqueue("board-a:1", "lever", { company: "Example Co, Inc." });
    const second = enqueue("board-b:9", "greenhouse", { company: "Example Co" });
    start(next("lever", 0, "lane-a").item!, 0, "lane-a");

    const result = next("greenhouse", 11, "lane-b");
    expect(result.item).toBeNull();
    expect(getApplyItem(second.id, { db })).toMatchObject({ state: "parked", lastStatus: "duplicate-pending", duplicateOf: first.id });
  });

  it("with maxAttempts 1 the parked, unverified item still holds its duplicate back", () => {
    const config = cfg({ maxAttempts: 1 });
    const first = enqueue("board-a:1", "lever", { company: "Example Co", payTop: 200 });
    const second = enqueue("board-b:9", "lever", { company: "Example Co LLC", payTop: 100 });
    const a = next("lever", 0, "lane-a", config).item!;
    expect(a.id).toBe(first.id);
    start(a, 0, "lane-a");
    // lane-b starts on the other copy while lane-a is still running: it is parked behind it.
    expect(next("lever", 1, "lane-b", config).item).toBeNull();
    expect(getApplyItem(second.id, { db })).toMatchObject({ state: "parked", lastStatus: "duplicate-pending", duplicateOf: first.id });
    // lane-a submits and dies; with one attempt allowed the item is parked.

    const after = next("lever", 12, "lane-b", config);
    expect(after.item).toBeNull();
    expect(getApplyItem(first.id, { db })).toMatchObject({ state: "parked", lastStatus: "interrupted", needsCheck: true });
    expect(getApplyItem(second.id, { db })).toMatchObject({ state: "parked", lastStatus: "duplicate-pending" });

    // The owner checks the site, finds nothing was sent, and retries: the copy stays behind the retried item.
    requeueApplyItem(first.id, { db, now: at(20), verifiedNotSent: true });
    expect(next("lever", 21, "lane-b", config).item).toMatchObject({ id: first.id, needsCheck: false });
  });

  it("two unverified copies of one gig do not park each other forever", () => {
    const lever = enqueue("src:1", "lever", { company: "Example Co" });
    const greenhouse = enqueue("src:1", "greenhouse", { company: "Example Co" });
    start(claimNextApplyItem({ platform: "lever", lane: "lane-a", leaseMs: LEASE, now: at(0) }, { db })!, 0, "lane-a");
    recoverStaleApplyItems(at(11), { db });
    start(claimNextApplyItem({ platform: "greenhouse", lane: "lane-a", leaseMs: LEASE, now: at(12) }, { db })!, 12, "lane-a");
    recoverStaleApplyItems(at(23), { db });
    expect(getApplyItem(lever.id, { db })?.needsCheck).toBe(true);
    expect(getApplyItem(greenhouse.id, { db })?.needsCheck).toBe(true);

    expect(next("lever", 24, "lane-b").item).toBeNull();
    expect(getApplyItem(lever.id, { db })).toMatchObject({ lastStatus: "duplicate-pending", duplicateOf: greenhouse.id });
    // The copy the first is waiting on is handed out (flagged), not parked in turn.
    expect(next("greenhouse", 25, "lane-b").item).toMatchObject({ id: greenhouse.id, needsCheck: true });
  });
});

describe("a stale lane reporting after its item was taken back", () => {
  it.each([
    ["two unnamed lanes", undefined, undefined],
    ["two processes sharing a lane name", "worker", "worker"],
  ])("%s: the stale lane's failed does not requeue the item the live lane is filling", (_label, staleLane, liveLane) => {
    const item = enqueue("src:1", "greenhouse");
    const stale = claimNextApplyItem({ platform: "greenhouse", lane: staleLane, leaseMs: LEASE, now: at(0) }, { db })!;
    const staleAttempt = start(stale, 0, staleLane);
    // Recovered without the policy layer marking the attempt interrupted.
    recoverStaleApplyItems(at(11), { db });
    const live = claimNextApplyItem({ platform: "greenhouse", lane: liveLane, leaseMs: LEASE, now: at(12) }, { db })!;
    const liveAttempt = start(live, 12, liveLane);

    const late = recordApplyResult(item.id, staleAttempt, { status: "failed" }, { db, now: at(13) });
    expect(late.ignored).toBe(true);
    expect(getApplyAttempt(staleAttempt, { db })?.status).toBe("failed");
    expect(getApplyItem(item.id, { db })).toMatchObject({ state: "running", claimSeq: live.claimSeq });
    // Nobody else can claim it while the live lane holds it.
    expect(next("greenhouse", 14, "lane-c").item).toBeNull();

    // The stale lane's heartbeat with its claim is refused; the live lane's is kept.
    expect(extendApplyLease(item.id, { lane: staleLane, claimSeq: stale.claimSeq, now: at(14) }, { db })).toBeNull();
    expect(extendApplyLease(item.id, { lane: liveLane, claimSeq: live.claimSeq, now: at(14) }, { db })).not.toBeNull();

    const done = recordApplyResult(item.id, liveAttempt, { status: "submitted", confirmation: "Application received" }, { db, now: at(15) });
    expect(done).toMatchObject({ ignored: false, item: { state: "done", lastStatus: "submitted" } });
  });

  it("an attempt started with an explicit claim token is held to that claim", () => {
    const item = enqueue("src:1", "greenhouse");
    const stale = claimNextApplyItem({ platform: "greenhouse", leaseMs: LEASE, now: at(0) }, { db })!;
    recoverStaleApplyItems(at(11), { db });
    claimNextApplyItem({ platform: "greenhouse", leaseMs: LEASE, now: at(12) }, { db });
    // The stale lane only starts its attempt now, after the item was claimed again.
    const attemptId = startApplyAttempt(
      { queueId: item.id, gigKey: item.gigKey, platform: "greenhouse", claimSeq: stale.claimSeq },
      { db, now: at(13) },
    );
    expect(recordApplyResult(item.id, attemptId, { status: "failed" }, { db, now: at(14) }).ignored).toBe(true);
    expect(getApplyItem(item.id, { db })?.state).toBe("running");
  });
});

describe("a duplicate check that cannot settle", () => {
  it("a submitted attempt whose lane died before completing the item ends the drain instead of spinning", () => {
    const greenhouse = enqueue("src:1", "greenhouse", { company: "Example Co" });
    const lever = enqueue("src:1", "lever", { company: "Example Co" });
    const a = next("greenhouse", 0, "lane-a").item!;
    // The lane logs the submission with the store function and dies before completing the queue item.
    finishApplyAttempt(start(a, 0, "lane-a"), { status: "submitted", confirmation: "Application received" }, { db, now: at(1) });

    expect(next("greenhouse", 11, "lane-b").item).toBeNull();
    expect(next("greenhouse", 30, "lane-b").item).toBeNull();
    // The submission is what the queue says about the item, not "duplicate".
    expect(getApplyItem(greenhouse.id, { db })).toMatchObject({ state: "done", lastStatus: "submitted", needsCheck: false });

    const result = next("lever", 31, "lane-b");
    expect(result.item).toBeNull();
    expect(getApplyItem(lever.id, { db })).toMatchObject({ state: "done", lastStatus: "duplicate" });
  });

  it("an item sent back as not a duplicate after all is not claimable again straight away", () => {
    const earlier = enqueue("board-a:1", "lever", { company: "Example Co" });
    const later = enqueue("board-b:9", "greenhouse", { company: "Example Co" });
    const claimed = claimNextApplyItem({ platform: "lever", lane: "lane-a", leaseMs: LEASE, now: at(0) }, { db })!;
    recordApplyResult(claimed.id, start(claimed, 0, "lane-a"), { status: "closed" }, { db, now: at(1) });

    const mine = claimNextApplyItem({ platform: "greenhouse", lane: "lane-b", leaseMs: LEASE, now: at(2) }, { db })!;
    const outcome = recordApplyResult(mine.id, start(mine, 2, "lane-b"), { status: "duplicate", duplicateOf: earlier.id }, { db, now: at(3) });
    expect(outcome.item).toMatchObject({ id: later.id, state: "queued", attempts: 0 });
    expect(outcome.item.notBefore).not.toBeNull();
    expect(Date.parse(outcome.item.notBefore!)).toBeGreaterThan(Date.parse(at(3)));
    expect(claimNextApplyItem({ platform: "greenhouse", lane: "lane-b", leaseMs: LEASE, now: at(3) }, { db })).toBeNull();
  });
});

describe("the daily cap after a crash", () => {
  const config = cfg({ rateLimits: { greenhouse: { perDay: 1 } } });

  it("an interrupted, unverified attempt counts against the cap, and only that item may be claimed", () => {
    const first = enqueue("src:1", "greenhouse", { payTop: 100 });
    const second = enqueue("src:2", "greenhouse", { payTop: 200 });
    const a = next("greenhouse", 0, "lane-a", config).item!;
    expect(a.id).toBe(second.id);
    start(a, 0, "lane-a");
    // lane-a submits and dies.

    // Recovery happens in the next call; the unverified attempt uses the one slot.
    const b = next("greenhouse", 11, "lane-b", config);
    expect(remainingToday("greenhouse", config, { db, now: at(11) })).toBe(0);
    // The only thing handed out is the unverified item itself, to be checked: never a different item.
    expect(b.item).toMatchObject({ id: second.id, needsCheck: true });
    expect(next("greenhouse", 12, "lane-c", config)).toMatchObject({ item: null, reason: "cap-reached" });
    expect(getApplyItem(first.id, { db })?.state).toBe("queued");

    // lane-b verifies nothing was sent and gives the item up: the slot is free again.
    recordApplyResult(b.item!.id, start(b.item!, 11, "lane-b"), { status: "skipped", verifiedNotSent: true }, { db, now: at(13) });
    expect(remainingToday("greenhouse", config, { db, now: at(13) })).toBe(1);
    expect(next("greenhouse", 14, "lane-c", config).item).toMatchObject({ id: first.id });
  });

  it("stops counting once the interrupted attempt has aged out of the window", () => {
    enqueue("src:1", "greenhouse", { payTop: 200 });
    enqueue("src:2", "greenhouse", { payTop: 100 });
    start(next("greenhouse", 0, "lane-a", config).item!, 0, "lane-a");
    recoverStaleApplyItems(at(11), { db });
    markInterruptedAttempts(at(11), 0, { db });
    expect(next("greenhouse", DAY + 30, "lane-b", config).item).not.toBeNull();
    expect(remainingToday("greenhouse", config, { db, now: at(DAY + 30) })).toBe(1);
  });
});

describe("a duplicate-pending item whose earlier copy is never drained", () => {
  it("is released by a later drain once the earlier copy has sat queued for a week", () => {
    const earlier = enqueue("board-a:1", "lever", { company: "Example Co" });
    const later = enqueue("board-b:9", "greenhouse", { company: "Example Co" });
    // The earlier copy fails once on a platform nobody drains again.
    const claimed = next("lever", 0, "lane-a").item!;
    // While it runs, the other copy is claimed and parked behind it.
    expect(next("greenhouse", 1, "lane-b").item).toBeNull();
    expect(getApplyItem(later.id, { db })).toMatchObject({ lastStatus: "duplicate-pending", duplicateOf: earlier.id });
    recordApplyResult(claimed.id, start(claimed, 2, "lane-a"), { status: "failed" }, { db, now: at(3) });
    expect(getApplyItem(earlier.id, { db })).toMatchObject({ state: "queued", lastStatus: "failed" });

    expect(next("greenhouse", 6 * DAY, "lane-b").item).toBeNull();
    expect(next("greenhouse", 8 * DAY, "lane-b").item).toMatchObject({ id: later.id });
  });
});

describe("a result whose outcome is unknown: submit was clicked, no confirmation was seen", () => {
  const config = cfg({ rateLimits: { greenhouse: { perDay: 1 } } });

  it.each(["filled", "failed", "blocked"] as const)("a %s result flags the item, holds its other copy back and uses a cap slot", (status) => {
    const mine = enqueue("src:1", "greenhouse", { company: "Example Co", payTop: 300 });
    const twin = enqueue("src:1", "lever", { company: "Example Co" });
    const other = enqueue("src:2", "greenhouse", { company: "Example Co", role: "Data Engineer", payTop: 100 });
    const a = next("greenhouse", 0, "lane-a", config).item!;
    expect(a.id).toBe(mine.id);
    const outcome = recordApplyResult(a.id, start(a, 0, "lane-a"), { status, outcomeUnknown: true }, { db, now: at(1), config });
    expect(outcome.item).toMatchObject({ lastStatus: status, needsCheck: true });
    expect(outcome.attempt.outcomeUnknown).toBe(true);

    // The other copy of the gig is parked behind it, not handed out.
    expect(next("lever", 2, "lane-b", config).item).toBeNull();
    expect(getApplyItem(twin.id, { db })).toMatchObject({ lastStatus: "duplicate-pending", duplicateOf: mine.id });

    // The possible application uses the platform's one slot: a different item is not handed out.
    expect(remainingToday("greenhouse", config, { db, now: at(30) })).toBe(0);
    const later = next("greenhouse", 30, "lane-b", config);
    expect(later.item?.id).not.toBe(other.id);
    if (later.item) expect(later.item).toMatchObject({ id: mine.id, needsCheck: true });
    expect(getApplyItem(other.id, { db })?.state).toBe("queued");
  });

  it("is never handed out unflagged until verified, and the owner can say it was not sent", () => {
    const item = enqueue("src:1", "greenhouse");
    const a = next("greenhouse", 0, "lane-a").item!;
    recordApplyResult(a.id, start(a, 0, "lane-a"), { status: "failed", outcomeUnknown: true }, { db, now: at(1) });
    const b = next("greenhouse", 30, "lane-b").item!;
    expect(b).toMatchObject({ id: item.id, needsCheck: true });
    recordApplyResult(b.id, start(b, 30, "lane-b"), { status: "blocked" }, { db, now: at(31) });
    expect(requeueApplyItem(item.id, { db, now: at(40) }).needsCheck).toBe(true);
    expect(next("greenhouse", 41, "lane-c").item).toMatchObject({ id: item.id, needsCheck: true });
  });

  it("flags the item even when the reporting lane had lost it", () => {
    const item = enqueue("src:1", "greenhouse");
    const stale = claimNextApplyItem({ platform: "greenhouse", leaseMs: LEASE, now: at(0) }, { db })!;
    const staleAttempt = start(stale, 0);
    recoverStaleApplyItems(at(11), { db });
    requeueApplyItem(item.id, { db, now: at(12), verifiedNotSent: true });
    const live = claimNextApplyItem({ platform: "greenhouse", leaseMs: LEASE, now: at(13) }, { db })!;
    expect(live.needsCheck).toBe(false);

    const late = recordApplyResult(item.id, staleAttempt, { status: "failed", outcomeUnknown: true }, { db, now: at(14) });
    expect(late).toMatchObject({ ignored: true, item: { state: "running", needsCheck: true, claimSeq: live.claimSeq } });
  });

  it("a submitted result is not made unknown by the flag", () => {
    enqueue("src:1", "greenhouse");
    const a = next("greenhouse", 0, "lane-a").item!;
    const outcome = recordApplyResult(
      a.id,
      start(a, 0, "lane-a"),
      { status: "submitted", confirmation: "Application received", outcomeUnknown: true },
      { db, now: at(1) },
    );
    expect(outcome.item).toMatchObject({ state: "done", lastStatus: "submitted", needsCheck: false });
    expect(outcome.attempt.outcomeUnknown).toBe(false);
  });
});
