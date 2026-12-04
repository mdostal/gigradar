// apply_queue (PANT-1863): idempotent enqueue, drain order, leases, the
// status -> state mapping, deferral and crash recovery.
import { describe, expect, it } from "vitest";
import {
  claimNextApplyItem,
  completeApplyItem,
  deferPlatform,
  enqueueApplication,
  getApplyItem,
  listApplyQueue,
  recoverStaleApplyItems,
  requeueParked,
} from "../apply-queue.js";
import { withTransaction } from "../db.js";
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
    expect(again).toMatchObject({ id: first.id, hasDraft: true, payTop: 200, state: "queued", updatedAt: first.updatedAt });
    expect(enqueue("1", {}, 6).item).toMatchObject({ hasDraft: true, payTop: 200 });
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

describe("completeApplyItem", () => {
  function finish(status: Parameters<typeof completeApplyItem>[1]["status"], note?: string) {
    const item = enqueue("1").item;
    claim(1);
    return completeApplyItem(item.id, { status, note }, { db: t.db(), now: at(2) });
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

  it("failed goes back to the queue until the attempts run out, then parks", () => {
    const { id } = enqueue("1").item;
    for (const attempt of [1, 2]) {
      expect(claim(attempt * 10)?.attempts).toBe(attempt);
      expect(completeApplyItem(id, { status: "failed", note: "timeout" }, { db: t.db(), now: at(attempt * 10 + 1) })).toMatchObject({
        state: "queued",
        lastStatus: "failed",
      });
    }
    expect(claim(30)?.attempts).toBe(3);
    expect(completeApplyItem(id, { status: "failed" }, { db: t.db(), now: at(31) }).state).toBe("parked");
    expect(claim(40)).toBeNull();
  });

  it("honours a custom attempt maximum", () => {
    const { id } = enqueue("1").item;
    claim(1);
    expect(completeApplyItem(id, { status: "failed", maxAttempts: 1 }, { db: t.db(), now: at(2) }).state).toBe("parked");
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
    expect(completeApplyItem(id, { status: "failed" }, { db: t.db(), now: at(3) })).toMatchObject({
      state: "done",
      lastStatus: "submitted",
      lastNote: "confirmed",
    });
  });

  it("throws for an unknown item", () => {
    expect(() => completeApplyItem(999, { status: "submitted" }, { db: t.db() })).toThrow(/no apply_queue item/i);
  });
});

describe("deferPlatform", () => {
  it("holds back every waiting item of that platform, and only that platform", () => {
    enqueue("1");
    enqueue("2");
    enqueue("3", { platform: "lever" });
    expect(deferPlatform(PLATFORM, at(600), { db: t.db(), now: at(1) })).toBe(2);
    expect(claim(599)).toBeNull();
    expect(claim(599, "lever")?.gigKey).toBe("src:3");
    expect(claim(600)?.gigKey).toBe("src:1");
  });

  it("never shortens a longer hold an item already has", () => {
    enqueue("1", { notBefore: at(900) });
    deferPlatform(PLATFORM, at(600), { db: t.db() });
    expect(getApplyItem(1, { db: t.db() })?.notBefore).toBe(at(900));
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
    expect(recovered[0]).toMatchObject({ gigKey: "src:1", state: "queued", lastStatus: "interrupted", leaseOwner: null, leaseExpiresAt: null });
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

describe("requeueParked", () => {
  it("returns parked items of the given gigs to the queue with a fresh attempt count", () => {
    const a = enqueue("1").item;
    const b = enqueue("2").item;
    claim(1);
    completeApplyItem(a.id, { status: "needs-answer" }, { db: t.db(), now: at(2) });
    claim(3);
    completeApplyItem(b.id, { status: "needs-answer" }, { db: t.db(), now: at(4) });

    const requeued = requeueParked(["src:1", "src:missing"], { db: t.db(), now: at(5) });
    expect(requeued.map((i) => i.gigKey)).toEqual(["src:1"]);
    expect(requeued[0]).toMatchObject({ state: "queued", attempts: 0, lastStatus: "needs-answer" });
    expect(getApplyItem(b.id, { db: t.db() })?.state).toBe("parked");
    expect(requeueParked([], { db: t.db() })).toEqual([]);
  });

  it("leaves items that are not parked alone", () => {
    const a = enqueue("1").item;
    claim(1);
    completeApplyItem(a.id, { status: "submitted" }, { db: t.db(), now: at(2) });
    expect(requeueParked(["src:1"], { db: t.db() })).toEqual([]);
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
