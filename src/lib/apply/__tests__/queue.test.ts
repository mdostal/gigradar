// The apply queue's policy layer (PANT-1863, PANT-1868): per-platform daily
// caps counted from the result log, deferral on a rate limit, crash
// recovery, and one transaction per recorded result. Real temp SQLite db,
// same setup as submit-policy.test.ts.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { closeDb, getDb } from "../../store/db.js";
import {
  enqueueApplication,
  finishApplyAttempt,
  getApplyAttempt,
  getApplyItem,
  listApplyAttempts,
  listApplyQueue,
  recordApplication,
  recordScan,
  startApplyAttempt,
} from "../../store/index.js";
import type { Config } from "../../types.js";
import {
  DEFAULT_PLATFORM_RATE_LIMITS,
  nextApplyItem,
  platformDailyCap,
  platformForUrl,
  recordApplyResult,
  remainingToday,
} from "../queue.js";

const HOUR = 60;
const DAY = 24 * HOUR;
/** ISO datetime `minutes` after 2026-03-02T09:00Z. */
const at = (minutes: number) => new Date(Date.UTC(2026, 2, 2, 9, 0, 0) + minutes * 60_000).toISOString();

let tmpDir: string;
let db: DatabaseSync;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gigradar-apply-queue-policy-test-"));
  vi.stubEnv("GIGRADAR_DB_PATH", path.join(tmpDir, "gigs.db"));
  vi.stubEnv("XDG_DATA_HOME", tmpDir);
  db = getDb();
});

afterEach(() => {
  vi.unstubAllEnvs();
  closeDb();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

function cfg(apply?: Config["apply"]): Pick<Config, "apply"> {
  return { apply };
}

function enqueue(id: string, platform = "greenhouse", extra: { payTop?: number; hasDraft?: boolean } = {}) {
  return enqueueApplication(
    { gigKey: `src:${id}`, platform, url: `https://example.test/jobs/${id}`, company: `Example Co ${id}`, role: "Staff Engineer", ...extra },
    { db, now: at(-60) },
  ).item;
}

/** Claims the next item and records `status` for it, the way one lane would. Returns the gig key, or the reason nothing was claimed. */
function runOne(platform: string, config: Pick<Config, "apply">, minute: number, status: Parameters<typeof recordApplyResult>[2]["status"] = "submitted") {
  const next = nextApplyItem({ platform, lane: "lane-1", config, now: at(minute) }, { db });
  if (!next.item) return next.reason;
  const attemptId = startApplyAttempt({ queueId: next.item.id, gigKey: next.item.gigKey, platform, lane: "lane-1" }, { db, now: at(minute) });
  recordApplyResult(
    next.item.id,
    attemptId,
    { status, confirmation: status === "submitted" ? "Application received" : undefined },
    { db, now: at(minute), config },
  );
  return next.item.gigKey;
}

describe("platformDailyCap / remainingToday", () => {
  it("ships a default for LinkedIn Easy Apply and leaves every other platform uncapped", () => {
    expect(DEFAULT_PLATFORM_RATE_LIMITS).toEqual({ "linkedin-easy-apply": { perDay: 40 } });
    expect(platformDailyCap("linkedin-easy-apply", cfg())).toBe(40);
    expect(platformDailyCap("greenhouse", cfg())).toBeNull();
    expect(remainingToday("linkedin-easy-apply", cfg(), { db, now: at(0) })).toBe(40);
    expect(remainingToday("greenhouse", cfg(), { db, now: at(0) })).toBeNull();
  });

  it("config overrides the default and caps any platform", () => {
    const config = cfg({ rateLimits: { "linkedin-easy-apply": { perDay: 25 }, greenhouse: { perDay: 3 } } });
    expect(platformDailyCap("linkedin-easy-apply", config)).toBe(25);
    expect(platformDailyCap("greenhouse", config)).toBe(3);
    // A platform the config does not mention keeps its default.
    expect(platformDailyCap("linkedin-easy-apply", cfg({ rateLimits: { greenhouse: { perDay: 3 } } }))).toBe(40);
  });

  it("counts only submitted attempts on that platform in the rolling 24 hours, straight from the result log", () => {
    const config = cfg({ rateLimits: { greenhouse: { perDay: 5 } } });
    for (const id of ["1", "2", "3", "4"]) enqueue(id);
    enqueue("L", "lever");
    runOne("greenhouse", config, 0);
    runOne("greenhouse", config, 10, "needs-answer");
    runOne("greenhouse", config, 20, "failed");
    runOne("lever", config, 30);
    runOne("greenhouse", config, 2 * HOUR);

    expect(remainingToday("greenhouse", config, { db, now: at(3 * HOUR) })).toBe(3);
    // The first submission ages out exactly 24h after it was recorded.
    expect(remainingToday("greenhouse", config, { db, now: at(DAY - 1) })).toBe(3);
    expect(remainingToday("greenhouse", config, { db, now: at(DAY) })).toBe(4);
    expect(remainingToday("greenhouse", config, { db, now: at(DAY + 2 * HOUR) })).toBe(5);
  });

  it("never goes below zero", () => {
    const loose = cfg({ rateLimits: { greenhouse: { perDay: 5 } } });
    for (const id of ["1", "2", "3"]) enqueue(id);
    for (const minute of [0, 1, 2]) runOne("greenhouse", loose, minute);
    expect(remainingToday("greenhouse", cfg({ rateLimits: { greenhouse: { perDay: 1 } } }), { db, now: at(5) })).toBe(0);
  });
});

describe("nextApplyItem", () => {
  it("hands out items in drain order: a draft first, then highest pay, then oldest", () => {
    enqueue("plain");
    enqueue("paid", "greenhouse", { payTop: 200 });
    enqueue("drafted", "greenhouse", { hasDraft: true });
    expect([runOne("greenhouse", cfg(), 0), runOne("greenhouse", cfg(), 1), runOne("greenhouse", cfg(), 2), runOne("greenhouse", cfg(), 3)]).toEqual([
      "src:drafted",
      "src:paid",
      "src:plain",
      "empty",
    ]);
  });

  it("stops at the platform's cap and says when a slot frees up", () => {
    const config = cfg({ rateLimits: { greenhouse: { perDay: 2 } } });
    for (const id of ["1", "2", "3", "4"]) enqueue(id);
    enqueue("L", "lever");

    expect(runOne("greenhouse", config, 0)).toBe("src:1");
    expect(runOne("greenhouse", config, HOUR)).toBe("src:2");

    const capped = nextApplyItem({ platform: "greenhouse", lane: "lane-1", config, now: at(2 * HOUR) }, { db });
    expect(capped).toMatchObject({ item: null, reason: "cap-reached", availableAt: at(DAY) });
    expect(capped.item === null && capped.detail).toMatch(/2 of 2/);
    expect(listApplyQueue({ platform: "greenhouse", state: "queued" }, { db })).toHaveLength(2);
    // Another platform is not held up by it.
    expect(runOne("lever", config, 2 * HOUR)).toBe("src:L");
  });

  it("releases the cap as submissions age past 24 hours", () => {
    const config = cfg({ rateLimits: { greenhouse: { perDay: 2 } } });
    for (const id of ["1", "2", "3", "4"]) enqueue(id);
    runOne("greenhouse", config, 0);
    runOne("greenhouse", config, HOUR);

    expect(runOne("greenhouse", config, DAY - 1)).toBe("cap-reached");
    expect(runOne("greenhouse", config, DAY)).toBe("src:3"); // the first one aged out
    expect(runOne("greenhouse", config, DAY + 1)).toBe("cap-reached");
    expect(runOne("greenhouse", config, DAY + HOUR)).toBe("src:4");
  });

  it("results that are not submissions do not use up the cap", () => {
    const config = cfg({ rateLimits: { greenhouse: { perDay: 1 } } });
    for (const id of ["1", "2", "3"]) enqueue(id);
    expect(runOne("greenhouse", config, 0, "closed")).toBe("src:1");
    expect(runOne("greenhouse", config, 1, "needs-human")).toBe("src:2");
    expect(runOne("greenhouse", config, 2)).toBe("src:3");
  });

  it("counts items other lanes are working on, so parallel lanes cannot overshoot the cap", () => {
    const config = cfg({ rateLimits: { greenhouse: { perDay: 1 } } });
    enqueue("1");
    enqueue("2");
    const first = nextApplyItem({ platform: "greenhouse", lane: "lane-1", config, now: at(0) }, { db });
    expect(first.item?.gigKey).toBe("src:1");
    expect(nextApplyItem({ platform: "greenhouse", lane: "lane-2", config, now: at(1) }, { db })).toMatchObject({
      item: null,
      reason: "cap-reached",
      availableAt: null,
    });
  });

  it("a cap of zero switches the platform off", () => {
    enqueue("1");
    expect(runOne("greenhouse", cfg({ rateLimits: { greenhouse: { perDay: 0 } } }), 0)).toBe("cap-reached");
  });

  it("reports an empty queue", () => {
    expect(nextApplyItem({ platform: "greenhouse", lane: "lane-1", config: cfg(), now: at(0) }, { db })).toMatchObject({
      item: null,
      reason: "empty",
      availableAt: null,
      recovered: [],
    });
  });

  it("recovers an item whose lane died, parks its interrupted attempt until the outcome is verified", () => {
    enqueue("1");
    const first = nextApplyItem({ platform: "greenhouse", lane: "lane-1", config: cfg(), now: at(0), leaseMs: 5 * 60_000 }, { db });
    const attemptId = startApplyAttempt({ queueId: first.item!.id, gigKey: "src:1", platform: "greenhouse", lane: "lane-1" }, { db, now: at(0) });
    // lane-1 dies here: no result is ever recorded.

    const tooSoon = nextApplyItem({ platform: "greenhouse", lane: "lane-2", config: cfg(), now: at(4) }, { db });
    expect(tooSoon).toMatchObject({ item: null, reason: "empty", recovered: [] });

    closeDb();
    db = getDb();
    const next = nextApplyItem({ platform: "greenhouse", lane: "lane-2", config: cfg(), now: at(6) }, { db });
    expect(next.recovered.map((i) => i.gigKey)).toEqual(["src:1"]);
    expect(next.item).toBeNull();
    expect(next.recovered[0]).toMatchObject({ state: "parked", lastStatus: "interrupted" });
    expect(() => recordApplyResult(first.item!.id, attemptId, { status: "failed" }, { db, now: at(7) })).toThrow("interrupted");
    expect(getApplyAttempt(attemptId, { db })).toMatchObject({ status: "interrupted", finishedAt: at(6) });
  });

  it("closes an expired claim when a submission for the same gig is in the result log", () => {
    enqueue("1");
    const first = nextApplyItem({ platform: "greenhouse", config: cfg(), now: at(0), leaseMs: 60_000 }, { db });
    const interrupted = startApplyAttempt({ queueId: first.item!.id, gigKey: "src:1", platform: "greenhouse" }, { db, now: at(0) });
    const confirmed = startApplyAttempt({ gigKey: "src:1", platform: "lever" }, { db, now: at(0) });
    finishApplyAttempt(confirmed, { status: "submitted", confirmation: "Application received" }, { db, now: at(0) });

    const next = nextApplyItem({ platform: "greenhouse", config: cfg(), now: at(2) }, { db });
    expect(next.item).toBeNull();
    expect(next.recovered[0]).toMatchObject({ state: "done", lastStatus: "duplicate", lastNote: expect.stringContaining("lever") });
    expect(getApplyAttempt(interrupted, { db })?.status).toBe("interrupted");
  });

  it("checks hand-recorded applications before reclaiming an expired item", () => {
    enqueue("1");
    recordScan([{ sourceId: "src", gigs: [
      { sourceId: "src", externalId: "1", title: "Staff Engineer", url: "https://example.test/jobs/1" },
    ] }], { db });
    nextApplyItem({ platform: "greenhouse", config: cfg(), now: at(0), leaseMs: 60_000 }, { db });
    recordApplication({ gigKey: "src:1", channel: "manual", resumeUsed: null, answersUsed: null, confirmation: null }, { db });

    const next = nextApplyItem({ platform: "greenhouse", config: cfg(), now: at(2) }, { db });
    expect(next.item).toBeNull();
    expect(next.recovered[0]).toMatchObject({ state: "done", lastStatus: "duplicate", lastNote: expect.stringContaining("manual") });
  });

  it("parks an item that keeps killing its lane, using the configured attempt maximum", () => {
    const config = cfg({ maxAttempts: 2 });
    enqueue("1");
    nextApplyItem({ platform: "greenhouse", lane: "a", config, now: at(0), leaseMs: 60_000 }, { db });
    expect(nextApplyItem({ platform: "greenhouse", lane: "b", config, now: at(5), leaseMs: 60_000 }, { db }).item?.attempts).toBe(2);
    const third = nextApplyItem({ platform: "greenhouse", lane: "c", config, now: at(10), leaseMs: 60_000 }, { db });
    expect(third).toMatchObject({ item: null, reason: "empty" });
    expect(third.recovered[0]).toMatchObject({ state: "parked", lastStatus: "interrupted" });
  });
});

describe("recordApplyResult", () => {
  function claimAndStart(platform = "greenhouse", minute = 0, config = cfg()) {
    const next = nextApplyItem({ platform, lane: "lane-1", config, now: at(minute) }, { db });
    const attemptId = startApplyAttempt({ queueId: next.item!.id, gigKey: next.item!.gigKey, platform, lane: "lane-1" }, { db, now: at(minute) });
    return { queueId: next.item!.id, attemptId };
  }

  it("finishes the attempt and completes the queue item together", () => {
    enqueue("1");
    const { queueId, attemptId } = claimAndStart();
    const done = recordApplyResult(
      queueId,
      attemptId,
      {
        status: "submitted",
        confirmation: "Thanks for applying",
        note: "confirmation page",
        answersUsed: [{ label: "Notice period", source: "answer-memory:notice-period" }],
        resumeUsed: "platform-resume",
      },
      { db, now: at(3) },
    );
    expect(done.attempt).toMatchObject({
      status: "submitted",
      finishedAt: at(3),
      confirmation: "Thanks for applying",
      resumeUsed: "platform-resume",
      answersUsed: [{ label: "Notice period", source: "answer-memory:notice-period" }],
    });
    expect(done.item).toMatchObject({ state: "done", lastStatus: "submitted", lastNote: "confirmation page" });
    expect(done).toMatchObject({ deferredUntil: null, deferredCount: 0 });
  });

  it("uses the reasons as the item's note when no note is given", () => {
    enqueue("1");
    const { queueId, attemptId } = claimAndStart();
    const done = recordApplyResult(queueId, attemptId, { status: "needs-human", reasons: ["captcha shown", "could not continue"] }, { db, now: at(1) });
    expect(done.item).toMatchObject({ state: "parked", lastNote: "captcha shown; could not continue" });
    expect(done.attempt.reasons).toEqual(["captcha shown", "could not continue"]);
  });

  it("is one transaction: when the attempt cannot be finished, the queue item is left as it was", () => {
    enqueue("1");
    const { queueId, attemptId } = claimAndStart();
    expect(() => recordApplyResult(queueId, attemptId, { status: "submitted" }, { db, now: at(1) })).toThrow(/confirmation/);
    expect(getApplyItem(queueId, { db })?.state).toBe("running");
    expect(getApplyAttempt(attemptId, { db })?.status).toBe("running");

    // And the other way round: an unknown queue item must not leave a finished attempt behind.
    expect(() => recordApplyResult(999, attemptId, { status: "closed" }, { db, now: at(1) })).toThrow();
    expect(getApplyAttempt(attemptId, { db })?.status).toBe("running");
  });

  it("refuses an attempt that belongs to a different queue item", () => {
    enqueue("1");
    enqueue("2");
    const a = claimAndStart();
    const b = claimAndStart();
    expect(() => recordApplyResult(a.queueId, b.attemptId, { status: "closed" }, { db })).toThrow(/belongs to/);
  });

  it("failed goes back to the queue until the configured attempts run out, then parks", () => {
    const config = cfg({ maxAttempts: 2 });
    enqueue("1");
    expect(runOne("greenhouse", config, 0, "failed")).toBe("src:1");
    expect(listApplyQueue({ state: "queued" }, { db })).toHaveLength(1);
    expect(runOne("greenhouse", config, 1, "failed")).toBe("src:1");
    expect(listApplyQueue({ state: "parked" }, { db })).toHaveLength(1);
    expect(runOne("greenhouse", config, 2, "failed")).toBe("empty");
    expect(listApplyAttempts({ status: "failed" }, { db })).toHaveLength(2);
  });

  it("rate-limited defers the whole platform until the same time next day, and it drains again then", () => {
    for (const id of ["1", "2", "3"]) enqueue(id);
    enqueue("L", "lever");
    const { queueId, attemptId } = claimAndStart("greenhouse", 30);
    const result = recordApplyResult(queueId, attemptId, { status: "rate-limited", note: "daily limit banner" }, { db, now: at(35) });

    expect(result.deferredUntil).toBe(at(35 + DAY));
    expect(result.deferredCount).toBe(2);
    expect(result.item).toMatchObject({ state: "deferred", notBefore: at(35 + DAY), attempts: 0, lastStatus: "rate-limited" });
    expect(listApplyQueue({ platform: "greenhouse" }, { db }).every((i) => i.notBefore === at(35 + DAY))).toBe(true);

    const waiting = nextApplyItem({ platform: "greenhouse", lane: "lane-1", config: cfg(), now: at(35 + DAY - 1) }, { db });
    expect(waiting).toMatchObject({ item: null, reason: "deferred", availableAt: at(35 + DAY) });
    expect(runOne("lever", cfg(), 40)).toBe("src:L");

    expect(runOne("greenhouse", cfg(), 35 + DAY)).toBe("src:1");
    expect(runOne("greenhouse", cfg(), 36 + DAY)).toBe("src:2");
    expect(runOne("greenhouse", cfg(), 37 + DAY)).toBe("src:3");
  });
});

describe("platformForUrl", () => {
  it.each([
    ["https://boards.greenhouse.io/example/jobs/123", "greenhouse"],
    ["https://job-boards.greenhouse.io/example/jobs/123", "greenhouse"],
    ["https://job-boards.eu.greenhouse.io/example/jobs/123", "greenhouse"],
    ["https://jobs.lever.co/example/abc-123", "lever"],
    ["https://jobs.eu.lever.co/example/abc-123", "lever"],
    ["https://jobs.ashbyhq.com/example/abc", "ashby"],
    ["https://apply.workable.com/example/j/ABC123/", "workable"],
    ["https://jobs.smartrecruiters.com/Example/123-staff-engineer", "smartrecruiters"],
    ["https://www.linkedin.com/jobs/view/1234567890", "linkedin-easy-apply"],
    ["https://linkedin.com/jobs/view/1234567890/?utm_source=x", "linkedin-easy-apply"],
    ["https://www.linkedin.com/company/example", "linkedin.com"],
    ["https://careers.example.com/openings/42", "careers.example.com"],
    ["https://WWW.Example.com/jobs", "example.com"],
    ["not a url", "unknown"],
  ])("%s -> %s", (url, platform) => {
    expect(platformForUrl(url)).toBe(platform);
  });
});

describe("duplicate checks before handing an item to the caller", () => {
  it.each(["manual", "import", "lever"])("skips a recorded %s application and returns a different role", (channel) => {
    recordScan([{
      sourceId: "original",
      gigs: [{
        sourceId: "original", externalId: "1", title: "Sr. Platform Engineer (Remote)",
        company: "Example Robotics, Inc.", url: "https://example.test/original",
      }],
    }], { db, now: at(-60) });
    recordApplication({
      gigKey: "original:1", channel, resumeUsed: null, answersUsed: null, confirmation: null, submittedAt: at(-30),
    }, { db });
    const duplicate = enqueueApplication({
      gigKey: "board:2", platform: "greenhouse", url: "https://example.test/duplicate",
      company: "example robotics llc", role: "Senior Platform Engineer", hasDraft: true,
    }, { db, now: at(-10) }).item;
    const available = enqueueApplication({
      gigKey: "board:3", platform: "greenhouse", url: "https://example.test/available",
      company: "Example Robotics", role: "Staff Platform Engineer",
    }, { db, now: at(-10) }).item;

    const next = nextApplyItem({ platform: "greenhouse", config: cfg(), now: at(0) }, { db });

    expect(next.item?.id).toBe(available.id);
    expect(getApplyItem(duplicate.id, { db })).toMatchObject({ state: "done", lastStatus: "duplicate" });
    expect(listApplyAttempts({ gigKey: duplicate.gigKey }, { db })).toMatchObject([{
      status: "duplicate",
      reasons: [expect.stringContaining(`Sr. Platform Engineer (Remote) at Example Robotics, Inc. (original:1) through ${channel}`)],
    }]);
  });

  it.each(["same-gig", "other-source"])("withholds a %s match while another platform has the claim", (source) => {
    const later = enqueueApplication({
      gigKey: source === "same-gig" ? "src:1" : "other:1",
      platform: "greenhouse", url: "https://example.test/duplicate", company: "Example Co 1", role: "Staff Engineer",
    }, { db, now: at(-10) }).item;
    const first = enqueue("1", "lever");
    expect(nextApplyItem({ platform: "lever", config: cfg(), now: at(0) }, { db }).item?.id).toBe(first.id);
    expect(nextApplyItem({ platform: "greenhouse", config: cfg(), now: at(0) }, { db }).item).toBeNull();
    expect(getApplyItem(later.id, { db })).toMatchObject({ state: "done", lastStatus: "duplicate" });
    expect(listApplyAttempts({ platform: "greenhouse" }, { db })).toMatchObject([{
      status: "duplicate", reasons: [expect.stringContaining("in progress")],
    }]);
  });
});
