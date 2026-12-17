// apply_attempts (PANT-1868): the result log a crashed run is recovered from.
import { beforeEach, describe, expect, it } from "vitest";
import {
  applyTally,
  countAttemptsSince,
  finishApplyAttempt,
  getApplyAttempt,
  listApplyAttempts,
  markInterruptedAttempts,
  platformSubmissionTimes,
  startApplyAttempt,
  submissionsOnDay,
} from "../apply-attempts.js";
import { recordApplication } from "../applications.js";
import { claimNextApplyItem, completeApplyItem, enqueueApplication } from "../apply-queue.js";
import { recordScan } from "../gigs.js";
import type { ApplyAnswerUsed } from "../types.js";
import { at, useTempDb } from "./apply-store-helpers.js";

const t = useTempDb("apply-attempts");

function start(id: string, minute: number, platform = "greenhouse", extra: Partial<Parameters<typeof startApplyAttempt>[0]> = {}) {
  return startApplyAttempt({ gigKey: `src:${id}`, platform, ...extra }, { db: t.db(), now: at(minute) });
}

function submitted(id: string, minute: number, platform = "greenhouse") {
  const attemptId = start(id, minute, platform);
  return finishApplyAttempt(attemptId, { status: "submitted", confirmation: "Application received" }, { db: t.db(), now: at(minute + 1) });
}

describe("startApplyAttempt / finishApplyAttempt", () => {
  it("writes a running row at the start and updates it once at the end", () => {
    const queueId = enqueueApplication(
      { gigKey: "src:1", platform: "greenhouse", url: "https://boards.greenhouse.io/example/jobs/1", company: "Example Robotics", role: "Staff Engineer" },
      { db: t.db(), now: at(0) },
    ).item.id;
    const id = start("1", 1, "greenhouse", { queueId, driverId: "greenhouse-driver", lane: "lane-2", resumeUsed: "platform-resume" });
    expect(getApplyAttempt(id, { db: t.db() })).toEqual({
      id,
      queueId,
      gigKey: "src:1",
      platform: "greenhouse",
      driverId: "greenhouse-driver",
      lane: "lane-2",
      status: "running",
      startedAt: at(1),
      finishedAt: null,
      resumeUsed: "platform-resume",
      answersUsed: null,
      confirmation: null,
      reasons: [],
      // The item was never claimed, so the attempt holds no claim on it.
      claimSeq: -1,
      outcomeUnknown: false,
    });

    const done = finishApplyAttempt(
      id,
      {
        status: "submitted",
        confirmation: "Thanks for applying to Example Robotics",
        reasons: ["confirmation page shown"],
        answersUsed: [{ label: "Are you authorized to work in the US?", source: "answer-memory:work-authorization" }],
      },
      { db: t.db(), now: at(3) },
    );
    expect(done).toMatchObject({
      status: "submitted",
      finishedAt: at(3),
      confirmation: "Thanks for applying to Example Robotics",
      reasons: ["confirmation page shown"],
      answersUsed: [{ label: "Are you authorized to work in the US?", source: "answer-memory:work-authorization" }],
      resumeUsed: "platform-resume",
    });
  });

  it("never stores an answer value, even when a caller passes one along", () => {
    const id = start("1", 0);
    const leaky = [{ label: "Desired salary", source: "answer-memory:salary", value: "SECRET-185000", answer: "SECRET-185000" }];
    finishApplyAttempt(id, { status: "filled", answersUsed: leaky as unknown as ApplyAnswerUsed[] }, { db: t.db(), now: at(1) });

    const raw = t.db().prepare("SELECT * FROM apply_attempts WHERE id = ?").get(id) as Record<string, unknown>;
    expect(JSON.stringify(raw)).not.toContain("SECRET-185000");
    expect(JSON.parse(raw.answers_used as string)).toEqual([{ label: "Desired salary", source: "answer-memory:salary" }]);
    expect(getApplyAttempt(id, { db: t.db() })?.answersUsed).toEqual([{ label: "Desired salary", source: "answer-memory:salary" }]);
  });

  it("records submitted only with the confirmation that was observed", () => {
    const id = start("1", 0);
    expect(() => finishApplyAttempt(id, { status: "submitted" }, { db: t.db() })).toThrow(/confirmation/);
    expect(() => finishApplyAttempt(id, { status: "submitted", confirmation: "  " }, { db: t.db() })).toThrow(/confirmation/);
    expect(getApplyAttempt(id, { db: t.db() })?.status).toBe("running");
  });

  it("an attempt ends once: a second result is refused", () => {
    const id = start("1", 0);
    finishApplyAttempt(id, { status: "failed", reasons: ["timeout"] }, { db: t.db(), now: at(1) });
    expect(() => finishApplyAttempt(id, { status: "closed" }, { db: t.db(), now: at(2) })).toThrow(/already finished/);
    expect(() => finishApplyAttempt(999, { status: "closed" }, { db: t.db() })).toThrow(/no apply attempt/i);
  });
});

describe("markInterruptedAttempts", () => {
  it("reports a running attempt older than the threshold as interrupted", () => {
    const old = start("1", 0);
    const fresh = start("2", 25);
    const finished = start("3", 0);
    finishApplyAttempt(finished, { status: "closed" }, { db: t.db(), now: at(1) });

    const interrupted = markInterruptedAttempts(at(30), 10 * 60_000, { db: t.db() });
    expect(interrupted.map((a) => a.id)).toEqual([old]);
    expect(interrupted[0]).toMatchObject({ status: "interrupted", finishedAt: at(30) });
    expect(getApplyAttempt(fresh, { db: t.db() })?.status).toBe("running");
    expect(getApplyAttempt(finished, { db: t.db() })?.status).toBe("closed");
    expect(markInterruptedAttempts(at(30), 10 * 60_000, { db: t.db() })).toEqual([]);
  });

  it("can be limited to the attempts of given queue items", () => {
    const item = (id: string) =>
      enqueueApplication({ gigKey: `src:${id}`, platform: "greenhouse", url: `https://example.test/${id}`, role: "Staff Engineer" }, { db: t.db(), now: at(0) }).item.id;
    const a = start("1", 0, "greenhouse", { queueId: item("1") });
    const b = start("2", 0, "greenhouse", { queueId: item("2") });
    const queueIdOfA = getApplyAttempt(a, { db: t.db() })!.queueId!;
    expect(markInterruptedAttempts(at(5), 0, { db: t.db(), queueIds: [queueIdOfA] }).map((x) => x.id)).toEqual([a]);
    expect(getApplyAttempt(b, { db: t.db() })?.status).toBe("running");
    expect(markInterruptedAttempts(at(5), 0, { db: t.db(), queueIds: [] })).toEqual([]);
  });

  it("with detached, covers only attempts no running queue item stands behind", () => {
    const queued = (id: string) =>
      enqueueApplication({ gigKey: `src:${id}`, platform: "greenhouse", url: `https://example.test/${id}`, role: "Staff Engineer" }, { db: t.db(), now: at(0) }).item.id;
    const noQueue = start("free", 0); // an attempt made outside the queue
    const live = start("1", 0, "greenhouse", { queueId: queued("1") });
    claimNextApplyItem({ platform: "greenhouse", now: at(0) }, { db: t.db() }); // src:1 is running
    const finishedRow = queued("2");
    const leftBehind = start("2", 0, "greenhouse", { queueId: finishedRow });
    completeApplyItem(finishedRow, { status: "submitted" }, { db: t.db(), now: at(1) });

    const marked = markInterruptedAttempts(at(30), 10 * 60_000, { db: t.db(), detached: true });
    expect(marked.map((a) => a.id).sort()).toEqual([noQueue, leftBehind].sort());
    expect(getApplyAttempt(live, { db: t.db() })?.status).toBe("running");
  });

  it("a slow attempt that was reported interrupted can still record what it then observed", () => {
    const id = start("1", 0);
    markInterruptedAttempts(at(30), 60_000, { db: t.db() });
    const done = finishApplyAttempt(id, { status: "submitted", confirmation: "Application received" }, { db: t.db(), now: at(31) });
    expect(done).toMatchObject({ status: "submitted", finishedAt: at(31) });
  });
});

describe("countAttemptsSince / applyTally / listApplyAttempts", () => {
  it("counts a platform's attempts of the given statuses after a moment", () => {
    submitted("1", 0);
    submitted("2", 60);
    submitted("3", 60, "lever");
    finishApplyAttempt(start("4", 60), { status: "failed" }, { db: t.db(), now: at(61) });
    start("5", 62);

    expect(countAttemptsSince("greenhouse", at(-1), ["submitted"], { db: t.db() })).toBe(2);
    expect(countAttemptsSince("greenhouse", at(30), ["submitted"], { db: t.db() })).toBe(1);
    expect(countAttemptsSince("greenhouse", at(30), ["submitted", "failed"], { db: t.db() })).toBe(2);
    expect(countAttemptsSince("greenhouse", at(30), [], { db: t.db() })).toBe(0);
    // Strictly after: an attempt finished exactly at the boundary has aged out.
    expect(countAttemptsSince("greenhouse", at(1), ["submitted"], { db: t.db() })).toBe(1);
  });

  it("tallies by platform and status, and by day on request", () => {
    submitted("1", 0);
    submitted("2", 10);
    submitted("3", 24 * 60);
    finishApplyAttempt(start("4", 20), { status: "needs-answer" }, { db: t.db(), now: at(21) });
    submitted("5", 30, "lever");
    start("6", 40, "lever");

    expect(applyTally({}, { db: t.db() })).toEqual([
      { platform: "greenhouse", status: "needs-answer", count: 1 },
      { platform: "greenhouse", status: "submitted", count: 3 },
      { platform: "lever", status: "running", count: 1 },
      { platform: "lever", status: "submitted", count: 1 },
    ]);
    expect(applyTally({ sinceIso: at(12 * 60) }, { db: t.db() })).toEqual([{ platform: "greenhouse", status: "submitted", count: 1 }]);
    expect(applyTally({ byDay: true }, { db: t.db() })).toEqual([
      { day: "2026-03-02", platform: "greenhouse", status: "needs-answer", count: 1 },
      { day: "2026-03-02", platform: "greenhouse", status: "submitted", count: 2 },
      { day: "2026-03-02", platform: "lever", status: "running", count: 1 },
      { day: "2026-03-02", platform: "lever", status: "submitted", count: 1 },
      { day: "2026-03-03", platform: "greenhouse", status: "submitted", count: 1 },
    ]);
  });

  describe("applications recorded without an attempt (#463)", () => {
    beforeEach(() => {
      const gigs = ["1", "2", "3", "4"].map((externalId) => ({ sourceId: "src", externalId, title: `Role ${externalId}`, url: `https://example.test/${externalId}` }));
      recordScan([{ sourceId: "src", gigs }], { db: t.db(), now: at(-60) });
    });
    const record = (id: string, submittedAt: string, extra: { channel?: string; dateKnown?: boolean } = {}) =>
      recordApplication(
        { gigKey: `src:${id}`, channel: extra.channel ?? "linkedin-easy-apply", resumeUsed: null, answersUsed: null, confirmation: null, submittedAt, dateKnown: extra.dateKnown },
        { db: t.db() },
      );
    const sentOn = (day: string) => applyTally({ byDay: true }, { db: t.db() })
      .filter((row) => row.day === day && row.status === "submitted").reduce((sum, row) => sum + row.count, 0);

    it("counts them by channel and day when there is no attempt at all", () => {
      record("1", at(0));
      record("2", at(1));
      record("3", at(2), { channel: "tracker:linkedin" });
      record("4", at(24 * 60));

      expect(applyTally({ byDay: true }, { db: t.db() })).toEqual([
        { day: "2026-03-02", platform: "linkedin-easy-apply", status: "submitted", count: 2 },
        { day: "2026-03-02", platform: "tracker:linkedin", status: "submitted", count: 1 },
        { day: "2026-03-03", platform: "linkedin-easy-apply", status: "submitted", count: 1 },
      ]);
      expect(submissionsOnDay(at(0), { db: t.db() })).toBe(3);
      expect(submissionsOnDay(at(24 * 60), { db: t.db() })).toBe(1);
      expect(applyTally({ sinceIso: at(12 * 60) }, { db: t.db() })).toEqual([{ platform: "linkedin-easy-apply", status: "submitted", count: 1 }]);
    });

    it("counts a gig with both an attempt and an application once, under the attempt's platform", () => {
      submitted("1", 0);
      record("1", at(0));
      record("2", at(5));
      expect(applyTally({ byDay: true }, { db: t.db() })).toEqual([
        { day: "2026-03-02", platform: "greenhouse", status: "submitted", count: 1 },
        { day: "2026-03-02", platform: "linkedin-easy-apply", status: "submitted", count: 1 },
      ]);
      expect(submissionsOnDay(at(0), { db: t.db() })).toBe(2);
    });

    it("counts two submitted attempts at one gig on one day once", () => {
      submitted("1", 0);
      submitted("1", 10, "lever");
      expect(sentOn("2026-03-02")).toBe(1);
      expect(submissionsOnDay(at(0), { db: t.db() })).toBe(1);
    });

    it("leaves out an application whose send date is not known", () => {
      record("1", at(0), { dateKnown: false });
      expect(applyTally({ byDay: true }, { db: t.db() })).toEqual([]);
      expect(submissionsOnDay(at(0), { db: t.db() })).toBe(0);
    });

    it("gives the same number for today as the tally, whatever the mix", () => {
      submitted("1", 0);
      submitted("2", 10, "lever");
      finishApplyAttempt(start("3", 20), { status: "failed" }, { db: t.db(), now: at(21) });
      record("2", at(10));
      record("3", at(30));
      record("4", at(40), { channel: "tracker:linkedin" });
      expect(submissionsOnDay(at(0), { db: t.db() })).toBe(4);
      expect(sentOn("2026-03-02")).toBe(4);
    });
  });

  it("lists attempts newest first, filtered", () => {
    submitted("1", 0);
    finishApplyAttempt(start("1", 10), { status: "failed" }, { db: t.db(), now: at(11) });
    submitted("2", 20, "lever");

    expect(listApplyAttempts({}, { db: t.db() }).map((a) => [a.gigKey, a.status])).toEqual([
      ["src:2", "submitted"],
      ["src:1", "failed"],
      ["src:1", "submitted"],
    ]);
    expect(listApplyAttempts({ gigKey: "src:1" }, { db: t.db() })).toHaveLength(2);
    expect(listApplyAttempts({ platform: "lever" }, { db: t.db() })).toHaveLength(1);
    expect(listApplyAttempts({ status: "failed" }, { db: t.db() })).toHaveLength(1);
    expect(listApplyAttempts({ status: ["failed", "submitted"], sinceIso: at(5) }, { db: t.db() })).toHaveLength(2);
    expect(listApplyAttempts({ limit: 1 }, { db: t.db() })).toHaveLength(1);
  });
});

describe("platformSubmissionTimes", () => {
  function seedGig(id: string) {
    recordScan([{ sourceId: "src", gigs: [{ sourceId: "src", externalId: id, title: "Staff Engineer", company: "Example Robotics", url: `https://example.test/${id}` }] }], {
      db: t.db(),
      now: at(-60),
    });
  }

  it("lists when each submission on the platform happened, oldest first", () => {
    submitted("1", 60);
    submitted("2", 0);
    submitted("3", 30, "lever");
    finishApplyAttempt(start("4", 40), { status: "failed" }, { db: t.db(), now: at(41) });
    expect(platformSubmissionTimes("greenhouse", at(-1), { db: t.db() })).toEqual([at(1), at(61)]);
    expect(platformSubmissionTimes("greenhouse", at(1), { db: t.db() })).toEqual([at(61)]);
  });

  it("counts an interrupted attempt whose queue item turned out to be submitted", () => {
    const item = (id: string) =>
      enqueueApplication({ gigKey: `src:${id}`, platform: "greenhouse", url: `https://example.test/${id}`, role: "Staff Engineer" }, { db: t.db(), now: at(0) }).item.id;
    const sent = item("1");
    const notSent = item("2");
    start("1", 0, "greenhouse", { queueId: sent });
    start("2", 0, "greenhouse", { queueId: notSent });
    markInterruptedAttempts(at(20), 0, { db: t.db() });
    expect(platformSubmissionTimes("greenhouse", at(-1), { db: t.db() })).toEqual([]);

    // The check after the crash finds the application did go through.
    completeApplyItem(sent, { status: "submitted", note: "found on the site" }, { db: t.db(), now: at(25) });
    expect(platformSubmissionTimes("greenhouse", at(-1), { db: t.db() })).toEqual([at(20)]);
  });

  it("counts an application recorded on that platform's channel, once per gig", () => {
    seedGig("1");
    seedGig("2");
    seedGig("3");
    recordApplication({ gigKey: "src:1", channel: "greenhouse", resumeUsed: null, answersUsed: null, confirmation: null, submittedAt: at(10) }, { db: t.db() });
    recordApplication({ gigKey: "src:2", channel: "manual", resumeUsed: null, answersUsed: null, confirmation: null, submittedAt: at(20) }, { db: t.db() });
    // src:3 has both a submitted attempt and its recorded application: one submission, not two.
    submitted("3", 30);
    recordApplication({ gigKey: "src:3", channel: "greenhouse", resumeUsed: null, answersUsed: null, confirmation: null, submittedAt: at(31) }, { db: t.db() });

    expect(platformSubmissionTimes("greenhouse", at(-1), { db: t.db() })).toEqual([at(10), at(31)]);
    expect(platformSubmissionTimes("manual", at(-1), { db: t.db() })).toEqual([at(20)]);
  });
});
