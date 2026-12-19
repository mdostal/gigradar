import { describe, expect, it } from "vitest";
import { formatInZone, isValidTimeZone, toInstant, utcToZonedTime, zonedTimeToUtc } from "../zoned-time.js";

describe("zoned time", () => {
  it("knows IANA zone names and rejects anything else", () => {
    expect(isValidTimeZone("America/Chicago")).toBe(true);
    expect(isValidTimeZone("UTC")).toBe(true);
    expect(isValidTimeZone("Central Standard Time")).toBe(false);
    expect(isValidTimeZone("")).toBe(false);
  });

  it("turns wall-clock time in a zone into the UTC instant, on both sides of daylight saving", () => {
    expect(zonedTimeToUtc("2026-12-10T09:30", "America/Chicago")).toBe("2026-12-10T15:30:00.000Z");
    expect(zonedTimeToUtc("2026-07-10T09:30", "America/Chicago")).toBe("2026-07-10T14:30:00.000Z");
    expect(zonedTimeToUtc("2026-07-10T09:30", "Europe/Berlin")).toBe("2026-07-10T07:30:00.000Z");
    expect(zonedTimeToUtc("2026-07-10T09:30:15", "Asia/Kolkata")).toBe("2026-07-10T04:00:15.000Z");
  });

  it("resolves a time skipped by the spring change to one hour later", () => {
    // 2026-03-08 02:30 does not exist in Chicago; calendars show it as 03:30 CDT.
    expect(zonedTimeToUtc("2026-03-08T02:30", "America/Chicago")).toBe("2026-03-08T08:30:00.000Z");
  });

  it("round-trips an instant through a zone", () => {
    expect(utcToZonedTime("2026-12-10T15:30:00.000Z", "America/Chicago")).toBe("2026-12-10T09:30");
    expect(utcToZonedTime(zonedTimeToUtc("2026-10-25T01:15", "Europe/London"), "Europe/London")).toBe("2026-10-25T01:15");
  });

  it("rejects a malformed time, an impossible date and an unknown zone", () => {
    expect(() => zonedTimeToUtc("tomorrow at ten", "UTC")).toThrow(/not a local date and time/);
    expect(() => zonedTimeToUtc("2026-02-30T10:00", "UTC")).toThrow(/not a real date/);
    expect(() => zonedTimeToUtc("2026-02-10T10:00", "Mars/Olympus")).toThrow(/Unknown time zone/);
  });

  it("reads a time with an offset as it is, and one without as wall-clock time in the zone", () => {
    expect(toInstant("2026-12-10T09:30:00-06:00", "Europe/Berlin")).toBe("2026-12-10T15:30:00.000Z");
    expect(toInstant("2026-12-10T15:30:00Z", "Europe/Berlin")).toBe("2026-12-10T15:30:00.000Z");
    expect(toInstant("2026-12-10T09:30", "America/Chicago")).toBe("2026-12-10T15:30:00.000Z");
  });

  it("shows an instant in the zone it was scheduled in", () => {
    expect(formatInZone("2026-12-10T15:30:00.000Z", "America/Chicago")).toBe("Thu, Dec 10, 2026, 9:30 AM CST");
  });
});
