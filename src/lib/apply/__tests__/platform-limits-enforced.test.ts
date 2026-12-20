// PANT-3121: learned platform limits are enforced. The lower limit wins
// (a learned value only lowers the owner's setting), a valid hit closes the
// platform until its stated reset and no later, week and month observations
// hold over their own windows, and each refusal is one apply_hold_events row.
import { describe, expect, it } from "vitest";
import { listIssues } from "../../notify/issues.js";
import {
  enqueueApplication,
  finishApplyAttempt,
  getPlatformHold,
  listHoldEvents,
  recordHoldEvent,
  startApplyAttempt,
} from "../../store/index.js";
import { recordPlatformLimitObservation, clearPlatformLimitObservation, type PlatformLimitInput } from "../../store/platform-limits.js";
import { at, useTempDb } from "../../store/__tests__/apply-store-helpers.js";
import type { Config } from "../../types.js";
import { applyOverview } from "../apply-loop.js";
import { reportBrowserApply } from "../browser-report.js";
import { resolvePlatformRateLimit } from "../pacing.js";
import { effectivePlatformLimit, nextApplyItem, platformDayWindow, recordApplyResult, remainingToday } from "../queue.js";

const t = useTempDb("platform-limits-enforced");
const HOUR = 60;
const DAY = 24 * HOUR;
const P = "example-ats";
const LI = "linkedin-easy-apply"; // has a built-in default (35/day, 3 reserve, utc-day)

type Apply = NonNullable<Config["apply"]>;
const cfg = (rateLimits?: Apply["rateLimits"]): Pick<Config, "apply"> => ({ apply: rateLimits ? { rateLimits } : {} });

function learned(value: number, extra: Partial<PlatformLimitInput> = {}, now = at(0)) {
  const r = recordPlatformLimitObservation({
    platform: P, kind: "discovered", value, window: "day", noticeText: `You can apply to ${value} jobs.`, feeder: "agent-record", ...extra,
  }, { db: t.db(), now });
  expect(r.accepted).toBe(true);
  return r.observation;
}

/** A submission recorded on the platform at `minute`, the way a finished attempt is. */
function submitted(platform: string, minute: number, n = 0) {
  const id = startApplyAttempt({ gigKey: `src:${platform}-${minute}-${n}`, platform }, { db: t.db(), now: at(minute) });
  finishApplyAttempt(id, { status: "submitted", confirmation: "Application received" }, { db: t.db(), now: at(minute) });
}

let gigs = 0;
function enqueue(platform = P) {
  gigs += 1;
  return enqueueApplication(
    { gigKey: `src:gig-${gigs}`, platform, url: `https://example.test/jobs/${gigs}`, company: `Example Co ${gigs}`, role: "Staff Engineer" },
    { db: t.db(), now: at(-60) },
  ).item;
}

const claim = (config: Pick<Config, "apply">, minute: number, platform = P) =>
  nextApplyItem({ platform, lane: "lane-1", config, now: at(minute) }, { db: t.db() });

/** A rate-limited browser report with a valid hit (an attempt on the platform started just before). */
function reportHit(minute: number, extra: { resetAt?: string; limit?: number; window?: "day" | "week" | "month" } = {}, reportId = `r-${minute}`) {
  startApplyAttempt({ gigKey: `src:hit-${reportId}`, platform: P }, { db: t.db(), now: at(minute - 5) });
  return reportBrowserApply(
    { reportId, observedAt: at(minute), platform: P, status: "rate-limited", noticeText: "You have reached today's application limit.", ...extra },
    { db: t.db(), now: at(minute) },
  );
}

const closureWarnings = () => listIssues({ open: true }, { db: t.db() }).filter((i) => i.title.startsWith("Closed until"));

describe("effectivePlatformLimit: the lower limit wins", () => {
  it.each([
    ["only config", { perDay: 20 }, null, { hardPerDay: 20, source: "config" }],
    ["only a learned day observation", undefined, 15, { hardPerDay: 15, source: "learned" }],
    ["both, learned lower", { perDay: 20 }, 12, { hardPerDay: 12, source: "learned" }],
    ["both, learned higher", { perDay: 20 }, 40, { hardPerDay: 20, source: "config", learnedHigherIgnored: 40 }],
  ] as const)("%s", (_label, owner, value, expected) => {
    if (value !== null) learned(value);
    const limit = effectivePlatformLimit(P, cfg(owner ? { [P]: owner } : undefined), { db: t.db(), now: at(10) });
    expect(limit).toMatchObject(expected);
    if (expected.source === "learned") expect(limit?.observationId).toBeDefined();
  });

  it("neither: the built-in default for a platform that has one, else null", () => {
    expect(effectivePlatformLimit(LI, cfg(), { db: t.db(), now: at(10) })).toMatchObject({ hardPerDay: 35, effectivePerDay: 32, source: "default" });
    expect(effectivePlatformLimit(P, cfg(), { db: t.db(), now: at(10) })).toBeNull();
  });

  it("with no owner value the default counts: a learned value below it wins, above it the default wins", () => {
    const rec = (value: number) => recordPlatformLimitObservation(
      { platform: LI, kind: "discovered", value, window: "day", noticeText: "limit", feeder: "agent-record" }, { db: t.db(), now: at(0) });
    rec(20);
    expect(effectivePlatformLimit(LI, cfg(), { db: t.db(), now: at(1) })).toMatchObject({ hardPerDay: 20, effectivePerDay: 17, source: "learned" });
    rec(50);
    expect(effectivePlatformLimit(LI, cfg(), { db: t.db(), now: at(2) })).toMatchObject({ hardPerDay: 35, source: "default", learnedHigherIgnored: 50 });
  });

  it("the owner's setting replaces the default even when it is higher than the default", () => {
    expect(effectivePlatformLimit(LI, cfg({ [LI]: { perDay: 60 } }), { db: t.db(), now: at(0) })).toMatchObject({ hardPerDay: 60, source: "config" });
  });

  it("never reads cleared, rejected or expired observations", () => {
    const o = learned(5);
    clearPlatformLimitObservation(o.id, "misread", { db: t.db(), now: at(1) });
    recordPlatformLimitObservation({ platform: P, kind: "discovered", value: 2000, window: "day", noticeText: "x", feeder: "agent-record" }, { db: t.db(), now: at(2) });
    expect(effectivePlatformLimit(P, cfg({ [P]: { perDay: 20 } }), { db: t.db(), now: at(3) })).toMatchObject({ hardPerDay: 20, source: "config" });
    learned(7);
    expect(effectivePlatformLimit(P, cfg({ [P]: { perDay: 20 } }), { db: t.db(), now: at(31 * DAY) })).toMatchObject({ hardPerDay: 20, source: "config" });
  });

  it("rollback: with no valid observations it equals the merged config/default cap", () => {
    for (const [platform, config] of [[P, cfg({ [P]: { perDay: 9, reserveBuffer: 2, resetWindow: "utc-day" } })], [LI, cfg()]] as const) {
      const merged = resolvePlatformRateLimit(platform, config)!;
      expect(effectivePlatformLimit(platform, config, { db: t.db(), now: at(0) })).toMatchObject({
        hardPerDay: merged.perDay, effectivePerDay: merged.effectivePerDay, reserveBuffer: merged.reserveBuffer, resetWindow: merged.resetWindow,
      });
    }
  });

  it("a learned limit is enforced at claim time and the overview reports it", () => {
    learned(2);
    const config = cfg({ [P]: { perDay: 10 } });
    submitted(P, 1);
    submitted(P, 2);
    enqueue();
    expect(claim(config, 3)).toMatchObject({ item: null, reason: "cap-reached", detail: expect.stringContaining("observation") });
    expect(remainingToday(P, config, { db: t.db(), now: at(3) })).toBe(0);
    const overview = applyOverview(config, { db: t.db(), now: at(3) }).platforms.find((p) => p.platform === P)!;
    expect(overview).toMatchObject({ dailyCap: 2, remainingToday: 0, effectiveLimit: { hardPerDay: 2, source: "learned" } });
  });
});

describe("a valid hit closes the platform until its reset", () => {
  it("unclaimable until R, claimable at R, not later; a longer flat hold is shortened", () => {
    enqueue();
    enqueue();
    // An earlier hit without a reset holds the platform a flat day.
    reportHit(0, {}, "flat");
    expect(getPlatformHold(P, { db: t.db(), now: at(1) })).toBe(at(DAY));
    const R = at(6 * HOUR);
    const report = reportHit(30, { resetAt: R });
    expect(report.limitObservation).toMatchObject({ accepted: true });
    expect(getPlatformHold(P, { db: t.db(), now: at(31) })).toBe(R);
    expect(claim(cfg(), 6 * HOUR - 1)).toMatchObject({ item: null, reason: "deferred", availableAt: R });
    expect(claim(cfg(), 6 * HOUR).item).not.toBeNull();
  });

  it("a hit without a valid reset_at keeps the flat one-day hold", () => {
    reportHit(0);
    expect(getPlatformHold(P, { db: t.db(), now: at(1) })).toBe(at(DAY));
    // A reset more than 8 days out is rejected: this hit holds a flat day from its own time.
    reportHit(10, { resetAt: at(10 * DAY) });
    expect(getPlatformHold(P, { db: t.db(), now: at(11) })).toBe(at(10 + DAY));
    expect(closureWarnings()).toHaveLength(0);
  });

  it("a valid hit raises one warning issue naming the observation; the same hit reported again raises no other", () => {
    const R = at(5 * HOUR);
    const first = reportHit(0, { resetAt: R }, "a");
    reportHit(20, { resetAt: R }, "b");
    reportHit(0, { resetAt: R }, "a"); // a replay of the first report
    const warnings = closureWarnings();
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatchObject({ severity: "warning", title: `Closed until ${R} by an observed limit`, context: { observationId: first.limitObservation!.observationId } });
  });

  it("an agent-recorded hit closes the platform at claim time with no hold row", () => {
    enqueue();
    startApplyAttempt({ gigKey: "src:x", platform: P }, { db: t.db(), now: at(0) });
    const R = at(3 * HOUR);
    recordPlatformLimitObservation({ platform: P, kind: "hit", window: "day", resetAt: R, noticeText: "Limit reached.", feeder: "agent-record" }, { db: t.db(), now: at(5) });
    expect(getPlatformHold(P, { db: t.db(), now: at(6) })).toBeNull();
    expect(claim(cfg(), 10)).toMatchObject({ item: null, reason: "deferred", availableAt: R });
    expect(remainingToday(P, cfg({ [P]: { perDay: 5 } }), { db: t.db(), now: at(10) })).toBe(0);
    expect(claim(cfg(), 3 * HOUR).item).not.toBeNull();
  });

  it("an engine rate-limited result holds until the open hit's reset instead of a flat day", () => {
    const item = enqueue();
    const next = claim(cfg(), 0);
    expect(next.item?.id).toBe(item.id);
    const attemptId = startApplyAttempt({ queueId: item.id, gigKey: item.gigKey, platform: P, lane: "lane-1" }, { db: t.db(), now: at(0) });
    const R = at(4 * HOUR);
    recordPlatformLimitObservation({ platform: P, kind: "hit", window: "day", resetAt: R, noticeText: "Limit reached.", feeder: "agent-record" }, { db: t.db(), now: at(5) });
    const result = recordApplyResult(item.id, attemptId, { status: "rate-limited" }, { db: t.db(), now: at(6) });
    expect(result.deferredUntil).toBe(R);
    expect(result.item.notBefore).toBe(R);
    expect(getPlatformHold(P, { db: t.db(), now: at(7) })).toBe(R);
    expect(closureWarnings()).toHaveLength(1);
  });

  it("without an observation an engine rate-limited result keeps the flat day", () => {
    const item = enqueue();
    claim(cfg(), 0);
    const attemptId = startApplyAttempt({ queueId: item.id, gigKey: item.gigKey, platform: P, lane: "lane-1" }, { db: t.db(), now: at(0) });
    expect(recordApplyResult(item.id, attemptId, { status: "rate-limited" }, { db: t.db(), now: at(1) }).deferredUntil).toBe(at(1 + DAY));
  });
});

describe("week and month observations", () => {
  it("a week observation of N blocks claims once N submissions fall in the last 7 days", () => {
    learned(3, { window: "week" });
    submitted(P, -6 * DAY);
    submitted(P, -2 * DAY);
    enqueue();
    enqueue();
    expect(claim(cfg(), 0).item).not.toBeNull();
    // The claimed item is in flight: 2 sent + 1 running reach the week's 3.
    expect(claim(cfg(), 1)).toMatchObject({ item: null, reason: "cap-reached", availableAt: at(-6 * DAY + 7 * DAY) });
    expect(effectivePlatformLimit(P, cfg(), { db: t.db(), now: at(1) })).toMatchObject({ hardPerDay: null, week: { limit: 3, used: 2 } });
  });

  it("with no week observation no weekly limit applies", () => {
    for (let i = 0; i < 6; i += 1) submitted(P, -i * DAY - 60);
    enqueue();
    expect(effectivePlatformLimit(P, cfg(), { db: t.db(), now: at(0) })).toBeNull();
    expect(claim(cfg(), 0).item).not.toBeNull();
  });

  it("a month observation counts the last 30 days", () => {
    learned(2, { window: "month" });
    submitted(P, -29 * DAY);
    submitted(P, -40 * DAY);
    expect(remainingToday(P, cfg(), { db: t.db(), now: at(0) })).toBe(1);
    submitted(P, -1);
    expect(remainingToday(P, cfg(), { db: t.db(), now: at(0) })).toBe(0);
  });
});

describe("apply_hold_events", () => {
  it("each platform refusal writes one row per limit type, platform, gig and window, never duplicates", () => {
    learned(1);
    learned(1, { window: "week" });
    submitted(P, 1);
    enqueue();
    for (let minute = 2; minute < 60; minute += 5) expect(claim(cfg(), minute).reason).toBe("cap-reached");
    const rows = listHoldEvents({ platform: P }, { db: t.db() });
    expect(rows.map((r) => r.limitType).sort()).toEqual(["platform-day", "platform-week"]);
    expect(rows.every((r) => r.reasonCode === "cap-reached" && r.gigKey === null)).toBe(true);
  });

  it("a closure writes one platform-hit row per hold", () => {
    reportHit(0, { resetAt: at(2 * HOUR) });
    enqueue();
    claim(cfg(), 10);
    claim(cfg(), 20);
    expect(listHoldEvents({ limitType: "platform-hit" }, { db: t.db() })).toEqual([
      expect.objectContaining({ platform: P, clock: "platform-reset", reasonCode: "closed-until-reset" }),
    ]);
  });

  it("recordHoldEvent dedupes on the key and listHoldEvents filters by local day", () => {
    const input = { limitType: "platform-day" as const, clock: "utc-day", reasonCode: "cap-reached", platform: P, gigKey: "src:1", windowStart: "w1" };
    expect(recordHoldEvent({ ...input, at: "2026-03-02T23:30:00.000Z" }, { db: t.db() })).toBe(true);
    expect(recordHoldEvent({ ...input, at: "2026-03-02T23:40:00.000Z" }, { db: t.db() })).toBe(false);
    expect(recordHoldEvent({ ...input, gigKey: "src:2", at: "2026-03-03T00:10:00.000Z" }, { db: t.db() })).toBe(true);
    expect(listHoldEvents({ localDay: "2026-03-02" }, { db: t.db() })).toHaveLength(1);
    expect(listHoldEvents({ localDay: "2026-03-02", timezone: "America/Chicago" }, { db: t.db() })).toHaveLength(2);
    expect(listHoldEvents({ localDay: "2026-03-03" }, { db: t.db() })).toHaveLength(1);
  });
});

// Design §10.4, the rows this story owns: one clock per platform limit.
describe("one clock per limit", () => {
  // at(0) is 2026-03-02T09:00Z.
  it.each([
    {
      row: "platform hit: the platform's own reset",
      setup: () => reportHit(0, { resetAt: at(5 * HOUR) }),
      config: cfg(),
      now: 10,
      expected: { reason: "deferred", availableAt: at(5 * HOUR), limitType: "platform-hit", clock: "platform-reset" },
    },
    {
      row: "day budget from config, utc-day: the UTC day",
      setup: () => submitted(P, 1),
      config: cfg({ [P]: { perDay: 1, resetWindow: "utc-day" } }),
      now: 10,
      expected: { reason: "cap-reached", availableAt: "2026-03-03T00:00:00.000Z", limitType: "platform-day", clock: "utc-day" },
    },
    {
      row: "day budget from config, rolling-24h: 24 hours after the freeing submission",
      setup: () => submitted(P, 1),
      config: cfg({ [P]: { perDay: 1 } }),
      now: 10,
      expected: { reason: "cap-reached", availableAt: at(1 + DAY), limitType: "platform-day", clock: "rolling-24h" },
    },
    {
      row: "learned day value with a reset time: the platform's reset time of day",
      setup: () => { learned(1, { resetAt: "2026-03-02T17:00:00.000Z" }); submitted(P, 1); },
      config: cfg({ [P]: { perDay: 10, resetWindow: "utc-day" } }),
      now: 10,
      expected: { reason: "cap-reached", availableAt: "2026-03-02T17:00:00.000Z", limitType: "platform-day", clock: "platform-reset" },
    },
    {
      row: "learned day value without a reset time: the merged window",
      setup: () => { learned(1); submitted(P, 1); },
      config: cfg({ [P]: { perDay: 10, resetWindow: "utc-day" } }),
      now: 10,
      expected: { reason: "cap-reached", availableAt: "2026-03-03T00:00:00.000Z", limitType: "platform-day", clock: "utc-day" },
    },
    {
      row: "week: rolling 7 days",
      setup: () => { learned(1, { window: "week" }); submitted(P, -3 * DAY); },
      config: cfg(),
      now: 10,
      expected: { reason: "cap-reached", availableAt: at(-3 * DAY + 7 * DAY), limitType: "platform-week", clock: "rolling-7d" },
    },
    {
      row: "month: rolling 30 days",
      setup: () => { learned(1, { window: "month" }); submitted(P, -20 * DAY); },
      config: cfg(),
      now: 10,
      expected: { reason: "cap-reached", availableAt: at(-20 * DAY + 30 * DAY), limitType: "platform-month", clock: "rolling-30d" },
    },
  ])("$row", ({ setup, config, now, expected }) => {
    setup();
    enqueue();
    const result = claim(config, now);
    expect(result).toMatchObject({ item: null, reason: expected.reason, availableAt: expected.availableAt });
    expect(listHoldEvents({ platform: P }, { db: t.db() })).toEqual([expect.objectContaining({ limitType: expected.limitType, clock: expected.clock })]);
  });

  it("the platform-reset day window starts at the last reset time of day", () => {
    const limit = { resetWindow: "platform-reset" as const, dayResetAt: "2026-03-05T17:30:00.000Z" };
    expect(platformDayWindow("2026-03-02T18:00:00.000Z", limit)).toMatchObject({ start: "2026-03-02T17:30:00.000Z", nextReset: "2026-03-03T17:30:00.000Z" });
    expect(platformDayWindow("2026-03-02T09:00:00.000Z", limit)).toMatchObject({ start: "2026-03-01T17:30:00.000Z", nextReset: "2026-03-02T17:30:00.000Z" });
  });
});
