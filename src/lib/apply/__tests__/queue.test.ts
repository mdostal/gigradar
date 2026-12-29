// The apply queue's policy layer (PANT-1863, PANT-1868): per-platform daily
// caps counted from the result log, deferral on a rate limit, crash
// recovery, and one transaction per recorded result. Real temp SQLite db,
// same setup as submit-policy.test.ts.
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { reserveApplySlots } from "../../store/apply-reservations.js";
import { reportBrowserApply } from "../browser-report.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { recordApplication } from "../../store/applications.js";
import { closeDb, getDb } from "../../store/db.js";
import { getGig, recordScan, setPriorityLevel } from "../../store/gigs.js";
import {
  enqueueApplication,
  extendApplyLease,
  finishApplyAttempt,
  getApplyAttempt,
  getApplyItem,
  getPlatformHold,
  markApplyItemNeedsCheck,
  peekOrderedApplyItems,
  listApplyAttempts,
  listApplyQueue,
  startApplyAttempt,
} from "../../store/index.js";
import type { StoredGig } from "../../store/types.js";
import type { Config, Gig } from "../../types.js";
import { applyKnowledgeFromConfig } from "../apply-loop.js";
import { resolveAnswers } from "../engine/answers.js";
import { smartRecruitersDriver } from "../engine/drivers/smartrecruiters.js";
import { explainGate, gate } from "../../matching/gate.js";
import { assignPriorityLevel } from "../../matching/priority-level.js";
import { findDuplicateApplication } from "../dedupe.js";
import {
  DEFAULT_PLATFORM_RATE_LIMITS,
  nextApplyItem,
  listApplyBatch,
  platformDailyCap,
  platformForUrl,
  recordApplyResult,
  remainingToday,
} from "../queue.js";
import { levelPosition, PAY_NOT_POSTED } from "../queue-ranking.js";
import { STARTED_WITHOUT_OUTCOME } from "../../store/apply-started.js";
import { CONFIG_SCHEMA_VERSION } from "../../config/schema.js";
import { registerCurrentProcess, resetCodeFreshnessCache } from "../../status/code-freshness.js";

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

function enqueue(id: string, platform = "greenhouse", extra: { payTop?: number; hasDraft?: boolean; notBefore?: string } = {}) {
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

describe("private profile pay floor", () => {
  it("filters by ceiling, orders claims, and emits only asks in form actions", () => {
    const config: Config = {
      profile: { name: "Example", roles: [], skills: [], timezone: "UTC" },
      sources: [],
      groups: [{
        id: "contract", label: "Contract",
        needs: {
          freshStageOnly: false, remoteOnly: false,
          engagementProfiles: [{
            id: "contract", label: "Contract", types: ["contract"], rateUnit: "hour",
            minRate: 155, highRate: 200, maxHours: 30, maxHoursAtHighRate: 40,
            privateFloor: 117, askRate: 161,
          }],
        },
      }],
    };
    const needs = config.groups[0]!.needs;
    const listing = { sourceId: "src", title: "Example", url: "https://example.test/job" };
    const below = { ...listing, externalId: "below", rate: { max: 111, unit: "hour" as const } };
    const eligible = { ...listing, externalId: "eligible", rate: { min: 105, max: 145, unit: "hour" as const } };
    const unknown = { ...listing, externalId: "unknown", rate: { min: 110, unit: "hour" as const } };
    recordScan([{ sourceId: "src", gigs: [below, eligible, unknown] }], { db, now: at(-60) });

    expect(gate(below, needs, config.profile).pass).toBe(false);
    expect(gate(eligible, needs, config.profile).pass).toBe(true);
    expect(gate(unknown, needs, config.profile).pass).toBe(true);
    expect(JSON.stringify([gate(below, needs, config.profile), explainGate(eligible, needs, config.profile)])).not.toContain("117");

    enqueue("below", "greenhouse", { hasDraft: true, payTop: 111 });
    enqueue("unknown", "greenhouse", { hasDraft: true });
    enqueue("eligible", "greenhouse", { payTop: 145 });
    expect(nextApplyItem({ platform: "greenhouse", config, now: at(0) }, { db }).item?.gigKey).toBe("src:eligible");

    const question = { id: "rate", label: "Desired hourly rate", control: "native", kind: "number" as const, required: true, selector: "#rate" };
    const snapshot = { driverId: smartRecruitersDriver.id, questions: [question], errors: [], state: "form" as const, url: listing.url };
    for (const [id, ask] of [["eligible", "145"], ["unknown", "161"]]) {
      const knowledge = applyKnowledgeFromConfig(config, { db, gigKey: `src:${id}` });
      const { resolved } = resolveAnswers([question], knowledge);
      const actions = smartRecruitersDriver.plan(snapshot, resolved);
      expect(actions).toContainEqual(expect.objectContaining({ value: ask }));
      expect(JSON.stringify(actions)).not.toContain("117");
    }
  });
});

describe("platformDailyCap / remainingToday", () => {
  it("ships a default for LinkedIn Easy Apply and leaves every other platform uncapped", () => {
    expect(DEFAULT_PLATFORM_RATE_LIMITS).toEqual({
      "linkedin-easy-apply": { perDay: 35, reserveBuffer: 3, resetWindow: "utc-day" },
    });
    expect(platformDailyCap("linkedin-easy-apply", cfg())).toBe(32);
    expect(platformDailyCap("greenhouse", cfg())).toBeNull();
    expect(remainingToday("linkedin-easy-apply", cfg(), { db, now: at(0) })).toBe(32);
    expect(remainingToday("greenhouse", cfg(), { db, now: at(0) })).toBeNull();
  });

  it("config overrides the default and caps any platform", () => {
    const config = cfg({ rateLimits: { "linkedin-easy-apply": { perDay: 25 }, greenhouse: { perDay: 3 } } });
    expect(platformDailyCap("linkedin-easy-apply", config)).toBe(25);
    expect(platformDailyCap("greenhouse", config)).toBe(3);
    // A platform the config does not mention keeps its default.
    expect(platformDailyCap("linkedin-easy-apply", cfg({ rateLimits: { greenhouse: { perDay: 3 } } }))).toBe(32);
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

  it("counts a submission whose lane died before reporting it from the moment it is interrupted, and only once", () => {
    const config = cfg({ rateLimits: { greenhouse: { perDay: 5 } } });
    enqueue("1");
    const claimed = nextApplyItem({ platform: "greenhouse", lane: "lane-1", config, now: at(0), leaseMs: 60_000 }, { db });
    startApplyAttempt({ queueId: claimed.item!.id, gigKey: "src:1", platform: "greenhouse", lane: "lane-1" }, { db, now: at(0) });
    // lane-1 submits on the site and dies. The next call recovers the item.
    const again = nextApplyItem({ platform: "greenhouse", lane: "lane-2", config, now: at(5) }, { db });
    expect(again.item?.needsCheck).toBe(true);
    // Nobody has verified it yet: the application that may exist already uses a slot.
    expect(remainingToday("greenhouse", config, { db, now: at(6) })).toBe(4);

    // lane-2's check finds the application on the site and records it.
    const attemptId = startApplyAttempt({ queueId: again.item!.id, gigKey: "src:1", platform: "greenhouse", lane: "lane-2" }, { db, now: at(6) });
    recordApplyResult(again.item!.id, attemptId, { status: "submitted", confirmation: "Already applied banner" }, { db, now: at(7), config });
    // One application, counted once (not once per attempt).
    expect(remainingToday("greenhouse", config, { db, now: at(8) })).toBe(4);
  });

  it("counts applications recorded on the platform's channel by any other means", () => {
    const config = cfg({ rateLimits: { greenhouse: { perDay: 5 } } });
    recordScan([{ sourceId: "src", gigs: [{ sourceId: "src", externalId: "h1", title: "Staff Engineer", company: "Example Robotics", url: "https://example.test/h1" }] }], {
      db,
      now: at(-60),
    });
    recordApplication({ gigKey: "src:h1", channel: "greenhouse", resumeUsed: null, answersUsed: null, confirmation: null, submittedAt: at(0) }, { db });
    expect(remainingToday("greenhouse", config, { db, now: at(10) })).toBe(4);
    expect(remainingToday("greenhouse", config, { db, now: at(DAY) })).toBe(5);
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

  describe("composite ranking is opt-in", () => {
    const groups = [{
      id: "main", label: "Main",
      needs: { freshStageOnly: false, remoteOnly: false, engagementProfiles: [] },
    }] as unknown as Config["groups"];
    /** A weak fit that pays more and a strong fit that pays less: DRAIN_ORDER and the composite score disagree. */
    function firstClaim(apply?: Config["apply"]) {
      const listing = { sourceId: "src", title: "Staff Engineer", url: "https://example.test/job" };
      recordScan([{ sourceId: "src", gigs: [
        { ...listing, externalId: "weak-paid", matchScore: 0.1 },
        { ...listing, externalId: "strong", matchScore: 0.95 },
      ] }], { db, now: at(-60) });
      enqueue("weak-paid", "greenhouse", { payTop: 300 });
      enqueue("strong", "greenhouse", { payTop: 100 });
      return nextApplyItem({ platform: "greenhouse", config: { apply, groups } as Pick<Config, "apply" | "groups">, now: at(0) }, { db }).item?.gigKey;
    }

    it("keeps drain order with groups and no apply config", () => {
      expect(firstClaim()).toBe("src:weak-paid");
    });

    it("keeps drain order with apply.pacing alone", () => {
      expect(firstClaim({ pacing: { runsPerDay: 2 } })).toBe("src:weak-paid");
    });

    it("ranks by the composite score once apply.ranking is set", () => {
      expect(firstClaim({ ranking: {} })).toBe("src:strong");
    });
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

  it("recovers an item whose lane died, marks its attempt interrupted and hands it out again", () => {
    enqueue("1");
    const first = nextApplyItem({ platform: "greenhouse", lane: "lane-1", config: cfg(), now: at(0), leaseMs: 5 * 60_000 }, { db });
    const attemptId = startApplyAttempt({ queueId: first.item!.id, gigKey: "src:1", platform: "greenhouse", lane: "lane-1" }, { db, now: at(0) });
    // lane-1 dies here: no result is ever recorded.

    const tooSoon = nextApplyItem({ platform: "greenhouse", lane: "lane-2", config: cfg(), now: at(4) }, { db });
    expect(tooSoon).toMatchObject({ item: null, reason: "empty", recovered: [] });

    const next = nextApplyItem({ platform: "greenhouse", lane: "lane-2", config: cfg(), now: at(6) }, { db });
    expect(next.recovered.map((i) => i.gigKey)).toEqual(["src:1"]);
    expect(next.item).toMatchObject({ gigKey: "src:1", state: "running", attempts: 2, leaseOwner: "lane-2", lastStatus: "interrupted", needsCheck: true });
    expect(getApplyAttempt(attemptId, { db })).toMatchObject({ status: "interrupted", finishedAt: at(6) });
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

  it("marks interrupted an old attempt that no running item stands behind", () => {
    const orphan = startApplyAttempt({ gigKey: "src:free", platform: "greenhouse" }, { db, now: at(0) });
    const fresh = startApplyAttempt({ gigKey: "src:free2", platform: "greenhouse" }, { db, now: at(55) });
    nextApplyItem({ platform: "greenhouse", lane: "lane-1", config: cfg(), now: at(60) }, { db });
    expect(getApplyAttempt(orphan, { db })?.status).toBe("interrupted");
    expect(getApplyAttempt(fresh, { db })?.status).toBe("running");
  });

  it("says so when the only waiting item's gig is being applied to on another platform", () => {
    enqueue("1", "greenhouse");
    enqueue("1", "lever");
    expect(nextApplyItem({ platform: "greenhouse", lane: "lane-1", config: cfg(), now: at(0) }, { db }).item?.platform).toBe("greenhouse");
    expect(nextApplyItem({ platform: "lever", lane: "lane-2", config: cfg(), now: at(1) }, { db })).toMatchObject({ item: null, reason: "in-flight" });
  });

  it("calls a platform with only closed gigs empty, not in flight or held back", () => {
    const gigs = ["1", "2"].map((id) => ({ sourceId: "src", externalId: id, title: `Role ${id}`, url: `https://example.test/${id}` }));
    recordScan([{ sourceId: "src", gigs }], { db, now: at(0) });
    enqueue("1", "greenhouse");
    enqueue("2", "greenhouse", { notBefore: at(60) });
    db.prepare("UPDATE gigs SET status = 'archived' WHERE key = 'src:1'").run();
    db.prepare("UPDATE gigs SET unavailable_since = ? WHERE key = 'src:2'").run(at(0));
    expect(nextApplyItem({ platform: "greenhouse", config: cfg(), now: at(1) }, { db })).toMatchObject({
      item: null, reason: "empty", detail: expect.stringContaining("2 passed over"), availableAt: null,
    });
    expect(listApplyBatch(cfg(), {}, { db, now: at(1) })).toMatchObject({
      items: [], skipped: [{ gigKey: "src:1", reason: "gig is archived" }, { gigKey: "src:2", reason: "listing unavailable" }],
    });
  });
});

describe("duplicate checks before handing an item to the caller", () => {
  it.each(["manual", "import", "lever"])("skips a recorded %s application and returns a different role", (channel) => {
    recordScan(
      [{ sourceId: "original", gigs: [{ sourceId: "original", externalId: "1", title: "Sr. Platform Engineer (Remote)", company: "Example Robotics, Inc.", url: "https://example.test/original" }] }],
      { db, now: at(-60) },
    );
    recordApplication({ gigKey: "original:1", channel, resumeUsed: null, answersUsed: null, confirmation: null, submittedAt: at(-30) }, { db });
    const duplicate = enqueueApplication(
      { gigKey: "board:2", platform: "greenhouse", url: "https://example.test/duplicate", company: "example robotics llc", role: "Senior Platform Engineer", hasDraft: true },
      { db, now: at(-10) },
    ).item;
    const available = enqueueApplication(
      { gigKey: "board:3", platform: "greenhouse", url: "https://example.test/available", company: "Example Robotics", role: "Staff Platform Engineer" },
      { db, now: at(-10) },
    ).item;

    const next = nextApplyItem({ platform: "greenhouse", config: cfg(), now: at(0) }, { db });

    expect(next.item?.id).toBe(available.id);
    expect(next.duplicates).toMatchObject([{ item: { id: duplicate.id, state: "done" }, duplicateOf: { gigKey: "original:1", channel } }]);
    expect(getApplyItem(duplicate.id, { db })).toMatchObject({ state: "done", lastStatus: "duplicate" });
    expect(listApplyAttempts({ gigKey: duplicate.gigKey }, { db })).toMatchObject([
      { status: "duplicate", reasons: [expect.stringContaining(`Sr. Platform Engineer (Remote) at Example Robotics, Inc. (original:1) through ${channel}`)] },
    ]);
  });

  it("the same gig queued on a second platform is not handed out while the first is running, nor after it is submitted", () => {
    const viaGreenhouse = enqueue("20", "greenhouse");
    const viaLinkedIn = enqueue("20", "linkedin-easy-apply");
    const first = nextApplyItem({ platform: "greenhouse", lane: "lane-1", config: cfg(), now: at(0) }, { db });
    expect(first.item?.id).toBe(viaGreenhouse.id);
    expect(nextApplyItem({ platform: "linkedin-easy-apply", lane: "lane-2", config: cfg(), now: at(1) }, { db })).toMatchObject({ item: null, reason: "in-flight" });
    expect(getApplyItem(viaLinkedIn.id, { db })?.state).toBe("queued");

    const attemptId = startApplyAttempt({ queueId: viaGreenhouse.id, gigKey: "src:20", platform: "greenhouse", lane: "lane-1" }, { db, now: at(1) });
    recordApplyResult(viaGreenhouse.id, attemptId, { status: "submitted", confirmation: "Application received" }, { db, now: at(2) });

    const second = nextApplyItem({ platform: "linkedin-easy-apply", lane: "lane-2", config: cfg(), now: at(3) }, { db });
    expect(second.item).toBeNull();
    expect(second.duplicates).toHaveLength(1);
    expect(getApplyItem(viaLinkedIn.id, { db })).toMatchObject({ state: "done", lastStatus: "duplicate", lastNote: expect.stringContaining("greenhouse") });
    expect(listApplyAttempts({ status: "submitted" }, { db })).toHaveLength(1);
  });

  it("the same role from another source is parked while the first copy is in progress, and released if that fails for good", () => {
    const config = cfg({ maxAttempts: 1 });
    const later = enqueueApplication(
      { gigKey: "other:1", platform: "greenhouse", url: "https://example.test/duplicate", company: "Example Co 1", role: "Staff Engineer" },
      { db, now: at(-10) },
    ).item;
    const first = enqueue("1", "lever");
    expect(nextApplyItem({ platform: "lever", lane: "lane-1", config, now: at(0) }, { db }).item?.id).toBe(first.id);
    // Same instant: claim order, not the clock, decides which copy goes ahead.
    expect(nextApplyItem({ platform: "greenhouse", lane: "lane-2", config, now: at(0) }, { db }).item).toBeNull();
    expect(getApplyItem(later.id, { db })).toMatchObject({ state: "parked", lastStatus: "duplicate-pending", duplicateOf: first.id });
    expect(listApplyAttempts({ platform: "greenhouse" }, { db })).toMatchObject([{ status: "duplicate", reasons: [expect.stringContaining("in progress")] }]);

    const attemptId = startApplyAttempt({ queueId: first.id, gigKey: "src:1", platform: "lever", lane: "lane-1" }, { db, now: at(1) });
    recordApplyResult(first.id, attemptId, { status: "failed" }, { db, now: at(2), config });
    expect(nextApplyItem({ platform: "greenhouse", lane: "lane-2", config, now: at(3) }, { db }).item?.id).toBe(later.id);
  });

  it("closes an expired claim when a submission for the same gig is in the result log", () => {
    enqueue("1");
    const first = nextApplyItem({ platform: "greenhouse", config: cfg(), now: at(0), leaseMs: 60_000 }, { db });
    const interrupted = startApplyAttempt({ queueId: first.item!.id, gigKey: "src:1", platform: "greenhouse" }, { db, now: at(0) });
    const confirmed = startApplyAttempt({ gigKey: "src:1", platform: "lever" }, { db, now: at(0) });
    finishApplyAttempt(confirmed, { status: "submitted", confirmation: "Application received" }, { db, now: at(0) });

    const next = nextApplyItem({ platform: "greenhouse", config: cfg(), now: at(2) }, { db });
    expect(next.item).toBeNull();
    expect(getApplyItem(first.item!.id, { db })).toMatchObject({ state: "done", lastStatus: "duplicate", lastNote: expect.stringContaining("lever") });
    expect(getApplyAttempt(interrupted, { db })?.status).toBe("interrupted");
  });

  it("checks hand-recorded applications before handing a recovered item out again", () => {
    enqueue("1");
    recordScan([{ sourceId: "src", gigs: [{ sourceId: "src", externalId: "1", title: "Staff Engineer", url: "https://example.test/jobs/1" }] }], { db, now: at(-60) });
    const first = nextApplyItem({ platform: "greenhouse", config: cfg(), now: at(0), leaseMs: 60_000 }, { db });
    recordApplication({ gigKey: "src:1", channel: "manual", resumeUsed: null, answersUsed: null, confirmation: null, submittedAt: at(1) }, { db });

    const next = nextApplyItem({ platform: "greenhouse", config: cfg(), now: at(2) }, { db });
    expect(next.item).toBeNull();
    expect(getApplyItem(first.item!.id, { db })).toMatchObject({ state: "done", lastStatus: "duplicate", lastNote: expect.stringContaining("manual") });
  });
});

describe("a slow lane and a second lane on the same item", () => {
  const LEASE = 15 * 60_000;

  function laneA() {
    enqueue("1");
    const a = nextApplyItem({ platform: "greenhouse", lane: "lane-a", config: cfg(), now: at(0), leaseMs: LEASE }, { db });
    const attemptId = startApplyAttempt({ queueId: a.item!.id, gigKey: "src:1", platform: "greenhouse", lane: "lane-a" }, { db, now: at(0) });
    return { queueId: a.item!.id, attemptId };
  }

  it("a heartbeat keeps the item with the slow lane: the second lane gets nothing and there is one submission", () => {
    const a = laneA();
    expect(extendApplyLease(a.queueId, { lane: "lane-a", leaseMs: LEASE, now: at(10) }, { db })).not.toBeNull();
    const b = nextApplyItem({ platform: "greenhouse", lane: "lane-b", config: cfg(), now: at(16), leaseMs: LEASE }, { db });
    expect(b).toMatchObject({ item: null, recovered: [] });
    recordApplyResult(a.queueId, a.attemptId, { status: "submitted", confirmation: "Application received" }, { db, now: at(20) });
    expect(listApplyAttempts({ status: "submitted" }, { db })).toHaveLength(1);
  });

  it("without a heartbeat the second lane gets the item flagged for a check, and the first lane's late failure changes nothing", () => {
    const a = laneA();
    const b = nextApplyItem({ platform: "greenhouse", lane: "lane-b", config: cfg(), now: at(16), leaseMs: LEASE }, { db });
    expect(b.item).toMatchObject({ id: a.queueId, needsCheck: true, leaseOwner: "lane-b" });
    expect(extendApplyLease(a.queueId, { lane: "lane-a", now: at(17) }, { db })).toBeNull(); // lane-a learns it lost the item

    const late = recordApplyResult(a.queueId, a.attemptId, { status: "failed", reasons: ["timeout"] }, { db, now: at(18) });
    expect(late.ignored).toBe(true);
    expect(late.reason).toMatch(/interrupted|lease/);
    expect(late.item).toMatchObject({ state: "running", leaseOwner: "lane-b", attempts: 2 });
    // The log still says what lane-a saw.
    expect(late.attempt).toMatchObject({ status: "failed", reasons: ["timeout"], finishedAt: at(18) });
  });

  it("the first lane's late submission is kept, and then the second lane cannot submit or requeue", () => {
    const a = laneA();
    const b = nextApplyItem({ platform: "greenhouse", lane: "lane-b", config: cfg(), now: at(16), leaseMs: LEASE }, { db });
    const bAttempt = startApplyAttempt({ queueId: b.item!.id, gigKey: "src:1", platform: "greenhouse", lane: "lane-b" }, { db, now: at(16) });

    const sent = recordApplyResult(a.queueId, a.attemptId, { status: "submitted", confirmation: "Application received" }, { db, now: at(17) });
    expect(sent).toMatchObject({ ignored: false, item: { state: "done", lastStatus: "submitted" }, attempt: { status: "submitted" } });

    // lane-b checks before filling (it was told to) and finds the submission.
    expect(findDuplicateApplication({ gigKey: "src:1", company: "Example Co 1", role: "Staff Engineer", queueId: b.item!.id }, { db })).toMatchObject({
      gigKey: "src:1",
      inFlight: false,
    });
    expect(extendApplyLease(a.queueId, { lane: "lane-b", now: at(18) }, { db })).toBeNull();
    const dup = recordApplyResult(a.queueId, bAttempt, { status: "failed" }, { db, now: at(19) });
    expect(dup).toMatchObject({ ignored: true, item: { state: "done", lastStatus: "submitted" } });
    expect(listApplyAttempts({ status: "submitted" }, { db })).toHaveLength(1);
  });

  it("a stale lane's late failure cannot requeue an item that is already closed", () => {
    const a = laneA();
    const b = nextApplyItem({ platform: "greenhouse", lane: "lane-b", config: cfg(), now: at(16), leaseMs: LEASE }, { db });
    const bAttempt = startApplyAttempt({ queueId: b.item!.id, gigKey: "src:1", platform: "greenhouse", lane: "lane-b" }, { db, now: at(16) });
    recordApplyResult(a.queueId, bAttempt, { status: "closed" }, { db, now: at(17) });
    expect(recordApplyResult(a.queueId, a.attemptId, { status: "failed" }, { db, now: at(18) })).toMatchObject({
      ignored: true,
      item: { state: "done", lastStatus: "closed" },
    });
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
    expect(done).toMatchObject({ deferredUntil: null, deferredCount: 0, ignored: false, reason: null, released: [] });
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
    // Not straight away: a failed item waits out a short backoff first.
    expect(nextApplyItem({ platform: "greenhouse", lane: "lane-1", config, now: at(1) }, { db })).toMatchObject({ item: null, reason: "deferred", availableAt: at(5) });
    expect(runOne("greenhouse", config, 5, "failed")).toBe("src:1");
    expect(listApplyQueue({ state: "parked" }, { db })).toHaveLength(1);
    expect(runOne("greenhouse", config, 60, "failed")).toBe("empty");
    expect(listApplyAttempts({ status: "failed" }, { db })).toHaveLength(2);
  });

  it("rate-limited defers the whole platform until the same time next day, and it drains again then", () => {
    for (const id of ["1", "2", "3"]) enqueue(id);
    enqueue("L", "lever");
    const { queueId, attemptId } = claimAndStart("greenhouse", 30);
    const result = recordApplyResult(queueId, attemptId, { status: "rate-limited", note: "daily limit banner" }, { db, now: at(35) });

    expect(result.deferredUntil).toBe(at(35 + DAY));
    expect(result.deferredCount).toBe(3); // the item itself and the two behind it
    expect(result.item).toMatchObject({ state: "deferred", notBefore: at(35 + DAY), attempts: 0, lastStatus: "rate-limited" });
    expect(getPlatformHold("greenhouse", { db, now: at(36) })).toBe(at(35 + DAY));

    const waiting = nextApplyItem({ platform: "greenhouse", lane: "lane-1", config: cfg(), now: at(35 + DAY - 1) }, { db });
    expect(waiting).toMatchObject({ item: null, reason: "deferred", availableAt: at(35 + DAY) });
    expect(runOne("lever", cfg(), 40)).toBe("src:L");

    expect(runOne("greenhouse", cfg(), 35 + DAY)).toBe("src:1");
    expect(runOne("greenhouse", cfg(), 36 + DAY)).toBe("src:2");
    expect(runOne("greenhouse", cfg(), 37 + DAY)).toBe("src:3");
  });

  it("a rate-limited platform does not drain items enqueued after the limit was hit", () => {
    enqueue("1");
    const { queueId, attemptId } = claimAndStart("greenhouse", 0);
    recordApplyResult(queueId, attemptId, { status: "rate-limited" }, { db, now: at(5) });

    enqueueApplication(
      { gigKey: "src:new", platform: "greenhouse", url: "https://example.test/jobs/new", company: "Example Co new", role: "Staff Engineer", hasDraft: true },
      { db, now: at(10) },
    );
    expect(nextApplyItem({ platform: "greenhouse", lane: "lane-1", config: cfg(), now: at(11) }, { db })).toMatchObject({
      item: null,
      reason: "deferred",
      availableAt: at(5 + DAY),
    });
    expect(runOne("greenhouse", cfg(), 5 + DAY)).toBe("src:new");
  });

  it("a rate limit seen by a lane that lost its item still holds the platform", () => {
    enqueue("1");
    const first = nextApplyItem({ platform: "greenhouse", lane: "lane-a", config: cfg(), now: at(0), leaseMs: 60_000 }, { db });
    const attemptId = startApplyAttempt({ queueId: first.item!.id, gigKey: "src:1", platform: "greenhouse", lane: "lane-a" }, { db, now: at(0) });
    nextApplyItem({ platform: "greenhouse", lane: "lane-b", config: cfg(), now: at(5) }, { db });

    const late = recordApplyResult(first.item!.id, attemptId, { status: "rate-limited" }, { db, now: at(6) });
    expect(late).toMatchObject({ ignored: true, deferredUntil: at(6 + DAY), item: { state: "running", leaseOwner: "lane-b" } });
    expect(getPlatformHold("greenhouse", { db, now: at(7) })).toBe(at(6 + DAY));
  });

  it("a duplicate of an application still in flight is parked, then released when that application fails", () => {
    const config = cfg({ maxAttempts: 1 });
    const first = enqueue("1", "greenhouse");
    const second = enqueue("2", "lever");
    const a = claimAndStart("greenhouse", 0, config);
    const b = claimAndStart("lever", 1, config);

    const dup = recordApplyResult(b.queueId, b.attemptId, { status: "duplicate", duplicateOf: first.id, reasons: ["same role via greenhouse"] }, { db, now: at(2), config });
    expect(dup.item).toMatchObject({ id: second.id, state: "parked", lastStatus: "duplicate-pending", duplicateOf: first.id });
    expect(dup.attempt.status).toBe("duplicate");

    const failed = recordApplyResult(a.queueId, a.attemptId, { status: "failed" }, { db, now: at(3), config });
    expect(failed.item.state).toBe("parked");
    expect(failed.released.map((i) => i.id)).toEqual([second.id]);
    expect(runOne("lever", config, 4)).toBe("src:2");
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

describe("priority claim and batch", () => {
  const priorityLevels = ["oak", "ash", "elm"].map(id => ({ id, label: id.toUpperCase() }));
  const now = at(0);
  const platform = "greenhouse";
  function add(id: string, levelId: string | null, draft = false, pay = 100000) {
    const gig = { employmentType: "full-time" as const, sourceId: "src", externalId: id, company: "Firm " + id, title: id,
      url: "https://example.test/jobs/" + id, rate: { unit: "year" as const, max: pay } };
    // One gig at a time, so not a full scan: that would archive the gigs added before it.
    recordScan([{ sourceId: "src", gigs: [gig], isFullScan: false }], { db, now });
    const item = enqueue(id, platform, { hasDraft: draft, payTop: pay });
    setPriorityLevel(item.gigKey, { source: "manual", levelId, reasons: [] }, { db });
    return item;
  }

  function lease(gigKey: string, state: "reopened" | "owner-cleared") {
    db.prepare(`INSERT INTO stuck_work
      (gig_key, episode_started_at, state, holder, lease_until, blocker_json, actor, history_json, updated_at)
      VALUES (?, ?, ?, 'thread-1', ?, '{}', 'owner', '[]', ?)`).run(gigKey, now, state, at(1), now);
  }

  it("serializes four independent reserving lanes on one database", async () => {
    for (let i = 0; i < 8; i++) add(String(i), "oak");
    const script = `
      import { DatabaseSync } from "node:sqlite";
      import { reserveApplySlots } from "./src/lib/store/apply-reservations.ts";
      const db = new DatabaseSync(process.env.GIGRADAR_DB_PATH);
      db.exec("PRAGMA busy_timeout=15000");
      const i = Number(process.argv[1]);
      const result = reserveApplySlots({
        platform: "greenhouse", lane: String(i), gigKeys: ["src:"+i, "src:"+(i+1)]
      }, { db, now: "${now}", config: { apply: { pacing: { dailyTarget: 2 } } } });
      console.log(JSON.stringify(result));
      db.close();
    `;
    const lanes = await Promise.all([0, 2, 4, 6].map(async i => {
      const { stdout } = await promisify(execFile)(process.execPath,
        ["--import", "tsx", "--input-type=module", "-e", script, String(i)], { timeout: 60000 });
      return JSON.parse(stdout) as ReturnType<typeof reserveApplySlots>;
    }));
    expect(lanes.flatMap(l => l.reserved)).toHaveLength(2);
    expect(lanes.flatMap(l => l.refused.map(r => r.limitType))).toEqual(Array(6).fill("daily-target"));
    expect(db.prepare("SELECT id FROM apply_reservations WHERE state='live'").all()).toHaveLength(2);
    expect(db.prepare("SELECT id FROM apply_hold_events WHERE limit_type='daily-target'").all()).toHaveLength(6);
  }, 75000);

  it("spills into the next level, skips a full level and counts core sends", () => {
    const config = cfg({ priorityLevels, pacing: { dailyTarget: 3, levelCeilings: { elm: 1 } } });
    add("last", "elm");
    add("other", "elm");
    add("first", "oak");
    add("next", "ash");
    const batch = listApplyBatch(config, {}, { db, now });
    expect(batch.items.map(i => i.levelId)).toEqual(["oak", "ash", "elm"]);
    expect(batch.target).toMatchObject({ used: 0, reserved: 0, remaining: 3 });
    expect([0, 1, 2].map(m => runOne(platform, config, m))).toEqual(batch.items.map(i => i.gigKey));
    expect(runOne(platform, config, 3)).toBe("cap-reached");
    expect(db.prepare("SELECT id FROM apply_reservations WHERE state='consumed'").all()).toHaveLength(3);
    expect(listApplyBatch(config, {}, { db, now: at(4) }).target).toMatchObject({ used: 3, reserved: 0, remaining: 0 });
  });

  it("shares one platform budget across browser reservations and core claims", () => {
    const config = cfg({ pacing: { dailyTarget: 4 }, rateLimits: { greenhouse: { perDay: 2 } } });
    const gigKeys = ["x", "y", "z"].map(id => add(id, "oak").gigKey);
    const reserve = (key: string) => reserveApplySlots({ platform, lane: "browser", gigKeys: [key] }, { db, config, now });
    expect(reserve(gigKeys[0]!).reserved).toHaveLength(1);
    const preview = listApplyBatch(config, {}, { db, now });
    expect(preview.items).toHaveLength(1);
    expect(nextApplyItem({ platform, now, config }, { db }).item?.gigKey).toBe(preview.items[0]!.gigKey);
    expect(nextApplyItem({ platform, now, config }, { db }).reason).toBe("cap-reached");
    expect(reserve(gigKeys.find(key => key !== gigKeys[0] && key !== preview.items[0]!.gigKey)!).refused[0]?.limitType).toBe("platform-day");
  });

  it("sweeps expired slots and enforces ceilings across browser and core", () => {
    const config = cfg({ priorityLevels, pacing: { dailyTarget: 3, levelCeilings: { elm: 1 } } });
    const a = add("a", "elm").gigKey;
    const b = add("b", "elm").gigKey;
    const input = { platform, lane: "browser", gigKeys: ["unknown", a, b] };
    const first = reserveApplySlots(input, { db, config, now });
    expect(first.refused.map(r => r.reason)).toEqual(["unknown gig", "level ceiling reached"]);
    expect(runOne(platform, config, 10)).toBe("cap-reached");
    expect(reserveApplySlots({ ...input, gigKeys: [b] }, { db, config, now: at(31) }).reserved).toHaveLength(1);
    expect(db.prepare("SELECT state FROM apply_reservations WHERE gig_key=?").get(a)?.state).toBe("expired");
  });

  it("keeps the platform budget binding for work together and releases abandoned slots", () => {
    const config = cfg({ pacing: { dailyTarget: 1 }, rateLimits: { greenhouse: { perDay: 2 } } });
    const gigKeys = ["x", "y", "z"].map(id => add(id, "ash").gigKey);
    lease("src:y", "reopened");
    lease("src:z", "owner-cleared");
    const result = reserveApplySlots({ platform, lane: "browser", gigKeys }, { db, config, now });
    expect(result.reserved).toHaveLength(1);
    expect(result.refused.map(r => r.limitType)).toEqual(["daily-target", "daily-target"]);
    const higher = cfg({ pacing: { dailyTarget: 3 }, rateLimits: { greenhouse: { perDay: 2 } } });
    const retry = reserveApplySlots({ platform, lane: "browser", gigKeys: gigKeys.slice(1) }, { db, config: higher, now });
    expect(retry.reserved).toHaveLength(1);
    expect(retry.refused[0]?.limitType).toBe("platform-day");
    db.exec("UPDATE stuck_work SET state='abandoned' WHERE gig_key='src:y'");
    expect(db.prepare("SELECT state FROM apply_reservations WHERE gig_key='src:y'").get()?.state).toBe("released");
  });

  it("releases blocked and needs-answer reports and counts manual local-day submissions", () => {
    const config = { ...cfg({ pacing: { dailyTarget: 1 } }), profile: { name: "Example", roles: [], skills: [], timezone: "America/Chicago" } };
    const [a, b, c, d] = ["a", "b", "c", "d"].map(id => add(id, "ash").gigKey) as [string,string,string,string];
    function reserve(gigKey: string) {
      expect(reserveApplySlots({ platform, lane: "browser", gigKeys: [gigKey] }, { db, config, now }).reserved).toHaveLength(1);
    }
    reserve(a);
    reportBrowserApply({ reportId: "stop", observedAt: now, platform, gigKey: a, status: "blocked", reason: "captcha" }, { db, now });
    reserve(b);
    reportBrowserApply({ reportId: "ask", observedAt: now, platform, gigKey: b, status: "needs-answer", questions: [{ label: "Start date?", kind: "date" }] }, { db, now });
    reserve(c);
    for (const gigKey of [c, d]) recordApplication({ gigKey, channel: platform, resumeUsed: null, answersUsed: null,
      confirmation: null, submittedAt: "2026-03-02" }, { db, timeZone: config.profile.timezone });
    expect(db.prepare("SELECT state FROM apply_reservations ORDER BY id").all().map(r => r.state)).toEqual(["released", "released", "consumed"]);
    expect(listApplyBatch(config, {}, { db, now: at(17 * HOUR) }).target?.used).toBe(2);
    expect(listApplyBatch(config, {}, { db, now: at(22 * HOUR) }).target?.used).toBe(0);
  });

  it("matches successive claims across checks, floor, levels, pacing and missing gigs", () => {
    const config = {
      ...cfg({ priorityLevels }),
      groups: [{ id: "demo", label: "Demo", needs: { freshStageOnly: false, remoteOnly: false,
        engagementProfiles: [{ id: "demo", label: "Demo", types: ["full-time" as const], rateUnit: "year" as const,
          minRate: 90000, highRate: 150000, maxHours: 40, maxHoursAtHighRate: 40, privateFloor: 80000 }] } }],
    };
    add("low", "elm", true, 200000);
    add("high", "oak");
    add("plain", "ash");
    add("draft", "ash", true);
    add("below", "oak", true, 30000);
    enqueue("missing");
    markApplyItemNeedsCheck(add("check", null).id, { db });
    const expected = ["check", "high", "draft", "plain", "low", "missing", "below"].map(id => "src:" + id);
    const batch = listApplyBatch(config, {}, { db, now });
    expect(batch.items.map(i => i.gigKey)).toEqual(expected);
    expect(batch.items[1]).toMatchObject({ levelId: "oak", levelLabel: "OAK" });
    expect(expected.map(() => nextApplyItem({ platform, config, now }, { db }).item?.gigKey)).toEqual(expected);
    expect(db.prepare("SELECT id FROM apply_reservations").all()).toHaveLength(0);
  });

  it("puts check pay first inside its level, below checks, the floor and higher levels, and marks it in the batch", () => {
    const config = {
      ...cfg({ priorityLevels }),
      groups: [{ id: "demo", label: "Demo", needs: { freshStageOnly: false, remoteOnly: false,
        engagementProfiles: [{ id: "demo", label: "Demo", types: ["full-time" as const], rateUnit: "year" as const,
          minRate: 90000, highRate: 150000, maxHours: 40, maxHoursAtHighRate: 40, privateFloor: 80000 }] } }],
    };
    const flag = (id: string, status: string) => db.prepare("UPDATE gigs SET comp_anomaly=? WHERE key=?")
      .run(JSON.stringify({ status, triggers: [], source: "heuristic", originalRate: { unit: "year", max: 1 }, reason: "test", checkedAt: now }), "src:" + id);
    add("paid", "ash", true, 900000);
    add("confirmed", "ash", true, 800000);
    flag("confirmed", "owner-confirmed");
    add("odd", "ash");
    flag("odd", "flagged-unverified");
    add("higher", "oak");
    add("lower", "elm", true, 200000);
    add("below", "ash", true, 30000);
    markApplyItemNeedsCheck(add("check", "ash").id, { db });
    const expected = ["check", "higher", "odd", "paid", "confirmed", "lower", "below"].map(id => "src:" + id);
    const batch = listApplyBatch(config, {}, { db, now });
    expect(batch.items.map(i => i.gigKey)).toEqual(expected);
    expect(batch.items.filter(i => i.pay === "check-pay").map(i => i.gigKey)).toEqual(["src:odd"]);
    expect(expected.map(() => nextApplyItem({ platform, config, now }, { db }).item?.gigKey)).toEqual(expected);
  });

  it("skips live leases, retries and unleveled holds before ranking, then stops at budget", () => {
    const config = cfg({ priorityLevels, unleveled: "hold", rateLimits: { greenhouse: { perDay: 1 } } });
    add("leased", "oak");
    add("later", "oak");
    add("none", null);
    add("second", "elm");
    add("first", "ash");
    lease("src:leased", "owner-cleared");
    db.prepare("UPDATE apply_queue SET not_before=? WHERE gig_key='src:later'").run(at(1));
    const rankKey = vi.fn(() => [1]);
    peekOrderedApplyItems({ config, now, rankKey }, { db });
    expect(rankKey).toHaveBeenCalledTimes(2);
    const batch = listApplyBatch(config, {}, { db, now });
    expect(batch.items.map(i => i.gigKey)).toEqual(["src:first"]);
    expect(batch.skipped).toContainEqual({ gigKey: "src:none", reason: "unleveled: held by config" });
    expect(batch.budgets).toEqual([{ platform, cap: 1, remaining: 1, holdUntil: null, signedOutSince: null }]);
    expect(nextApplyItem({ platform, config, now }, { db }).item?.gigKey).toBe("src:first");
    expect(nextApplyItem({ platform, config, now }, { db }).item).toBeNull();
  });
});

describe("the pay not posted position", () => {
  const now = at(0);
  const levels = (...ids: string[]) => ids.map((id) => ({ id, label: id.toUpperCase() }));
  const green = { tier: "green" as const };

  function add(id: string, levelId: string | null, gig: Partial<Gig> = {}, decision: { source?: "manual"; cause?: StoredGig["unleveledCause"] } = {}) {
    recordScan([{ sourceId: "src", isFullScan: false, gigs: [{
      sourceId: "src", externalId: id, company: "Firm " + id, title: id, url: "https://example.test/jobs/" + id, ...gig,
    }] }], { db, now });
    setPriorityLevel("src:" + id, { source: "rule", levelId, reasons: [], ...decision }, { db });
    return enqueue(id);
  }
  const batchOf = (apply: Config["apply"]) => listApplyBatch(cfg(apply), {}, { db, now });
  const order = (apply: Config["apply"]) => batchOf(apply).items.map((i) => i.gigKey.slice(4));
  const claims = (apply: Config["apply"], n: number) =>
    Array.from({ length: n }, () => nextApplyItem({ platform: "greenhouse", config: cfg(apply), now }, { db }).item?.gigKey.slice(4));

  it.each([
    ["one level", ["a"], undefined, ["a", "unposted", "none"]],
    ["two levels", ["a", "b"], undefined, ["a", "unposted", "b", "none"]],
    ["three levels", ["a", "b", "c"], undefined, ["a", "b", "unposted", "c", "none"]],
    ["a configured place", ["a", "b", "c"], "b", ["a", "unposted", "b", "c", "none"]],
    ["a configured place before the only level", ["a"], "a", ["unposted", "a", "none"]],
  ])("sits before the last level, after a single one, or where the config says: %s", (_name, ids, payNotPostedBefore, expected) => {
    add("none", null, { rate: { unit: "year", max: 900_000 } }, { cause: "below-floors" });
    for (const id of [...ids].reverse()) add(id, id);
    add("unposted", null, green, { cause: "no-rate" });
    const apply = { priorityLevels: levels(...ids), payNotPostedBefore };
    expect(order(apply)).toEqual(expected);
    expect(batchOf(apply).items.filter((i) => i.position === PAY_NOT_POSTED)).toEqual([expect.objectContaining({ gigKey: "src:unposted", levelId: null, levelLabel: null })]);
    expect(claims(apply, expected.length)).toEqual(expected);
  });

  it.each<[string, Partial<Gig>, Parameters<typeof add>[3], string]>([
    ["no posted pay", green, { cause: "no-rate" }, PAY_NOT_POSTED],
    ["no posted pay and an unknown type", green, { cause: "unknown-type" }, PAY_NOT_POSTED],
    ["monthly pay without hours", { ...green, rate: { unit: "month", max: 9000 } }, { cause: "hours-unknown" }, PAY_NOT_POSTED],
    ["pay in another unit", { ...green, rate: { unit: "year", max: 90_000 } }, { cause: "not-comparable" }, PAY_NOT_POSTED],
    ["green in one of its groups", { tier: "red", matchedGroupTiers: { x: "red", y: "green" } }, { cause: "no-rate" }, PAY_NOT_POSTED],
    ["pay below the floors", { ...green, rate: { unit: "hour", max: 5 } }, { cause: "below-floors" }, "none"],
    ["a title-only import", { ...green, assessment: "title-only" }, { cause: "title-only" }, "none"],
    ["yellow", { tier: "yellow" }, { cause: "no-rate" }, "none"],
    ["red", { tier: "red" }, { cause: "no-rate" }, "none"],
    ["no tier", {}, { cause: "no-rate" }, "none"],
    ["the owner's pin to no level", green, { source: "manual" }, "none"],
  ])("takes only a green gig whose pay is unknown: %s", (_name, gig, decision, slot) => {
    add("x", null, gig, decision);
    expect(levelPosition(getGig("src:x", { db }), cfg({ priorityLevels: levels("a", "b") }))).toEqual({ rank: slot === "none" ? 0 : 2, levelId: null, slot });
  });

  it("leaves a gig in the level that includes unposted pay", () => {
    const priorityLevels = [{ id: "a", label: "A", rate: { atLeast: 10, unit: "hour" as const } }, { id: "b", label: "B", unbanded: "include" as const }, { id: "c", label: "C" }];
    const config = { apply: { priorityLevels }, sources: [], groups: [] };
    recordScan([{ sourceId: "src", isFullScan: false, gigs: [{ sourceId: "src", externalId: "x", title: "x", url: "https://example.test/jobs/x", ...green }] }], { db, now });
    const assignment = assignPriorityLevel(getGig("src:x", { db })!, config);
    setPriorityLevel("src:x", { ...assignment, source: "rule" }, { db });
    expect(levelPosition(getGig("src:x", { db }), config)).toEqual({ rank: 3, levelId: "b", slot: "level" });
  });

  it("is claimable under hold, unlike a yellow gig without a level", () => {
    add("yellow", null, { tier: "yellow" }, { cause: "no-rate" });
    add("unposted", null, green, { cause: "no-rate" });
    const apply = { priorityLevels: levels("a", "b"), unleveled: "hold" as const };
    const batch = batchOf(apply);
    expect(batch.items.map((i) => i.gigKey)).toEqual(["src:unposted"]);
    expect(batch.skipped).toEqual([{ gigKey: "src:yellow", reason: "unleveled: held by config" }]);
    expect(claims(apply, 2)).toEqual(["unposted", undefined]);
  });

  it("does nothing without levels", () => {
    add("unposted", null, green, { cause: "no-levels" });
    add("second", null, { rate: { unit: "year", max: 90_000 } }, { cause: "no-levels" });
    db.prepare("UPDATE apply_queue SET pay_top = 90000 WHERE gig_key = 'src:second'").run();
    const { items, skipped } = batchOf({ unleveled: "hold" });
    expect(items.map((i) => [i.gigKey, "position" in i])).toEqual([["src:second", false], ["src:unposted", false]]);
    expect(items.map((i) => i.order)).toEqual([
      { place: 1, levelId: null, levelLabel: null, pay: "posted" },
      { place: 2, levelId: null, levelLabel: null, pay: "not-posted" },
    ]);
    expect(skipped).toEqual([]);
    expect(levelPosition(getGig("src:unposted", { db }), cfg({}))).toEqual({ rank: 0, levelId: null, slot: "none" });
  });
});

describe("what a batch says", () => {
  const now = at(0);
  const priorityLevels = ["oak", "ash"].map((id) => ({ id, label: id.toUpperCase() }));

  function add(id: string, levelId: string | null, gig: Partial<Gig> = {}) {
    recordScan([{ sourceId: "src", isFullScan: false, gigs: [{
      sourceId: "src", externalId: id, company: "Firm " + id, title: id, url: "https://example.test/jobs/" + id, ...gig,
    }] }], { db, now });
    setPriorityLevel("src:" + id, { source: "rule", levelId, reasons: [], ...(levelId === null && { cause: "no-rate" as const }) }, { db });
    enqueue(id);
  }

  it("says the same about each gig whatever the private floor is, apart from its place", () => {
    const withFloor = (privateFloor: number) => ({
      ...cfg({ priorityLevels }),
      groups: [{ id: "demo", label: "Demo", needs: { freshStageOnly: false, remoteOnly: false, engagementProfiles: [
        { id: "demo", label: "Demo", types: ["contract" as const], rateUnit: "hour" as const, minRate: 50, highRate: 90, maxHours: 40, maxHoursAtHighRate: 40, privateFloor },
      ] } }],
    });
    const hourly = (max: number) => ({ employmentType: "contract" as const, rate: { unit: "hour" as const, max } });
    add("low", "oak", hourly(61));
    add("high", "ash", hourly(83));
    add("unposted", null, { tier: "green" });
    const read = (floor: number) => listApplyBatch(withFloor(floor), {}, { db, now }).items;
    const [below, between] = [read(55), read(70)];
    // The floor does move the order, so the comparison means something.
    expect(below.map((i) => i.gigKey)).not.toEqual(between.map((i) => i.gigKey));
    const facts = (items: typeof below) => items.map(({ order: { place: _place, ...order }, ...item }) => ({ ...item, order }))
      .sort((a, b) => a.gigKey.localeCompare(b.gigKey));
    expect(facts(below)).toEqual(facts(between));
    for (const items of [below, between]) {
      expect(items.map((i) => i.order.place)).toEqual([1, 2, 3]);
      expect(JSON.stringify(items)).not.toMatch(/rankKey|score/i);
    }
  });

  it("gives each item its level, the pay not posted position and the state of the pay", () => {
    add("paid", "oak", { rate: { unit: "hour", max: 80 } });
    add("odd", "ash", { rate: { unit: "hour", max: 80 } });
    db.prepare("UPDATE gigs SET comp_anomaly = ? WHERE key = 'src:odd'").run(JSON.stringify({
      status: "flagged-unverified", triggers: [], source: "heuristic", originalRate: { unit: "hour", max: 80 }, reason: "test", checkedAt: now }));
    add("unposted", null, { tier: "green" });
    const { items } = listApplyBatch(cfg({ priorityLevels }), {}, { db, now });
    expect(items.map((i) => [i.gigKey, i.order])).toEqual([
      ["src:paid", { place: 1, levelId: "oak", levelLabel: "OAK", pay: "posted" }],
      ["src:unposted", { place: 2, levelId: null, levelLabel: "Pay not posted", pay: "not-posted" }],
      ["src:odd", { place: 3, levelId: "ash", levelLabel: "ASH", pay: "check-pay" }],
    ]);
    expect(items[0]).toMatchObject({ levelId: "oak", levelLabel: "OAK" });
  });

  it("names the code that answers, and a restart step when the checkout has moved on", () => {
    resetCodeFreshnessCache();
    vi.stubEnv("GIGRADAR_PACKAGED", "1");
    vi.stubEnv("GIGRADAR_APP_VERSION", "1.0.0");
    try {
      registerCurrentProcess("mcp", { db });
      const read = () => listApplyBatch(cfg(), {}, { db, now }).core;
      expect(read()).toEqual({ version: "1.0.0", commit: null, configSchema: CONFIG_SCHEMA_VERSION, stale: false });
      vi.stubEnv("GIGRADAR_APP_VERSION", "2.0.0");
      expect(read()).toEqual({ version: "1.0.0", commit: null, configSchema: CONFIG_SCHEMA_VERSION, stale: true, restartStep: expect.stringContaining("Restart your MCP client") });
    } finally {
      resetCodeFreshnessCache();
    }
  });

  it("counts every skip by reason, and names at most 50, those that can still change first", () => {
    for (let i = 0; i < 55; i++) add("closed" + i, "oak");
    db.prepare("UPDATE gigs SET status = 'applied'").run();
    for (const id of ["later", "latest"]) add(id, "oak");
    db.prepare("UPDATE apply_queue SET not_before = ? WHERE gig_key = 'src:later'").run(at(1));
    db.prepare("UPDATE apply_queue SET not_before = ? WHERE gig_key = 'src:latest'").run(at(2));
    add("yellow", null, { tier: "yellow" });
    const batch = listApplyBatch(cfg({ priorityLevels, unleveled: "hold" }), {}, { db, now });
    expect(batch.items).toEqual([]);
    expect(batch.skippedSummary).toEqual({ "gig is applied": 55, "held until a later time": 2, "unleveled: held by config": 1 });
    expect(batch.skipped).toHaveLength(50);
    expect(batch.skipped.slice(0, 3).map((s) => s.gigKey).sort()).toEqual(["src:later", "src:latest", "src:yellow"].sort());
    expect(Object.keys(batch.skipped[0]!).sort()).toEqual(["gigKey", "reason"]);
  });

  it("groups employer holds in the summary, whatever the employer or date", () => {
    const companyCaps = Object.fromEntries(["a", "b"].map((id) => ["Firm " + id, { maxApplications: 1, windowDays: 30 }]));
    for (const id of ["a", "b"]) {
      recordScan([{ sourceId: "src", isFullScan: false, gigs: [{ sourceId: "src", externalId: "sent-" + id, company: "Firm " + id, title: "Other role", url: "https://example.test/sent/" + id }] }], { db, now });
      recordApplication({ gigKey: "src:sent-" + id, channel: "greenhouse", resumeUsed: null, answersUsed: null, confirmation: null, submittedAt: at(-DAY * (id === "a" ? 1 : 2)) }, { db });
      add(id, "oak");
    }
    const batch = listApplyBatch(cfg({ priorityLevels, companyCaps }), {}, { db, now });
    expect(new Set(batch.skipped.map((s) => s.reason)).size).toBe(2);
    expect(batch.skippedSummary).toEqual({ "company cap reached": 2 });
  });

  it("counts the gigs in a level behind the batch limit under a reason of their own, without naming them", () => {
    for (let i = 0; i < 25; i++) add("row" + i, "oak");
    add("loose", null, { tier: "yellow" });
    const batch = listApplyBatch(cfg({ priorityLevels }), {}, { db, now });
    expect(batch.items).toHaveLength(20);
    expect(batch.skippedSummary).toEqual({ "behind the batch limit": 5 });
    expect(batch.skipped).toEqual([]);
    expect(listApplyBatch(cfg({ priorityLevels }), { limit: 25 }, { db, now }).skippedSummary).toEqual({});
  });

  describe("a gig started without an outcome", () => {
    const pacing = { dailyTarget: 5 };
    const config = cfg({ priorityLevels, pacing });
    const report = (id: string, minute: number, result: { status: "started" } | { status: "blocked"; reason: "captcha" }) =>
      reportBrowserApply({ reportId: id + minute, platform: "greenhouse", observedAt: at(minute), gigKey: "src:" + id, ...result }, { db, now: at(minute), config });
    const reserve = (id: string, minute: number) =>
      reserveApplySlots({ platform: "greenhouse", gigKeys: ["src:" + id], lane: "run" }, { db, config, now: at(minute) });
    const read = (minute: number, c = config) => listApplyBatch(c, {}, { db, now: at(minute) });
    const row = { gigKey: "src:left", reason: STARTED_WITHOUT_OUTCOME, episodeId: at(1) };

    it("does not come back as new work, the same day or later, and says to look for proof", () => {
      add("left", "oak");
      add("next", "ash");
      reserve("left", 0);
      report("left", 1, { status: "started" });
      expect(read(2).skipped).toEqual([{ gigKey: "src:left", reason: "already reserved" }]);
      for (const minute of [33, DAY + 33]) {
        const batch = read(minute);
        expect(batch.items.map((i) => i.gigKey)).toEqual(["src:next"]);
        expect(batch.skipped).toEqual([row]);
        expect(batch.skippedSummary).toEqual({ [STARTED_WITHOUT_OUTCOME]: 1 });
      }
      expect(STARTED_WITHOUT_OUTCOME).toContain("look for proof of a send first");
      // No unattended lane takes it either.
      const claim = nextApplyItem({ platform: "greenhouse", config, now: at(33) }, { db });
      expect(claim.item?.gigKey).toBe("src:next");
    });

    it("holds without a daily target too, where no slot is ever held", () => {
      add("left", "oak");
      report("left", 1, { status: "started" });
      const batch = read(2, cfg({ priorityLevels }));
      expect(batch.items).toEqual([]);
      // Another run may still be at work, so it cannot be resumed yet.
      expect(batch.skipped).toEqual([{ gigKey: row.gigKey, reason: row.reason }]);
    });

    it("comes back when the attempt ended before the submit step, until it is started again", () => {
      add("left", "oak");
      report("left", 1, { status: "started" });
      report("left", 2, { status: "blocked", reason: "captcha" });
      expect(read(33).items.map((i) => i.gigKey)).toEqual(["src:left"]);
      report("left", 40, { status: "started" });
      expect(read(80).items).toEqual([]);
      expect(read(80).skipped[0]).toMatchObject({ gigKey: "src:left", reason: STARTED_WITHOUT_OUTCOME });
    });

    it("names such a row before others that wait", () => {
      for (let i = 0; i < 55; i++) add("later" + i, "oak");
      db.prepare("UPDATE apply_queue SET not_before = ?").run(at(DAY));
      add("left", "oak");
      report("left", 1, { status: "started" });
      expect(read(33).skipped[0]).toEqual(row);
    });

    it("marks an item whose earlier automatic attempt may have been sent", () => {
      add("maybe", "oak");
      add("next", "ash");
      markApplyItemNeedsCheck(listApplyQueue({ gigKey: "src:maybe" }, { db })[0]!.id, { db });
      expect(read(0).items.map((i) => [i.gigKey, "check" in i ? i.check : null])).toEqual([
        ["src:maybe", STARTED_WITHOUT_OUTCOME], ["src:next", null],
      ]);
    });
  });
});
