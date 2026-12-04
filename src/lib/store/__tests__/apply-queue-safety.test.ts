// The apply queue's double-submission guards at the store level: the sticky
// needs-check flag, the per-claim token, parked items waiting on a
// dismissed question, lifting a platform hold, and opening a database made
// by an earlier shape of these tables. Real temp SQLite db.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { afterEach, describe, expect, it } from "vitest";
import { finishApplyAttempt, getApplyAttempt, listApplyAttempts, NO_CLAIM, platformSubmissionTimes, startApplyAttempt } from "../apply-attempts.js";
import { recordApplyResult } from "../../apply/queue.js";
import {
  claimNextApplyItem,
  clearPlatformHold,
  completeApplyItem,
  deferPlatform,
  enqueueApplication,
  extendApplyLease,
  getApplyItem,
  markApplyItemSent,
  reconcileSubmittedApplyItems,
  recoverStaleApplyItems,
  releaseStaleDuplicatePending,
  requeueAnswered,
  requeueApplyItem,
  requeueParked,
} from "../apply-queue.js";
import { closeDb, getDb } from "../db.js";
import { dismissNeedsAnswer, needsAnswerKey, raiseNeedsAnswer, resolveNeedsAnswer } from "../needs-answer.js";
import { keyTokens } from "../text-key.js";
import { at, useTempDb } from "./apply-store-helpers.js";

const t = useTempDb("apply-queue-safety");
const PLATFORM = "greenhouse";
const LEASE = 10 * 60_000;

function enqueue(id: string, platform = PLATFORM, gigKey = `src:${id}`) {
  return enqueueApplication(
    { gigKey, platform, url: `https://example.test/jobs/${id}`, company: "Example Co", role: `Staff Engineer ${id}` },
    { db: t.db(), now: at(0) },
  ).item;
}

function claim(minute: number, lane: string | undefined = "lane-1", platform = PLATFORM) {
  return claimNextApplyItem({ platform, lane, leaseMs: LEASE, now: at(minute) }, { db: t.db() });
}

/** A claim by exactly this lane; undefined is an unnamed lane. */
function claimAs(minute: number, lane: string | undefined) {
  return claimNextApplyItem({ platform: PLATFORM, lane, leaseMs: LEASE, now: at(minute) }, { db: t.db() });
}

/** Claims at minute 0 and lets the lease expire: the lane died mid-attempt. */
function interrupted(id = "1") {
  const item = enqueue(id);
  claim(0);
  recoverStaleApplyItems(at(11), { db: t.db() });
  return item;
}

describe("the sticky needs-check flag", () => {
  it.each(["failed", "rate-limited", "needs-answer", "blocked", "needs-human", "filled", "closed", "skipped"] as const)(
    "survives a %s result from a lane that could not verify the outcome",
    (status) => {
      const item = interrupted();
      expect(getApplyItem(item.id, { db: t.db() })?.needsCheck).toBe(true);

      const again = claim(12, "lane-2")!;
      expect(again.needsCheck).toBe(true);
      const outcome = completeApplyItem(item.id, { status, lane: "lane-2" }, { db: t.db(), now: at(13) });
      expect(outcome.ignored).toBe(false);
      expect(outcome.item.lastStatus).toBe(status);
      expect(outcome.item.needsCheck).toBe(true);
    },
  );

  it("is still set on the claim after a failed check: the third lane is told to verify", () => {
    const item = interrupted();
    claim(12, "lane-2");
    completeApplyItem(item.id, { status: "failed", lane: "lane-2" }, { db: t.db(), now: at(13) });
    const third = claim(60, "lane-3")!;
    expect(third.id).toBe(item.id);
    expect(third.needsCheck).toBe(true);
  });

  it("is cleared by submitted, and by a duplicate that finishes the item", () => {
    const a = interrupted("1");
    claim(12, "lane-2");
    expect(completeApplyItem(a.id, { status: "submitted", lane: "lane-2" }, { db: t.db(), now: at(13) }).item.needsCheck).toBe(false);

    const b = interrupted("2");
    claim(12, "lane-2");
    expect(completeApplyItem(b.id, { status: "duplicate", lane: "lane-2" }, { db: t.db(), now: at(13) }).item.needsCheck).toBe(false);
  });

  it("is cleared by any result that says the site was checked and nothing had been sent", () => {
    const item = interrupted();
    claim(12, "lane-2");
    const outcome = completeApplyItem(item.id, { status: "failed", lane: "lane-2", verifiedNotSent: true }, { db: t.db(), now: at(13) });
    expect(outcome.item).toMatchObject({ state: "queued", lastStatus: "failed", needsCheck: false });
  });

  it("requeueApplyItem keeps it by default and clears it only when the owner says it was not sent", () => {
    const item = interrupted();
    claim(12, "lane-2");
    completeApplyItem(item.id, { status: "blocked", lane: "lane-2" }, { db: t.db(), now: at(13) });

    expect(requeueApplyItem(item.id, { db: t.db(), now: at(20) })).toMatchObject({ state: "queued", needsCheck: true });
    expect(requeueApplyItem(item.id, { db: t.db(), now: at(21), verifiedNotSent: false }).needsCheck).toBe(true);
    expect(requeueApplyItem(item.id, { db: t.db(), now: at(22), verifiedNotSent: true })).toMatchObject({ state: "queued", needsCheck: false });
    expect(claim(23, "lane-3")!.needsCheck).toBe(false);
  });

  it("is kept when the item is requeued because its question was answered", () => {
    const item = interrupted();
    claim(12, "lane-2");
    completeApplyItem(item.id, { status: "needs-answer", lane: "lane-2" }, { db: t.db(), now: at(13) });
    const q = raiseNeedsAnswer({ question: "Notice period?", kind: "text", gigKey: item.gigKey, platform: PLATFORM }, { db: t.db(), now: at(13) }).item;
    resolveNeedsAnswer(q.id, { answerTopic: "notice-period" }, { db: t.db(), now: at(14) });
    expect(requeueAnswered(q.id, { db: t.db(), now: at(15) })[0]).toMatchObject({ state: "queued", needsCheck: true });
  });
});

describe("lease ownership by claim", () => {
  it("exposes the claim's token on the claimed item and records it on the attempt", () => {
    const item = enqueue("1");
    const claimed = claim(0)!;
    expect(claimed.claimSeq).toEqual(expect.any(Number));
    const attemptId = startApplyAttempt({ queueId: item.id, gigKey: item.gigKey, platform: PLATFORM, claimSeq: claimed.claimSeq }, { db: t.db(), now: at(0) });
    expect(getApplyAttempt(attemptId, { db: t.db() })?.claimSeq).toBe(claimed.claimSeq);
  });

  it("an attempt started without the token by a lane that cannot show it holds the item never changes the item", () => {
    const item = enqueue("1");
    claim(0); // unnamed lane A claims and starts nothing yet
    recoverStaleApplyItems(at(11), { db: t.db() }); // A's lease ran out
    const live = claimAs(20, undefined)!; // unnamed lane B has it now
    expect(live.id).toBe(item.id);
    const stale = startApplyAttempt({ queueId: item.id, gigKey: item.gigKey, platform: PLATFORM }, { db: t.db(), now: at(21) });
    expect(getApplyAttempt(stale, { db: t.db() })?.claimSeq).toBe(NO_CLAIM);

    const outcome = recordApplyResult(item.id, stale, { status: "failed" }, { db: t.db(), now: at(22) });

    expect(outcome.ignored).toBe(true);
    expect(getApplyItem(item.id, { db: t.db() })).toMatchObject({ state: "running", claimSeq: live.claimSeq });
  });

  it("refuses an attempt whose gig or platform is not the item's", () => {
    const item = enqueue("1");
    claim(0);
    expect(() => startApplyAttempt({ queueId: item.id, gigKey: "src:other", platform: PLATFORM }, { db: t.db(), now: at(0) })).toThrow(/not src:other/);
    expect(() => startApplyAttempt({ queueId: 9999, gigKey: item.gigKey, platform: PLATFORM }, { db: t.db(), now: at(0) })).toThrow(/no apply_queue item/);
  });

  it("a lane that reports its own attempt as interrupted leaves the item flagged", () => {
    const item = enqueue("1");
    const claimed = claim(0)!;
    const attemptId = startApplyAttempt({ queueId: item.id, gigKey: item.gigKey, platform: PLATFORM, claimSeq: claimed.claimSeq }, { db: t.db(), now: at(0) });
    recordApplyResult(item.id, attemptId, { status: "interrupted" }, { db: t.db(), now: at(1) });
    expect(getApplyItem(item.id, { db: t.db() })?.needsCheck).toBe(true);
  });

  it("ignores a result from an earlier claim, for unnamed lanes and for lanes sharing a name", () => {
    for (const [id, lane] of [
      ["1", undefined],
      ["2", "shared-name"],
    ] as const) {
      const item = enqueue(id);
      const first = claimAs(0, lane)!;
      recoverStaleApplyItems(at(11), { db: t.db() });
      const second = claimAs(12, lane)!;
      expect(second.id).toBe(item.id);
      expect(second.claimSeq).not.toBe(first.claimSeq);

      const stale = completeApplyItem(item.id, { status: "failed", lane, claimSeq: first.claimSeq }, { db: t.db(), now: at(13) });
      expect(stale.ignored).toBe(true);
      expect(stale.reason).toMatch(/claim/);
      expect(getApplyItem(item.id, { db: t.db() })).toMatchObject({ state: "running", claimSeq: second.claimSeq });

      // The stale lane's heartbeat is refused too; the live lane's is not.
      expect(extendApplyLease(item.id, { lane, claimSeq: first.claimSeq, now: at(13) }, { db: t.db() })).toBeNull();
      expect(extendApplyLease(item.id, { lane, claimSeq: second.claimSeq, now: at(13) }, { db: t.db() })).not.toBeNull();

      const live = completeApplyItem(item.id, { status: "filled", lane, claimSeq: second.claimSeq }, { db: t.db(), now: at(14) });
      expect(live.ignored).toBe(false);
    }
  });

  it("still applies a submitted result from an earlier claim: a real submission is never lost", () => {
    const item = enqueue("1");
    const first = claimAs(0, undefined)!;
    recoverStaleApplyItems(at(11), { db: t.db() });
    claimAs(12, undefined);
    const outcome = completeApplyItem(item.id, { status: "submitted", claimSeq: first.claimSeq }, { db: t.db(), now: at(13) });
    expect(outcome).toMatchObject({ ignored: false, item: { state: "done", lastStatus: "submitted" } });
  });
});

describe("requeueParked / requeueAnswered and a dismissed question", () => {
  function parkedOn(id: string, question: string) {
    const item = enqueue(id);
    claim(0);
    completeApplyItem(item.id, { status: "needs-answer", lane: "lane-1" }, { db: t.db(), now: at(1) });
    const q = raiseNeedsAnswer({ question, kind: "text", gigKey: item.gigKey, platform: PLATFORM }, { db: t.db(), now: at(1) }).item;
    return { item, q };
  }

  it("leaves an item parked when its only question was dismissed", () => {
    const { item, q } = parkedOn("1", "What is your notice period?");
    dismissNeedsAnswer(q.id, { db: t.db() });
    expect(requeueParked([item.gigKey], { db: t.db(), now: at(5) })).toEqual([]);
    expect(getApplyItem(item.id, { db: t.db() })).toMatchObject({ state: "parked", lastStatus: "needs-answer" });
  });

  it("leaves an item parked when one question is answered and another was dismissed", () => {
    const { item, q } = parkedOn("1", "What is your notice period?");
    const other = raiseNeedsAnswer({ question: "Desired start date?", kind: "text", gigKey: item.gigKey, platform: PLATFORM }, { db: t.db(), now: at(1) }).item;
    dismissNeedsAnswer(other.id, { db: t.db() });
    resolveNeedsAnswer(q.id, { answerTopic: "notice-period" }, { db: t.db(), now: at(2) });
    expect(requeueAnswered(q.id, { db: t.db(), now: at(5) })).toEqual([]);
    expect(requeueParked([item.gigKey], { db: t.db(), now: at(5) })).toEqual([]);
    // Answering the dismissed one after all releases it.
    resolveNeedsAnswer(other.id, { answerTopic: "start-date" }, { db: t.db(), now: at(6) });
    expect(requeueParked([item.gigKey], { db: t.db(), now: at(7) }).map((i) => i.id)).toEqual([item.id]);
  });
});

describe("clearPlatformHold", () => {
  it("also releases the items the rate limit deferred", () => {
    const limited = enqueue("1");
    const waiting = enqueue("2");
    const elsewhere = enqueue("3", "lever");
    claim(0);
    completeApplyItem(limited.id, { status: "rate-limited", lane: "lane-1" }, { db: t.db(), now: at(1) });
    deferPlatform(PLATFORM, at(24 * 60), { db: t.db(), now: at(1) });
    claim(1, "lane-1", "lever");
    completeApplyItem(elsewhere.id, { status: "rate-limited", lane: "lane-1" }, { db: t.db(), now: at(2) });
    expect(getApplyItem(limited.id, { db: t.db() })?.notBefore).not.toBeNull();

    expect(clearPlatformHold(PLATFORM, { db: t.db() })).toBe(true);
    expect(getApplyItem(limited.id, { db: t.db() })).toMatchObject({ state: "deferred", notBefore: null });
    // Another platform's deferred item keeps its own hold.
    expect(getApplyItem(elsewhere.id, { db: t.db() })?.notBefore).not.toBeNull();
    expect([claim(3)!.id, claim(3)!.id].sort()).toEqual([limited.id, waiting.id].sort());
  });
});

describe("a submitted attempt is final whatever the queue row says", () => {
  it("reconcileSubmittedApplyItems finishes an item whose attempt was logged as submitted before the lane died", () => {
    const item = enqueue("1");
    claim(0);
    const attemptId = startApplyAttempt({ queueId: item.id, gigKey: item.gigKey, platform: PLATFORM, lane: "lane-1" }, { db: t.db(), now: at(0) });
    finishApplyAttempt(attemptId, { status: "submitted", confirmation: "Application received" }, { db: t.db(), now: at(1) });
    recoverStaleApplyItems(at(11), { db: t.db() });
    expect(getApplyItem(item.id, { db: t.db() })).toMatchObject({ state: "queued", lastStatus: "interrupted" });

    expect(reconcileSubmittedApplyItems(at(12), { db: t.db() }).map((i) => i.id)).toEqual([item.id]);
    expect(getApplyItem(item.id, { db: t.db() })).toMatchObject({ state: "done", lastStatus: "submitted", needsCheck: false });
    expect(reconcileSubmittedApplyItems(at(13), { db: t.db() })).toEqual([]);
  });
});

describe("releaseStaleDuplicatePending", () => {
  const DAY = 24 * 60;

  function pendingOn(earlierState: "queued" | "filled" | "interrupted", tag = "") {
    const earlier = enqueue(`1${tag}`, "lever", `src:same${tag}`);
    const later = enqueue(`2${tag}`, PLATFORM, `src:same${tag}`);
    if (earlierState !== "queued") {
      claim(0, "lane-1", "lever");
      if (earlierState === "filled") completeApplyItem(earlier.id, { status: "filled", lane: "lane-1" }, { db: t.db(), now: at(1) });
      else recoverStaleApplyItems(at(11), { db: t.db() });
    }
    claim(20);
    const parked = completeApplyItem(later.id, { status: "duplicate", lane: "lane-1", duplicateOf: earlier.id }, { db: t.db(), now: at(21) });
    expect(parked.item).toMatchObject({ state: "parked", lastStatus: "duplicate-pending", duplicateOf: earlier.id });
    return { earlier, later };
  }

  it("releases an item whose earlier copy has sat queued, untouched, past the limit", () => {
    const { later } = pendingOn("queued");
    expect(releaseStaleDuplicatePending(at(6 * DAY), { db: t.db() })).toEqual([]);
    const released = releaseStaleDuplicatePending(at(8 * DAY), { db: t.db() });
    expect(released.map((i) => i.id)).toEqual([later.id]);
    expect(released[0]).toMatchObject({ state: "queued", lastStatus: null, duplicateOf: null });
  });

  it.each(["filled", "interrupted"] as const)("never releases while the earlier copy is %s: it is waiting to be sent, or may have been", (state) => {
    const { later } = pendingOn(state);
    expect(releaseStaleDuplicatePending(at(60 * DAY), { db: t.db() })).toEqual([]);
    expect(getApplyItem(later.id, { db: t.db() })?.lastStatus).toBe("duplicate-pending");
  });
});

describe("raiseNeedsAnswer on a question that already has an item", () => {
  const ask = (gigKey: string, minute: number) =>
    raiseNeedsAnswer({ question: "What is your notice period?", kind: "text", gigKey, platform: PLATFORM }, { db: t.db(), now: at(minute) });

  it("reopens an answered item: the saved answer did not fit the form, so the posting stays parked", () => {
    const item = enqueue("1");
    claim(0);
    completeApplyItem(item.id, { status: "needs-answer", lane: "lane-1" }, { db: t.db(), now: at(1) });
    const first = ask(item.gigKey, 1);
    expect(first).toMatchObject({ created: true, reopened: false });
    resolveNeedsAnswer(first.item.id, { answerTopic: "notice-period" }, { db: t.db(), now: at(2) });
    expect(requeueAnswered(first.item.id, { db: t.db(), now: at(3) }).map((i) => i.id)).toEqual([item.id]);

    // The lane tries again; the saved answer does not fit, so it raises the question again.
    claim(4);
    completeApplyItem(item.id, { status: "needs-answer", lane: "lane-1" }, { db: t.db(), now: at(5) });
    const again = ask(item.gigKey, 5);
    expect(again).toMatchObject({ created: false, reopened: true, item: { id: first.item.id, status: "open", answerTopic: "notice-period" } });
    expect(again.item.gigs).toEqual([{ gigKey: item.gigKey, platform: PLATFORM }]);
    expect(requeueParked([item.gigKey], { db: t.db(), now: at(6) })).toEqual([]);

    // Raising it once more while it is open changes nothing.
    expect(ask("src:other", 7)).toMatchObject({ created: false, reopened: false, item: { status: "open" } });
  });

  it("leaves a dismissed item dismissed and still links the posting", () => {
    const first = ask("src:1", 0);
    dismissNeedsAnswer(first.item.id, { db: t.db() });
    const again = ask("src:2", 1);
    expect(again).toMatchObject({ created: false, reopened: false, item: { id: first.item.id, status: "dismissed" } });
    expect(again.item.gigs.map((g) => g.gigKey).sort()).toEqual(["src:1", "src:2"]);
  });
});

describe("markApplyItemSent", () => {
  it("finishes a parked item as submitted, clears the flag, settles its duplicates and logs a submitted attempt", () => {
    const earlier = enqueue("1", "lever", "src:same");
    const later = enqueue("2", PLATFORM, "src:same");
    claim(0, "lane-1", "lever");
    recoverStaleApplyItems(at(11), { db: t.db(), maxAttempts: 1 });
    expect(getApplyItem(earlier.id, { db: t.db() })).toMatchObject({ state: "parked", needsCheck: true });
    claim(12);
    completeApplyItem(later.id, { status: "duplicate", lane: "lane-1", duplicateOf: earlier.id }, { db: t.db(), now: at(13) });
    expect(getApplyItem(later.id, { db: t.db() })?.lastStatus).toBe("duplicate-pending");

    const sent = markApplyItemSent(earlier.id, { db: t.db(), now: at(20) });
    expect(sent).toMatchObject({ state: "done", lastStatus: "submitted", needsCheck: false, leaseOwner: null });
    expect(getApplyItem(later.id, { db: t.db() })).toMatchObject({ state: "done", lastStatus: "duplicate" });

    const attempts = listApplyAttempts({ queueId: earlier.id, status: "submitted" }, { db: t.db() });
    expect(attempts).toHaveLength(1);
    expect(attempts[0]).toMatchObject({
      gigKey: "src:same",
      platform: "lever",
      driverId: null,
      lane: "owner",
      confirmation: "confirmed by the owner",
      finishedAt: at(20),
    });
    // It counts against the platform's cap like any other submission, and nothing was written to applications.
    expect(platformSubmissionTimes("lever", at(0), { db: t.db() })).toEqual([at(20)]);
    expect((t.db().prepare("SELECT COUNT(*) AS n FROM applications").get() as { n: number }).n).toBe(0);
  });

  it("takes the owner's confirmation text, works on a queued item, and is a no-op on a submitted one", () => {
    const item = enqueue("1");
    expect(markApplyItemSent(item.id, { db: t.db(), now: at(1), confirmation: " Emailed the recruiter " })).toMatchObject({
      state: "done",
      lastStatus: "submitted",
    });
    expect(listApplyAttempts({ queueId: item.id }, { db: t.db() })[0]?.confirmation).toBe("Emailed the recruiter");
    expect(markApplyItemSent(item.id, { db: t.db(), now: at(2) }).updatedAt).toBe(at(1));
    expect(listApplyAttempts({ queueId: item.id }, { db: t.db() })).toHaveLength(1);
  });

  it("refuses a running item", () => {
    const item = enqueue("1");
    claim(0);
    expect(() => markApplyItemSent(item.id, { db: t.db(), now: at(1) })).toThrow(/running/);
    expect(getApplyItem(item.id, { db: t.db() })?.state).toBe("running");
  });
});

describe("keys keep combining vowel marks", () => {
  it("tokenises a Devanagari word with its vowel signs", () => {
    expect(keyTokens("माल प्रबंधक")).toEqual(["माल", "प्रबंधक"]);
    expect(keyTokens("मेल प्रबंधक")).toEqual(["मेल", "प्रबंधक"]);
  });

  it("two different Devanagari questions get two needs-answer keys", () => {
    expect(needsAnswerKey("माल प्रबंधक")).not.toBe(needsAnswerKey("मेल प्रबंधक"));
    expect(needsAnswerKey("माल प्रबंधक")).toBe("text|माल प्रबंधक");
  });
});

describe("opening a database made by an earlier shape of the apply tables", () => {
  let dir: string | undefined;
  afterEach(() => {
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
    dir = undefined;
  });

  it("adds the columns that were introduced later and keeps the rows", () => {
    closeDb();
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "gigradar-apply-old-shape-test-"));
    const file = path.join(dir, "gigs.db");
    const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite");
    const old = new DatabaseSync(file);
    // The tables as first created on this branch: no claimed_at, claim_seq, duplicate_of or needs_check; no scope.
    const createOldShape = `
      CREATE TABLE apply_queue (
        id INTEGER PRIMARY KEY AUTOINCREMENT, gig_key TEXT NOT NULL, platform TEXT NOT NULL, url TEXT NOT NULL,
        company TEXT, role TEXT NOT NULL, pay_top REAL, has_draft INTEGER NOT NULL DEFAULT 0 CHECK (has_draft IN (0, 1)),
        state TEXT NOT NULL DEFAULT 'queued' CHECK (state IN ('queued', 'running', 'done', 'parked', 'deferred')),
        attempts INTEGER NOT NULL DEFAULT 0, not_before TEXT, last_status TEXT, last_note TEXT, lease_owner TEXT,
        lease_expires_at TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, UNIQUE (gig_key, platform)
      ) STRICT;
      CREATE TABLE apply_attempts (
        id INTEGER PRIMARY KEY AUTOINCREMENT, queue_id INTEGER REFERENCES apply_queue(id), gig_key TEXT NOT NULL,
        platform TEXT NOT NULL, driver_id TEXT, lane TEXT, status TEXT NOT NULL, started_at TEXT NOT NULL,
        finished_at TEXT, resume_used TEXT, answers_used TEXT, confirmation TEXT, reasons TEXT
      ) STRICT;
      CREATE TABLE needs_answer (
        id INTEGER PRIMARY KEY AUTOINCREMENT, question_key TEXT NOT NULL UNIQUE, question TEXT NOT NULL, kind TEXT NOT NULL,
        options TEXT, status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'answered', 'dismissed')),
        answer_topic TEXT, created_at TEXT NOT NULL, answered_at TEXT
      ) STRICT;
      INSERT INTO apply_queue (gig_key, platform, url, company, role, state, attempts, last_status, created_at, updated_at)
        VALUES ('src:old-1', 'greenhouse', 'https://example.test/jobs/old-1', 'Example Co', 'Staff Engineer', 'queued', 1, 'interrupted', '${at(0)}', '${at(0)}'),
               ('src:old-2', 'greenhouse', 'https://example.test/jobs/old-2', 'Example Co', 'Data Engineer', 'queued', 0, NULL, '${at(0)}', '${at(0)}');
      INSERT INTO needs_answer (question_key, question, kind, created_at) VALUES ('text|notice period', 'Notice period?', 'text', '${at(0)}');
    `;
    for (const statement of createOldShape.split(";").map((s) => s.trim()).filter(Boolean)) old.prepare(statement).run();
    old.close();

    const db = getDb({ path: file });
    const columns = (table: string) => (db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((c) => c.name);
    expect(columns("apply_queue")).toEqual(expect.arrayContaining(["claimed_at", "claim_seq", "duplicate_of", "needs_check"]));
    expect(columns("apply_attempts")).toEqual(expect.arrayContaining(["claim_seq", "outcome_unknown"]));
    expect(columns("needs_answer")).toContain("scope");

    // An item left interrupted by the old shape is still flagged, and the queue works end to end.
    const first = claimNextApplyItem({ platform: PLATFORM, lane: "lane-1", now: at(1) }, { db })!;
    const second = claimNextApplyItem({ platform: PLATFORM, lane: "lane-1", now: at(1) }, { db })!;
    const flagged = [first, second].find((i) => i.gigKey === "src:old-1")!;
    expect(flagged.needsCheck).toBe(true);
    expect([first, second].find((i) => i.gigKey === "src:old-2")!.needsCheck).toBe(false);
    const attemptId = startApplyAttempt({ queueId: flagged.id, gigKey: flagged.gigKey, platform: PLATFORM, lane: "lane-1" }, { db, now: at(1) });
    expect(getApplyAttempt(attemptId, { db })?.claimSeq).toBe(flagged.claimSeq);
    const other = [first, second].find((i) => i.gigKey === "src:old-2")!;
    expect(completeApplyItem(flagged.id, { status: "duplicate", lane: "lane-1", duplicateOf: other.id }, { db, now: at(2) }).item).toMatchObject({
      lastStatus: "duplicate-pending",
      duplicateOf: other.id,
    });
    expect(raiseNeedsAnswer({ question: "Notice period?", kind: "text", gigKey: "src:old-2", platform: PLATFORM }, { db, now: at(2) }).item.scope).toBe("global");
    closeDb();
  });
});
