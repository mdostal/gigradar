// apply_queue (PANT-1863): idempotent enqueue, drain order, leases, the
// status -> state mapping, deferral and crash recovery.
import { describe, expect, it } from "vitest";
import {
  claimNextApplyItem,
  clearPlatformHold,
  completeApplyItem,
  deferPlatform,
  enqueueApplication,
  extendApplyLease,
  getApplyItem,
  getPlatformHold,
  listApplyQueue,
  peekOrderedApplyItems,
  recoverStaleApplyItems,
  requeueAnswered,
  requeueApplyItem,
  requeueParked,
} from "../apply-queue.js";
import { defaultCoverLetterSettings } from "../../apply/cover-letter.js";
import { listCoverLetterSettings, saveCoverLetterSettings } from "../cover-letters.js";
import { withTransaction } from "../db.js";
import { recordScan, setStatus } from "../gigs.js";
import type { GigStatus } from "../types.js";
import { dismissNeedsAnswer, raiseNeedsAnswer, resolveNeedsAnswer } from "../needs-answer.js";
import { at, useTempDb } from "./apply-store-helpers.js";

const t = useTempDb("apply-queue");
const PLATFORM = "greenhouse";

function enqueue(id: string, extra: Partial<Parameters<typeof enqueueApplication>[0]> = {}, minute = 0) {
  return enqueueApplication(
    {
      gigKey: `src:${id}`,
      platform: PLATFORM,
      url: `https://boards.greenhouse.io/example/jobs/${id}`,
      company: "Example Robotics",
      role: `Staff Engineer ${id}`,
      ...extra,
    },
    { db: t.db(), now: at(minute) },
  );
}

function claim(minute: number, platform = PLATFORM, leaseMs = 10 * 60_000) {
  return claimNextApplyItem({ platform, lane: "lane-1", leaseMs, now: at(minute) }, { db: t.db() });
}

describe("enqueueApplication", () => {
  it("adds a queued item and reports it as new", () => {
    const { item, created } = enqueue("1", { payTop: 180, hasDraft: true });
    expect(created).toBe(true);
    expect(item).toMatchObject({
      gigKey: "src:1",
      platform: PLATFORM,
      company: "Example Robotics",
      role: "Staff Engineer 1",
      payTop: 180,
      hasDraft: true,
      state: "queued",
      attempts: 0,
      notBefore: null,
      lastStatus: null,
      createdAt: at(0),
    });
  });

  it("is a no-op for a gig already queued on that platform, whatever state it is in", () => {
    const first = enqueue("1").item;
    claim(1);
    completeApplyItem(first.id, { status: "submitted" }, { db: t.db(), now: at(2) });

    const again = enqueue("1", {}, 5);
    expect(again.created).toBe(false);
    expect(again.item.id).toBe(first.id);
    expect(again.item.state).toBe("done");
    expect(listApplyQueue({}, { db: t.db() })).toHaveLength(1);
  });

  it("keeps the same gig on two platforms as two items", () => {
    enqueue("1");
    const other = enqueue("1", { platform: "lever" });
    expect(other.created).toBe(true);
    expect(listApplyQueue({}, { db: t.db() })).toHaveLength(2);
  });

  it("a repeat enqueue records a draft or pay figure that appeared since, without touching state", () => {
    const first = enqueue("1").item;
    const again = enqueue("1", { hasDraft: true, payTop: 200 }, 5).item;
    expect(again).toMatchObject({ id: first.id, hasDraft: true, payTop: 200, state: "queued", attempts: 0, updatedAt: at(5) });
    // Nothing new: nothing touched.
    expect(enqueue("1", {}, 6).item).toMatchObject({ hasDraft: true, payTop: 200, updatedAt: at(5) });
  });
});

describe("claimNextApplyItem", () => {
  it("drains items with a draft first, then highest pay, then oldest", () => {
    enqueue("old-no-pay", {}, 0);
    enqueue("low-pay", { payTop: 100 }, 1);
    enqueue("high-pay", { payTop: 300 }, 2);
    enqueue("draft-low-pay", { payTop: 50, hasDraft: true }, 3);
    enqueue("draft-high-pay", { payTop: 250, hasDraft: true }, 4);
    enqueue("young-no-pay", {}, 5);

    const order: string[] = [];
    for (let item = claim(10); item; item = claim(10)) order.push(item.gigKey);
    expect(order).toEqual([
      "src:draft-high-pay",
      "src:draft-low-pay",
      "src:high-pay",
      "src:low-pay",
      "src:old-no-pay",
      "src:young-no-pay",
    ]);
    expect(listApplyQueue({}, { db: t.db() }).map((i) => i.gigKey)).toEqual(order);
  });

  it("marks the item running with a lease and counts the attempt", () => {
    enqueue("1");
    const item = claim(10);
    expect(item).toMatchObject({ state: "running", attempts: 1, leaseOwner: "lane-1", leaseExpiresAt: at(20), updatedAt: at(10) });
    expect(claim(10)).toBeNull();
  });

  it("only claims from the platform asked for", () => {
    enqueue("1", { platform: "lever" });
    expect(claim(1)).toBeNull();
    expect(claim(1, "lever")?.gigKey).toBe("src:1");
  });

  it("holds an item back until its not_before has passed", () => {
    enqueue("1", { notBefore: at(60) });
    expect(claim(59)).toBeNull();
    expect(claim(60)?.gigKey).toBe("src:1");
  });

  it("can run inside a caller's transaction", () => {
    enqueue("1");
    const item = withTransaction(t.db(), () => claim(1));
    expect(item?.state).toBe("running");
  });
});

describe("rows whose gig is closed", () => {
  function scan(...ids: string[]) {
    const gigs = ids.map((id) => ({
      sourceId: "src", externalId: id, title: `Staff Engineer ${id}`, company: `Example ${id}`,
      url: `https://boards.greenhouse.io/example/jobs/${id}`,
    }));
    recordScan([{ sourceId: "src", gigs }], { db: t.db(), now: at(0) });
    for (const id of ids) enqueue(id, { company: `Example ${id}` });
  }
  const markUnavailable = (id: string) =>
    t.db().prepare("UPDATE gigs SET unavailable_since = ? WHERE key = ?").run(at(1), `src:${id}`);
  const peek = () => peekOrderedApplyItems({ platform: PLATFORM, now: at(10) }, { db: t.db() });

  it.each<GigStatus>(["applied", "interview", "archived", "ignored"])("skips a gig that is %s, with the reason", (status) => {
    scan("closed", "open");
    setStatus("src:closed", status, { db: t.db() });

    const { items, skipped } = peek();
    expect(items.map((i) => i.item.gigKey)).toEqual(["src:open"]);
    expect(skipped).toEqual([{ gigKey: "src:closed", reason: `gig is ${status}` }]);
    expect(claim(10)?.gigKey).toBe("src:open");
    expect(claim(10)).toBeNull();
    // Skipping changes nothing: the row is still waiting if the gig is set back to new.
    expect(listApplyQueue({ gigKey: "src:closed" }, { db: t.db() })[0]).toMatchObject({ state: "queued", attempts: 0 });
    setStatus("src:closed", "new", { db: t.db() });
    expect(claim(10)?.gigKey).toBe("src:closed");
  });

  it("skips a gig whose listing is unavailable", () => {
    scan("gone");
    markUnavailable("gone");
    expect(peek()).toEqual({ items: [], skipped: [{ gigKey: "src:gone", reason: "listing unavailable" }] });
    expect(claim(10)).toBeNull();
  });

  it("gives the closed gig as the reason even while the platform is on hold", () => {
    scan("closed");
    setStatus("src:closed", "archived", { db: t.db() });
    deferPlatform(PLATFORM, at(60), { db: t.db(), now: at(1) });
    expect(peek().skipped).toEqual([{ gigKey: "src:closed", reason: "gig is archived" }]);
  });

  it("still hands out a row that needs a check, whatever became of its gig", () => {
    scan("archived", "gone");
    t.db().prepare("UPDATE apply_queue SET needs_check = 1").run();
    setStatus("src:archived", "archived", { db: t.db() });
    markUnavailable("gone");
    expect(peek().skipped).toEqual([]);
    expect([claim(10), claim(10)].map((i) => [i?.gigKey, i?.needsCheck])).toEqual([["src:archived", true], ["src:gone", true]]);
  });

  it("still hands out a row whose gig is not in the store", () => {
    enqueue("unknown");
    expect(peek().skipped).toEqual([]);
    expect(claim(10)?.gigKey).toBe("src:unknown");
  });
});

describe("completeApplyItem", () => {
  function finish(status: Parameters<typeof completeApplyItem>[1]["status"], note?: string) {
    const item = enqueue("1").item;
    claim(1);
    return completeApplyItem(item.id, { status, note }, { db: t.db(), now: at(2) }).item;
  }

  it.each(["submitted", "duplicate", "closed", "skipped"] as const)("%s finishes the item", (status) => {
    expect(finish(status, "a note")).toMatchObject({
      state: "done",
      lastStatus: status,
      lastNote: "a note",
      leaseOwner: null,
      leaseExpiresAt: null,
      updatedAt: at(2),
    });
  });

  it.each(["needs-answer", "needs-human", "blocked", "filled"] as const)("%s parks the item for the person", (status) => {
    expect(finish(status)).toMatchObject({ state: "parked", lastStatus: status });
  });

  it("failed goes back to the queue with a growing backoff until the attempts run out, then parks", () => {
    const { id } = enqueue("1").item;
    expect(claim(10)?.attempts).toBe(1);
    expect(completeApplyItem(id, { status: "failed", note: "timeout" }, { db: t.db(), now: at(11) }).item).toMatchObject({
      state: "queued",
      lastStatus: "failed",
      notBefore: at(16), // 5 minutes x 1 attempt
    });
    expect(claim(15)).toBeNull();
    expect(claim(20)?.attempts).toBe(2);
    expect(completeApplyItem(id, { status: "failed" }, { db: t.db(), now: at(21) }).item.notBefore).toBe(at(31)); // 5 minutes x 2
    expect(claim(30)).toBeNull();
    expect(claim(40)?.attempts).toBe(3);
    expect(completeApplyItem(id, { status: "failed" }, { db: t.db(), now: at(41) }).item).toMatchObject({ state: "parked", notBefore: null });
    expect(claim(90)).toBeNull();
  });

  it("honours a custom attempt maximum", () => {
    const { id } = enqueue("1").item;
    claim(1);
    expect(completeApplyItem(id, { status: "failed", maxAttempts: 1 }, { db: t.db(), now: at(2) }).item.state).toBe("parked");
  });

  it("rate-limited defers the item for a day and does not count the attempt", () => {
    const item = finish("rate-limited");
    expect(item).toMatchObject({ state: "deferred", attempts: 0, notBefore: at(2 + 24 * 60) });
    expect(claim(2 + 24 * 60 - 1)).toBeNull();
    expect(claim(2 + 24 * 60)).toMatchObject({ id: item.id, state: "running", attempts: 1, notBefore: null });
  });

  it("a late result never undoes a recorded submission", () => {
    const { id } = enqueue("1").item;
    claim(1);
    completeApplyItem(id, { status: "submitted", note: "confirmed" }, { db: t.db(), now: at(2) });
    const late = completeApplyItem(id, { status: "failed" }, { db: t.db(), now: at(3) });
    expect(late).toMatchObject({ ignored: true, item: { state: "done", lastStatus: "submitted", lastNote: "confirmed" } });
    expect(late.reason).toMatch(/done/);
  });

  it("throws for an unknown item", () => {
    expect(() => completeApplyItem(999, { status: "submitted" }, { db: t.db() })).toThrow(/no apply_queue item/i);
  });
});

describe("lease ownership", () => {
  it("a result from a lane that no longer holds the lease is ignored and changes nothing", () => {
    const { id } = enqueue("1").item;
    claim(0); // lane-1, lease to minute 10
    recoverStaleApplyItems(at(11), { db: t.db() });
    claimNextApplyItem({ platform: PLATFORM, lane: "lane-2", now: at(12) }, { db: t.db() });

    const late = completeApplyItem(id, { status: "failed", lane: "lane-1" }, { db: t.db(), now: at(13) });
    expect(late.ignored).toBe(true);
    expect(late.reason).toMatch(/lane-2/);
    expect(late.item).toMatchObject({ state: "running", leaseOwner: "lane-2", attempts: 2 });
  });

  it.each(["closed", "duplicate"] as const)("a stale failed cannot requeue an item already done as %s", (status) => {
    const { id } = enqueue("1").item;
    claim(0);
    completeApplyItem(id, { status, lane: "lane-1" }, { db: t.db(), now: at(1) });
    const late = completeApplyItem(id, { status: "failed" }, { db: t.db(), now: at(2) });
    expect(late).toMatchObject({ ignored: true, item: { state: "done", lastStatus: status } });
  });

  it("a result for an item that was recovered and is waiting again is ignored", () => {
    const { id } = enqueue("1").item;
    claim(0);
    recoverStaleApplyItems(at(11), { db: t.db() });
    expect(completeApplyItem(id, { status: "closed", lane: "lane-1" }, { db: t.db(), now: at(12) })).toMatchObject({
      ignored: true,
      item: { state: "queued", lastStatus: "interrupted" },
    });
  });

  it("submitted is accepted from anyone, in any state: a real submission is never lost", () => {
    const { id } = enqueue("1").item;
    claim(0);
    recoverStaleApplyItems(at(11), { db: t.db() });
    claimNextApplyItem({ platform: PLATFORM, lane: "lane-2", now: at(12) }, { db: t.db() });

    const late = completeApplyItem(id, { status: "submitted", lane: "lane-1", note: "confirmed late" }, { db: t.db(), now: at(13) });
    expect(late).toMatchObject({ ignored: false, item: { state: "done", lastStatus: "submitted", leaseOwner: null } });
    // lane-2's heartbeat now fails, and its own result is ignored.
    expect(extendApplyLease(id, { lane: "lane-2", now: at(14) }, { db: t.db() })).toBeNull();
    expect(completeApplyItem(id, { status: "failed", lane: "lane-2" }, { db: t.db(), now: at(15) }).ignored).toBe(true);
  });

  it("extendApplyLease keeps a slow runner's item from being handed to another lane", () => {
    const { id } = enqueue("1").item;
    claim(0); // lease to minute 10
    expect(extendApplyLease(id, { lane: "lane-1", leaseMs: 10 * 60_000, now: at(9) }, { db: t.db() })).toMatchObject({
      state: "running",
      leaseExpiresAt: at(19),
      attempts: 1,
    });
    expect(recoverStaleApplyItems(at(16), { db: t.db() })).toEqual([]);
    expect(claimNextApplyItem({ platform: PLATFORM, lane: "lane-2", now: at(16) }, { db: t.db() })).toBeNull();
  });

  it("extendApplyLease fails for a lane that lost the lease, and for an item that is not running", () => {
    const { id } = enqueue("1").item;
    expect(extendApplyLease(id, { lane: "lane-1", now: at(0) }, { db: t.db() })).toBeNull(); // only queued
    claim(0);
    expect(extendApplyLease(id, { lane: "someone-else", now: at(1) }, { db: t.db() })).toBeNull();
    recoverStaleApplyItems(at(11), { db: t.db() });
    claimNextApplyItem({ platform: PLATFORM, lane: "lane-2", now: at(12) }, { db: t.db() });
    expect(extendApplyLease(id, { lane: "lane-1", now: at(13) }, { db: t.db() })).toBeNull();
    expect(extendApplyLease(999, { lane: "lane-1" }, { db: t.db() })).toBeNull();
  });

  it("an item re-claimed after its lane died is flagged for a check before it is filled again", () => {
    enqueue("1");
    expect(claim(0)?.needsCheck).toBe(false);
    expect(recoverStaleApplyItems(at(11), { db: t.db() })[0]?.needsCheck).toBe(true);
    const again = claimNextApplyItem({ platform: PLATFORM, lane: "lane-2", now: at(12) }, { db: t.db() });
    expect(again).toMatchObject({ needsCheck: true, lastStatus: "interrupted", attempts: 2 });
    // A result that did not verify the outcome keeps the flag; one that did clears it.
    expect(completeApplyItem(again!.id, { status: "failed", lane: "lane-2" }, { db: t.db(), now: at(13) }).item.needsCheck).toBe(true);
    const third = claimNextApplyItem({ platform: PLATFORM, lane: "lane-3", now: at(60) }, { db: t.db() });
    expect(third?.needsCheck).toBe(true);
    expect(completeApplyItem(third!.id, { status: "submitted", lane: "lane-3" }, { db: t.db(), now: at(61) }).item.needsCheck).toBe(false);
  });

  it("the same gig is never running on two platforms at once", () => {
    enqueue("1");
    enqueue("1", { platform: "lever" });
    expect(claim(0)?.platform).toBe(PLATFORM);
    expect(claim(0, "lever")).toBeNull();
    expect(() => t.db().prepare("UPDATE apply_queue SET state = 'running' WHERE platform = 'lever'").run()).toThrow(/UNIQUE/i);
    completeApplyItem(1, { status: "closed" }, { db: t.db(), now: at(1) });
    expect(claim(2, "lever")?.platform).toBe("lever");
  });
});

describe("a duplicate of an application still in flight", () => {
  function twoCopies() {
    const first = enqueue("1").item;
    const second = enqueue("2", { platform: "lever" }).item;
    claim(0);
    claim(1, "lever");
    const pending = completeApplyItem(second.id, { status: "duplicate", duplicateOf: first.id, note: "same role on greenhouse" }, { db: t.db(), now: at(2) });
    return { first, second, pending };
  }

  it("is parked as duplicate-pending, not finished, and the attempt is not counted", () => {
    const { first, pending } = twoCopies();
    expect(pending.item).toMatchObject({ state: "parked", lastStatus: "duplicate-pending", duplicateOf: first.id, attempts: 0 });
    expect(claim(3, "lever")).toBeNull();
  });

  it.each(["failed", "closed", "needs-human", "blocked", "skipped"] as const)("is released back to the queue when the other copy ends as %s", (status) => {
    const { first, second } = twoCopies();
    const outcome = completeApplyItem(first.id, { status, maxAttempts: 1 }, { db: t.db(), now: at(5) });
    expect(outcome.released.map((i) => i.id)).toEqual([second.id]);
    expect(getApplyItem(second.id, { db: t.db() })).toMatchObject({ state: "queued", duplicateOf: null, lastStatus: null });
  });

  it("becomes a finished duplicate when the other copy is submitted", () => {
    const { first, second } = twoCopies();
    expect(completeApplyItem(first.id, { status: "submitted" }, { db: t.db(), now: at(5) }).released).toEqual([]);
    expect(getApplyItem(second.id, { db: t.db() })).toMatchObject({ state: "done", lastStatus: "duplicate", duplicateOf: first.id });
  });

  it("keeps waiting while the other copy is filled, retried or recovered", () => {
    const { first, second } = twoCopies();
    completeApplyItem(first.id, { status: "filled" }, { db: t.db(), now: at(5) });
    expect(getApplyItem(second.id, { db: t.db() })?.lastStatus).toBe("duplicate-pending");
    // The owner sends the filled form by hand; that settles the copy.
    completeApplyItem(first.id, { status: "submitted" }, { db: t.db(), now: at(6) });
    expect(getApplyItem(second.id, { db: t.db() })).toMatchObject({ state: "done", lastStatus: "duplicate" });
  });

  it("keeps waiting when the other copy's lane dies until it is parked, and is released once that copy is verified as not sent", () => {
    const { first, second } = twoCopies();
    recoverStaleApplyItems(at(30), { db: t.db(), maxAttempts: 1 });
    // The dead lane may have submitted: the copy must not go ahead on a guess.
    expect(getApplyItem(first.id, { db: t.db() })).toMatchObject({ state: "parked", lastStatus: "interrupted", needsCheck: true });
    expect(getApplyItem(second.id, { db: t.db() })).toMatchObject({ state: "parked", lastStatus: "duplicate-pending" });

    requeueApplyItem(first.id, { db: t.db(), now: at(31), verifiedNotSent: true });
    claimNextApplyItem({ platform: first.platform, lane: "lane-3", now: at(32) }, { db: t.db() });
    const closed = completeApplyItem(first.id, { status: "closed", lane: "lane-3" }, { db: t.db(), now: at(33) });
    expect(closed.released.map((i) => i.id)).toEqual([second.id]);
    expect(getApplyItem(second.id, { db: t.db() })?.state).toBe("queued");
  });

  it("a duplicate of a finished submission is simply done", () => {
    const first = enqueue("1").item;
    const second = enqueue("2", { platform: "lever" }).item;
    claim(0);
    completeApplyItem(first.id, { status: "submitted" }, { db: t.db(), now: at(1) });
    claim(2, "lever");
    expect(completeApplyItem(second.id, { status: "duplicate", duplicateOf: first.id }, { db: t.db(), now: at(3) }).item).toMatchObject({
      state: "done",
      lastStatus: "duplicate",
    });
  });
});

describe("deferPlatform / platform holds", () => {
  it("holds back every waiting item of that platform, and only that platform", () => {
    enqueue("1");
    enqueue("2");
    enqueue("3", { platform: "lever" });
    expect(deferPlatform(PLATFORM, at(600), { db: t.db(), now: at(1) })).toBe(2);
    expect(getPlatformHold(PLATFORM, { db: t.db(), now: at(1) })).toBe(at(600));
    expect(getPlatformHold("lever", { db: t.db(), now: at(1) })).toBeNull();
    expect(claim(599)).toBeNull();
    expect(claim(599, "lever")?.gigKey).toBe("src:3");
    expect(getPlatformHold(PLATFORM, { db: t.db(), now: at(600) })).toBeNull();
    expect(claim(600)?.gigKey).toBe("src:1");
  });

  it("also holds items enqueued after the hold was set", () => {
    deferPlatform(PLATFORM, at(600), { db: t.db(), now: at(1) });
    enqueue("new", {}, 5);
    expect(claim(10)).toBeNull();
    expect(claimNextApplyItem({ now: at(10) }, { db: t.db() })).toBeNull(); // not through an any-platform claim either
    expect(claim(600)?.gigKey).toBe("src:new");
  });

  it("never shortens a longer hold, and can be cleared", () => {
    deferPlatform(PLATFORM, at(900), { db: t.db(), now: at(1) });
    deferPlatform(PLATFORM, at(600), { db: t.db(), now: at(2) });
    expect(getPlatformHold(PLATFORM, { db: t.db(), now: at(3) })).toBe(at(900));
    expect(clearPlatformHold(PLATFORM, { db: t.db() })).toBe(true);
    expect(clearPlatformHold(PLATFORM, { db: t.db() })).toBe(false);
    expect(getPlatformHold(PLATFORM, { db: t.db(), now: at(3) })).toBeNull();
  });
});

describe("recoverStaleApplyItems", () => {
  it("returns a running item whose lease expired to the queue", () => {
    enqueue("1");
    enqueue("2");
    claim(0); // lease until minute 10
    expect(recoverStaleApplyItems(at(9), { db: t.db() })).toEqual([]);

    const recovered = recoverStaleApplyItems(at(11), { db: t.db() });
    expect(recovered).toHaveLength(1);
    expect(recovered[0]).toMatchObject({ gigKey: "src:1", state: "queued", lastStatus: "interrupted", leaseOwner: null, leaseExpiresAt: null, needsCheck: true });
    expect(claim(12)).toMatchObject({ gigKey: "src:1", attempts: 2 });
  });

  it("parks an item that keeps dying once its attempts run out", () => {
    enqueue("1");
    for (const start of [0, 20, 40]) {
      claim(start);
      const [item] = recoverStaleApplyItems(at(start + 11), { db: t.db() });
      expect(item?.state).toBe(start === 40 ? "parked" : "queued");
    }
  });
});

describe("requeueing parked items", () => {
  const Q1 = "Are you authorized to work in the United States?";
  const Q2 = "What is your notice period?";

  /** Enqueues, claims and parks one item with the given status. */
  function park(id: string, status: Parameters<typeof completeApplyItem>[1]["status"], platform = PLATFORM, minute = 0) {
    const item = enqueue(id, { platform }).item;
    claimNextApplyItem({ platform, lane: "lane-1", now: at(minute) }, { db: t.db() });
    completeApplyItem(item.id, { status }, { db: t.db(), now: at(minute + 1) });
    return item;
  }

  function ask(id: string, question: string, platform = PLATFORM) {
    return raiseNeedsAnswer({ question, kind: "text", gigKey: `src:${id}`, platform }, { db: t.db(), now: at(0) }).item;
  }

  it("requeueAnswered returns the postings that were waiting on that question, with a fresh attempt count", () => {
    const a = park("1", "needs-answer");
    const q = ask("1", Q1);
    resolveNeedsAnswer(q.id, { answerTopic: "work-authorization" }, { db: t.db(), now: at(5) });

    const requeued = requeueAnswered(q.id, { db: t.db(), now: at(6) });
    expect(requeued.map((i) => i.id)).toEqual([a.id]);
    expect(requeued[0]).toMatchObject({ state: "queued", attempts: 0, lastStatus: "needs-answer", updatedAt: at(6) });
    expect(requeueAnswered(q.id, { db: t.db() })).toEqual([]);
  });

  it("leaves a posting that still has another open question parked", () => {
    const a = park("1", "needs-answer");
    const q1 = ask("1", Q1);
    const q2 = ask("1", Q2);
    resolveNeedsAnswer(q1.id, { answerTopic: "work-authorization" }, { db: t.db() });
    expect(requeueAnswered(q1.id, { db: t.db() })).toEqual([]);
    expect(getApplyItem(a.id, { db: t.db() })?.state).toBe("parked");

    resolveNeedsAnswer(q2.id, { answerTopic: "notice-period" }, { db: t.db() });
    expect(requeueAnswered(q2.id, { db: t.db() }).map((i) => i.id)).toEqual([a.id]);
  });

  it("a dismissed question blocks like an open one: it was never answered, so the form still cannot be completed", () => {
    const a = park("1", "needs-answer");
    const q1 = ask("1", Q1);
    const q2 = ask("1", Q2);
    expect(requeueAnswered(q1.id, { db: t.db() })).toEqual([]); // q1 itself is still open
    dismissNeedsAnswer(q2.id, { db: t.db() });
    resolveNeedsAnswer(q1.id, { answerTopic: "work-authorization" }, { db: t.db() });
    expect(requeueAnswered(q1.id, { db: t.db() })).toEqual([]);
    expect(getApplyItem(a.id, { db: t.db() })?.state).toBe("parked");
    // Answering it after all releases the item.
    resolveNeedsAnswer(q2.id, { answerTopic: "notice-period" }, { db: t.db() });
    expect(requeueAnswered(q2.id, { db: t.db() }).map((i) => i.id)).toEqual([a.id]);
  });

  it("only touches the platform the question was asked on, and only items parked for an answer", () => {
    const asked = park("1", "needs-answer", PLATFORM, 0);
    const otherPlatform = park("1", "needs-answer", "lever", 10);
    const filled = park("2", "filled", PLATFORM, 20);
    const blocked = park("3", "blocked", PLATFORM, 30);
    const human = park("4", "needs-human", PLATFORM, 40);
    const q = ask("1", Q1);
    for (const id of ["2", "3", "4"]) ask(id, Q1);
    resolveNeedsAnswer(q.id, { answerTopic: "work-authorization" }, { db: t.db() });

    expect(requeueAnswered(q.id, { db: t.db() }).map((i) => i.id)).toEqual([asked.id]);
    for (const item of [otherPlatform, filled, blocked, human]) {
      expect(getApplyItem(item.id, { db: t.db() })).toMatchObject({ state: "parked", attempts: 1 });
    }
  });

  it("requeueParked applies the same rules to the given gigs", () => {
    const a = park("1", "needs-answer", PLATFORM, 0);
    const b = park("2", "needs-answer", PLATFORM, 10);
    const filled = park("3", "filled", PLATFORM, 20);
    const stillOpen = park("4", "needs-answer", PLATFORM, 30);
    ask("4", Q2);

    const requeued = requeueParked(["src:1", "src:3", "src:4", "src:missing"], { db: t.db(), now: at(50) });
    expect(requeued.map((i) => i.id)).toEqual([a.id]);
    expect(getApplyItem(b.id, { db: t.db() })?.state).toBe("parked");
    expect(getApplyItem(filled.id, { db: t.db() })?.state).toBe("parked");
    expect(getApplyItem(stillOpen.id, { db: t.db() })?.state).toBe("parked");
    expect(requeueParked([], { db: t.db() })).toEqual([]);
  });

  it("requeueApplyItem is the deliberate retry: any item that is not running or submitted", () => {
    const filled = park("1", "filled", PLATFORM, 0);
    expect(requeueApplyItem(filled.id, { db: t.db(), now: at(5) })).toMatchObject({ state: "queued", attempts: 0, notBefore: null });

    const closed = enqueue("2").item;
    completeApplyItem(claim(10)!.id, { status: "failed" }, { db: t.db(), now: at(11) });
    expect(requeueApplyItem(filled.id, { db: t.db(), now: at(12) }).notBefore).toBeNull(); // clears the retry backoff too
    claim(13);
    expect(() => requeueApplyItem(filled.id, { db: t.db() })).toThrow(/running/);
    completeApplyItem(filled.id, { status: "submitted" }, { db: t.db(), now: at(14) });
    expect(() => requeueApplyItem(filled.id, { db: t.db() })).toThrow(/submitted/);
    expect(() => requeueApplyItem(999, { db: t.db() })).toThrow(/no apply_queue item/i);
    expect(closed.id).toBeGreaterThan(0);
  });
});

describe("listApplyQueue", () => {
  it("filters by state, platform and gig", () => {
    enqueue("1");
    enqueue("2", { platform: "lever" });
    claim(1);
    expect(listApplyQueue({ state: "running" }, { db: t.db() }).map((i) => i.gigKey)).toEqual(["src:1"]);
    expect(listApplyQueue({ state: ["queued", "running"] }, { db: t.db() })).toHaveLength(2);
    expect(listApplyQueue({ platform: "lever" }, { db: t.db() }).map((i) => i.gigKey)).toEqual(["src:2"]);
    expect(listApplyQueue({ gigKey: "src:2" }, { db: t.db() })).toHaveLength(1);
    expect(listApplyQueue({ limit: 1 }, { db: t.db() })).toHaveLength(1);
  });
});

it("persists a cover letter override only for its own queue entry", () => {
  const first = enqueue("first").item;
  const second = enqueue("second").item;
  const settings = { ...defaultCoverLetterSettings, override: "short note" as const, recipient: "Dana" };
  expect(saveCoverLetterSettings(first.id, settings, { db: t.db() })).toBe(true);
  expect(listCoverLetterSettings({ db: t.db() }).get(first.id)).toEqual(settings);
  expect(listCoverLetterSettings({ db: t.db() }).has(second.id)).toBe(false);
  expect(saveCoverLetterSettings(9999, settings, { db: t.db() })).toBe(false);
});
