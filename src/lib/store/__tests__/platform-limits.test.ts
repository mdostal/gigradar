// PANT-3120: the platform limit ledger. Bounds, rejected rows kept as
// evidence with a warning issue, expiry, clearing, browser-only feeders.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { listIssues } from "../../notify/issues.js";
import { startApplyAttempt } from "../apply-attempts.js";
import {
  clearPlatformLimitObservation,
  latestValidObservation,
  listPlatformLimitObservations,
  platformLimitsByPlatform,
  recordPlatformLimitObservation,
  type PlatformLimitInput,
} from "../platform-limits.js";
import { at, useTempDb } from "./apply-store-helpers.js";

const t = useTempDb("platform-limits");
const DAY = 24 * 60;
const P = "example-ats";

function discovered(extra: Partial<PlatformLimitInput> = {}): PlatformLimitInput {
  return { platform: P, kind: "discovered", value: 25, window: "day", noticeText: "You can apply to 25 jobs a day.", feeder: "agent-record", ...extra };
}

function record(extra: Partial<PlatformLimitInput> = {}, now = at(0)) {
  return recordPlatformLimitObservation(discovered(extra), { db: t.db(), now });
}

const warnings = () => listIssues({ open: true }, { db: t.db() })
  .filter((i) => i.title === "Platform limit observation rejected");

describe("recordPlatformLimitObservation", () => {
  it("stores a discovered limit in bounds as valid, the notice only as thirdPartyText", () => {
    const r = record({ resetAt: at(60) });
    expect(r).toMatchObject({ accepted: true, observation: {
      platform: P, value: 25, window: "day", kind: "discovered", foundAt: at(0), resetAt: at(60),
      feeder: "agent-record", status: "valid", effectiveStatus: "valid",
      thirdPartyText: { source: "platform notice", text: "You can apply to 25 jobs a day." },
    } });
    expect(Object.keys(r.observation)).not.toContain("noticeText");
    expect(warnings()).toHaveLength(0);
  });

  it.each([
    ["value 0", { value: 0 }, /outside 1 to 1000/],
    ["value 1001", { value: 1001 }, /outside 1 to 1000/],
    ["a non-integer", { value: 2.5 }, /not a whole number/],
    ["a reset before found", { resetAt: at(-1) }, /not after/],
    ["a reset at found", { resetAt: at(0) }, /not after/],
    ["a reset more than 8 days later", { resetAt: at(8 * DAY + 1) }, /more than 8 days/],
  ])("%s is stored rejected and raises one warning issue", (_label, extra, reason) => {
    const r = record(extra);
    expect(r.accepted).toBe(false);
    expect(r.rejectReason).toMatch(reason);
    const rows = listPlatformLimitObservations({ includeInactive: true }, { db: t.db(), now: at(1) });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ status: "rejected", effectiveStatus: "rejected", statusReason: r.rejectReason, statusChangedAt: at(0) });
    expect(warnings()).toEqual([expect.objectContaining({ severity: "warning", source: `platform-limit:${P}` })]);
    // Rejected rows are evidence, never in force.
    expect(listPlatformLimitObservations({}, { db: t.db(), now: at(1) })).toEqual([]);
  });

  it("accepts the bounds themselves: 1, 1000 and a reset exactly 8 days later", () => {
    expect(record({ value: 1 }).accepted).toBe(true);
    expect(record({ value: 1000, resetAt: at(8 * DAY) }).accepted).toBe(true);
  });

  it("a hit needs an apply attempt on the platform that started in the hour before", () => {
    const hit = (now: string, platform = P) => recordPlatformLimitObservation(
      { platform, kind: "hit", window: "day", noticeText: "Daily limit reached.", feeder: "browser-report" }, { db: t.db(), now });
    expect(hit(at(0))).toMatchObject({ accepted: false, rejectReason: expect.stringMatching(/apply attempt/) });

    startApplyAttempt({ gigKey: "example:1", platform: "other-ats" }, { db: t.db(), now: at(10) });
    expect(hit(at(20)).accepted).toBe(false);

    startApplyAttempt({ gigKey: "example:1", platform: P }, { db: t.db(), now: at(100) });
    expect(hit(at(161)).accepted).toBe(false); // the attempt is more than an hour old
    const ok = hit(at(130));
    expect(ok).toMatchObject({ accepted: true, observation: { kind: "hit", value: null, status: "valid" } });
  });

  it("refuses blank notice text and keeps at most 1000 characters", () => {
    expect(() => record({ noticeText: "   " })).toThrow("notice text is required to record a limit");
    const long = record({ noticeText: `  ${"x".repeat(1500)}  ` });
    expect(long.observation.thirdPartyText.text).toHaveLength(1000);
  });

  it("refuses any feeder but the two browser lanes", () => {
    expect(() => record({ feeder: "scan" as never })).toThrow(/browser lane/);
  });
});

describe("expiry, clearing and reads", () => {
  it("a discovered observation older than 30 days lists as expired", () => {
    const { observation } = record();
    const later = (now: string) => listPlatformLimitObservations({ includeInactive: true }, { db: t.db(), now })[0]!.effectiveStatus;
    expect(later(at(30 * DAY - 1))).toBe("valid");
    expect(later(at(30 * DAY))).toBe("expired");
    expect(listPlatformLimitObservations({}, { db: t.db(), now: at(30 * DAY) })).toEqual([]);
    expect(latestValidObservation(P, "discovered", "day", at(30 * DAY), { db: t.db() })).toBeUndefined();
    expect(latestValidObservation(P, "discovered", "day", at(1), { db: t.db() })?.id).toBe(observation.id);
  });

  it("a hit past its reset lists as expired", () => {
    startApplyAttempt({ gigKey: "example:1", platform: P }, { db: t.db(), now: at(0) });
    recordPlatformLimitObservation({
      platform: P, kind: "hit", value: 10, window: "day", noticeText: "Limit reached until tomorrow.",
      feeder: "browser-report", resetAt: at(120),
    }, { db: t.db(), now: at(5) });
    const status = (now: string) => listPlatformLimitObservations({ includeInactive: true }, { db: t.db(), now })[0]!.effectiveStatus;
    expect(status(at(119))).toBe("valid");
    expect(status(at(120))).toBe("expired");
  });

  it("clearing sets status cleared with the reason and time and keeps the row", () => {
    const { observation } = record();
    const cleared = clearPlatformLimitObservation(observation.id, "Misread an upsell banner.", { db: t.db(), now: at(30) });
    expect(cleared).toMatchObject({ id: observation.id, status: "cleared", effectiveStatus: "cleared", statusReason: "Misread an upsell banner.", statusChangedAt: at(30) });
    expect(listPlatformLimitObservations({ includeInactive: true }, { db: t.db(), now: at(31) })).toHaveLength(1);
    expect(listPlatformLimitObservations({}, { db: t.db(), now: at(31) })).toEqual([]);
    expect(() => clearPlatformLimitObservation(999, "x", { db: t.db() })).toThrow(/No platform limit observation/);
    expect(() => clearPlatformLimitObservation(observation.id, " ", { db: t.db() })).toThrow(/reason/);
  });

  it("platformLimitsByPlatform keeps the newest valid row per window and the newest hit", () => {
    record({ value: 20 }, at(0));
    const newer = record({ value: 25 }, at(10));
    const week = record({ value: 100, window: "week" }, at(5));
    record({ value: 0 }, at(20)); // rejected: never shown
    const limits = platformLimitsByPlatform({ db: t.db(), now: at(30) }).get(P)!;
    expect(limits.day).toMatchObject({ observationId: newer.observation.id, value: 25, kind: "discovered" });
    expect(limits.week).toMatchObject({ observationId: week.observation.id, value: 100 });
    expect(limits.month).toBeUndefined();
    expect(limits.hit).toBeUndefined();
  });
});

describe("browser lanes only", () => {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..");
  function filesUnder(dir: string): string[] {
    return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) return e.name === "__tests__" ? [] : filesUnder(p);
      return /\.(ts|js|mjs)$/.test(e.name) ? [p] : [];
    });
  }

  it("no code in the runner, the scheduler or the sources records a limit observation", () => {
    const files = [
      path.join(root, "src/lib/apply/runner.ts"),
      ...filesUnder(path.join(root, "src/scheduler")),
      ...filesUnder(path.join(root, "src/lib/sources")),
    ];
    expect(files.length).toBeGreaterThan(10);
    const offenders = files.filter((f) => /recordPlatformLimitObservation|platform-limits\.js/.test(fs.readFileSync(f, "utf8")));
    expect(offenders).toEqual([]);
  });
});
