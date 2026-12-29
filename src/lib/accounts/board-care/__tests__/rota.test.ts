// Board care rota (#661) on invented accounts and a fake clock.
// 2026-12-28 is a Monday.
import { describe, expect, it } from "vitest";
import { careSettings, dueToday, planRota, type RotaAssignment, type StoredAssignment } from "../rota.js";

const ids = (n: number) => Array.from({ length: n }, (_, i) => `board-${String(i + 1).padStart(2, "0")}`);
const at = (iso: string) => new Date(iso);
const monday = at("2026-12-28T12:00:00Z");
const none = new Map<string, StoredAssignment>();

function due(settings: ReturnType<typeof careSettings>, assignments: RotaAssignment[], now: Date, lastChecked = new Map<string, string>()) {
  return dueToday({ now, timeZone: "UTC", settings, assignments, lastChecked });
}

describe("careSettings", () => {
  it("is on by default, Monday to Friday, three a day", () => {
    expect(careSettings(undefined)).toEqual({
      enabled: true, days: ["monday", "tuesday", "wednesday", "thursday", "friday"], dailyMax: 3, sites: {},
    });
    expect(careSettings({ enabled: false }).enabled).toBe(false);
  });
});

describe("planRota", () => {
  it("spreads every account evenly over the care days", () => {
    const rota = planRota({ accountIds: ids(10), settings: careSettings({}), stored: none, now: monday });
    expect(rota.load).toMatchObject({ monday: 2, tuesday: 2, wednesday: 2, thursday: 2, friday: 2, saturday: 0, sunday: 0 });
    expect(rota.assignments.every((a) => a.source === "new")).toBe(true);
    expect(rota.overCapacity).toBe(false);
  });

  it("puts a new account on the lightest day and keeps the others where they were", () => {
    const first = planRota({ accountIds: ids(9), settings: careSettings({}), stored: none, now: monday });
    const stored = new Map(first.assignments.map((a) => [a.accountId, { day: a.day, assignedAt: a.assignedAt }]));
    const later = at("2026-12-30T09:00:00Z");
    const next = planRota({ accountIds: [...ids(9), "board-new"], settings: careSettings({}), stored, now: later });
    expect(next.assignments.find((a) => a.accountId === "board-new")).toEqual({
      accountId: "board-new", day: "friday", source: "new", assignedAt: later.toISOString(),
    });
    for (const a of first.assignments) expect(next.assignments.find((b) => b.accountId === a.accountId)?.day).toBe(a.day);
  });

  it("follows the owner's move and pause, and flags more sites than the days hold", () => {
    const settings = careSettings({ dailyMax: 1, days: ["monday", "tuesday"], sites: { "board-01": { day: "tuesday" }, "board-02": { paused: true } } });
    const rota = planRota({ accountIds: ids(4), settings, stored: none, now: monday });
    expect(rota.paused).toEqual(["board-02"]);
    expect(rota.assignments.map((a) => [a.accountId, a.day, a.source])).toEqual([
      ["board-01", "tuesday", "owner"], ["board-03", "monday", "new"], ["board-04", "monday", "new"],
    ]);
    expect(rota.overCapacity).toBe(true);
  });
});

describe("dueToday", () => {
  const settings = careSettings({ dailyMax: 2 });
  const placedEarlier = "2026-12-01T00:00:00Z";
  const assign = (accountId: string, day: RotaAssignment["day"], assignedAt = placedEarlier): RotaAssignment =>
    ({ accountId, day, source: "stored", assignedAt });

  it("checks today's sites, and nothing on a day off", () => {
    const rota = [assign("a", "monday"), assign("b", "tuesday")];
    const checked = new Map([["b", "2026-12-22T10:00:00Z"]]);
    expect(due(settings, rota, monday, checked).due).toEqual([{ accountId: "a", dueDate: "2026-12-28", missed: false }]);
    const saturday = due(settings, rota, at("2027-01-02T12:00:00Z"));
    expect(saturday).toMatchObject({ careDay: false, due: [], deferred: [] });
  });

  it("catches up a missed day oldest first without going over the daily maximum", () => {
    const rota = [assign("tue-1", "tuesday"), assign("tue-2", "tuesday"), assign("mon-1", "monday"), assign("mon-2", "monday")];
    const tuesday = due(settings, rota, at("2026-12-29T12:00:00Z"));
    expect(tuesday.due).toEqual([
      { accountId: "mon-1", dueDate: "2026-12-28", missed: true },
      { accountId: "mon-2", dueDate: "2026-12-28", missed: true },
    ]);
    expect(tuesday.deferred.map((d) => d.accountId)).toEqual(["tue-1", "tue-2"]);

    // Monday's sites done on Tuesday: Wednesday picks up Tuesday's, still two at most.
    const checked = new Map([["mon-1", "2026-12-29T13:00:00Z"], ["mon-2", "2026-12-29T13:05:00Z"]]);
    const wednesday = due(settings, [...rota, assign("wed-1", "wednesday")], at("2026-12-30T12:00:00Z"), checked);
    expect(wednesday.due.map((d) => d.accountId)).toEqual(["tue-1", "tue-2"]);
    expect(wednesday.deferred.map((d) => d.accountId)).toEqual(["wed-1"]);
  });

  it("counts checks already made today against the daily maximum", () => {
    const rota = [assign("mon-1", "monday"), assign("mon-2", "monday"), assign("mon-3", "monday")];
    const checked = new Map([["mon-1", "2026-12-28T09:00:00Z"], ["mon-2", "2026-12-28T09:10:00Z"]]);
    expect(due(settings, rota, monday, checked)).toMatchObject({ checkedToday: 2, due: [], deferred: [{ accountId: "mon-3" }] });
    const one = new Map([["mon-1", "2026-12-28T09:00:00Z"]]);
    expect(due(settings, rota, monday, one).due.map((d) => d.accountId)).toEqual(["mon-2"]);
  });

  it("runs a site the owner put on a day outside the care days, and only that site", () => {
    const rota = [assign("weekend", "saturday"), assign("mon-1", "monday")];
    const saturday = due(settings, rota, at("2027-01-02T12:00:00Z"), new Map([["weekend", "2026-12-26T10:00:00Z"]]));
    expect(saturday).toMatchObject({ careDay: true, due: [{ accountId: "weekend", dueDate: "2027-01-02", missed: false }], deferred: [] });
  });

  it("owes one check for a week missed entirely", () => {
    const rota = [assign("a", "monday")];
    const checked = new Map([["a", "2026-12-14T10:00:00Z"]]);
    expect(due(settings, rota, at("2026-12-31T12:00:00Z"), checked).due).toEqual([{ accountId: "a", dueDate: "2026-12-28", missed: true }]);
  });

  it("lets a site added after its day this week wait for next week", () => {
    const rota = [assign("late", "monday", "2026-12-30T09:00:00Z")];
    expect(due(settings, rota, at("2026-12-30T12:00:00Z")).due).toEqual([]);
    expect(due(settings, rota, at("2027-01-04T12:00:00Z")).due).toEqual([{ accountId: "late", dueDate: "2027-01-04", missed: false }]);
  });

  it("skips a date the owner skipped", () => {
    const skipping = careSettings({ sites: { a: { skip: ["2026-12-28"] } } });
    expect(due(skipping, [assign("a", "monday")], monday).due).toEqual([]);
  });

  it("dates checks in the owner's time zone", () => {
    // 03:00 UTC on Tuesday is still Monday evening in New York.
    const r = dueToday({ now: at("2026-12-29T03:00:00Z"), timeZone: "America/New_York", settings, assignments: [assign("a", "monday")], lastChecked: new Map() });
    expect(r).toMatchObject({ today: "2026-12-28", weekday: "monday", due: [{ accountId: "a", missed: false }] });
  });
});
