import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  type ApplyQueueItem, closeDb, enqueueApply, getDb, listApplications, listApplyQueue, recordApplication, recordScan,
  resumeApply, saveDraft,
} from "../../store/index.js";
import type { Gig } from "../../types.js";
import { applyRateLimit, drainApplyQueue } from "../queue.js";

const linkedin = "linkedin-easy-apply";
const start = new Date("2026-12-04T10:00:00Z");
const nextDay = new Date("2026-12-05T10:00:00Z");
let db: DatabaseSync;

beforeEach(() => { db = getDb({ path: ":memory:" }); });
afterEach(() => {
  closeDb();
  vi.restoreAllMocks();
});

function gig(externalId: string, rate?: Gig["rate"]) {
  recordScan([{ sourceId: "jobs", gigs: [{
    sourceId: "jobs", externalId, title: externalId, url: `https://example.test/${externalId}`, rate,
  }] }], { db, now: start.toISOString() });
  return `jobs:${externalId}`;
}

function drainOptions() {
  return {
    db, now: () => start, config: {},
    attempt: vi.fn(async (_item: ApplyQueueItem) => ({ status: "closed" as const, submitAttempted: false })),
    reconcile: vi.fn(async () => "absent" as const),
  };
}

describe("apply queue", () => {
  it("orders by draft, comparable posted pay, then queue age and does not reset a duplicate", async () => {
    const draft = gig("draft");
    const annual = gig("annual", { max: 200_000, unit: "year" });
    const hourly = gig("hourly", { min: 100, unit: "hour" });
    const older = gig("older", { max: 200_000, unit: "year" });
    saveDraft(draft, { coverText: "Draft", answers: {} }, { db });

    for (const key of [annual, draft, hourly]) enqueueApply(key, linkedin, { db, now: start });
    enqueueApply(older, linkedin, { db, now: new Date(start.getTime() - 1) });
    expect(enqueueApply(older, linkedin, { db, now: start })).toBe(false);

    const opts = drainOptions();
    await expect(drainApplyQueue(linkedin, opts)).resolves.toEqual({ processed: 4, stopped: "empty" });
    expect(opts.attempt.mock.calls.map(([item]) => item.gigKey)).toEqual([draft, hourly, older, annual]);
    expect(listApplyQueue({ db })).toEqual(expect.arrayContaining([
      expect.objectContaining({ gigKey: older, attempts: 1, state: "finished", lastResult: "closed" }),
    ]));
  });

  it("uses observed applications and frees capacity at the exact rolling boundary", async () => {
    const prior = gig("previous");
    const otherPlatform = gig("other-platform");
    const first = gig("first");
    const second = gig("second");
    for (const [key, channel, time] of [[prior, linkedin, start], [otherPlatform, "lever", nextDay]] as const) {
      recordApplication({
        gigKey: key, channel, confirmation: "Received", resumeUsed: null, answersUsed: null,
        submittedAt: time.toISOString(),
      }, { db });
    }
    for (const key of [first, second]) enqueueApply(key, linkedin, { db, now: start });
    expect(applyRateLimit({}, linkedin)).toBe(40);

    let time = new Date(nextDay.getTime() - 1);
    const attempt = vi.fn(async () => ({ status: "submitted" as const, submitAttempted: true, confirmation: "Received" }));
    const opts = { ...drainOptions(), now: () => time, config: { apply: { rateLimits: { [linkedin]: 1 } } }, attempt };
    await expect(drainApplyQueue(linkedin, opts)).resolves.toEqual({ processed: 0, stopped: "capped" });
    time = nextDay;
    await expect(drainApplyQueue(linkedin, opts)).resolves.toEqual({ processed: 1, stopped: "capped" });
    expect(attempt).toHaveBeenCalledTimes(1);
    expect(listApplications({ db })).toHaveLength(3);
  });

  it("persists platform deferral for existing and newly enqueued items without stopping another platform", async () => {
    const keys = ["first", "second", "third", "external"].map((id) => gig(id));
    for (const key of keys.slice(0, 2)) enqueueApply(key, linkedin, { db, now: start });
    const opts = drainOptions();
    const limited = vi.fn(async () => ({ status: "rate-limited" as const, submitAttempted: false }));
    await expect(drainApplyQueue(linkedin, { ...opts, attempt: limited }))
      .resolves.toEqual({ processed: 1, stopped: "deferred" });
    enqueueApply(keys[2], linkedin, { db, now: start });
    enqueueApply(keys[3], "lever", { db, now: start });

    expect(listApplyQueue({ db }).filter((item) => item.channel === linkedin).map((item) => item.notBefore))
      .toEqual(Array(3).fill(nextDay.toISOString()));
    await expect(drainApplyQueue(linkedin, opts)).resolves.toEqual({ processed: 0, stopped: "deferred" });
    await expect(drainApplyQueue("lever", opts)).resolves.toEqual({ processed: 1, stopped: "empty" });
    await expect(drainApplyQueue(linkedin, { ...opts, now: () => nextDay }))
      .resolves.toEqual({ processed: 3, stopped: "empty" });
  });

  it("recovers dead workers after reopening the database and checks for a prior submission before retry", async () => {
    const dir = mkdtempSync(join(tmpdir(), "gigradar-queue-"));
    try {
      closeDb();
      const path = join(dir, "queue.db");
      db = getDb({ path });
      const retry = gig("retry");
      const sent = gig("sent");
      for (const key of [retry, sent]) enqueueApply(key, linkedin, { db, now: start });
      db.prepare("UPDATE apply_queue SET state = 'running', worker_pid = ?, attempts = 1 WHERE gig_key = ?")
        .run(12345, retry);
      recordApplication({
        gigKey: sent, channel: "lever", confirmation: "Received", resumeUsed: null, answersUsed: null,
        submittedAt: start.toISOString(),
      }, { db });
      closeDb();

      db = getDb({ path });
      vi.spyOn(process, "kill").mockImplementation(() => {
        throw Object.assign(new Error("No such process"), { code: "ESRCH" });
      });
      const opts = drainOptions();
      await expect(drainApplyQueue(linkedin, opts)).resolves.toEqual({ processed: 2, stopped: "empty" });
      expect(opts.reconcile).toHaveBeenCalledWith(expect.objectContaining({
        gigKey: retry, lastResult: "interrupted", attempts: 2,
      }));
      expect(opts.attempt).toHaveBeenCalledTimes(1);
      expect(listApplyQueue({ db }).find((item) => item.gigKey === sent)?.lastResult).toBe("duplicate");
    } finally {
      closeDb();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps a live claim exclusive and parks a failed callback until it can reconcile", async () => {
    const key = gig("live");
    enqueueApply(key, linkedin, { db, now: start });
    const opts = drainOptions();
    const attempt = vi.fn(async () => {
      await expect(drainApplyQueue(linkedin, opts)).resolves.toEqual({ processed: 0, stopped: "busy" });
      throw new Error("Connection lost");
    });
    await expect(drainApplyQueue(linkedin, { ...opts, attempt }))
      .resolves.toEqual({ processed: 1, stopped: "needs-reconciliation" });
    expect(resumeApply(key, linkedin, { db, now: start })).toBe(true);

    const reconcile = vi.fn(async () => ({ confirmation: "Received", submittedAt: start.toISOString() }));
    await expect(drainApplyQueue(linkedin, { ...opts, reconcile }))
      .resolves.toEqual({ processed: 1, stopped: "empty" });
    expect(opts.attempt).not.toHaveBeenCalled();
    expect(listApplications({ db })[0]).toMatchObject({ gigKey: key, channel: linkedin });
  });
});
