import { expect, it } from "vitest";
import { lastSevenDays, platformLevelChartModel } from "../platform-level-chart.js";

const options = { groupBy: "applied-on", range: lastSevenDays("2026-03-09"), timeZone: "America/Chicago" } as const;
const row = (platform: string[], submittedAt = "2026-03-08T12:00Z") => ({
  submittedAt, dateKnown: true, dimensions: { platform },
});

it("counts each distinct platform once and keeps the largest Unknown separate from Other", () => {
  const chart = platformLevelChartModel({ ...options, rows: [
    row(["Other", "Lever", "Lever"]), row([]), row(["Unknown"]), row([" "]),
  ] });
  expect(chart.totalApplications).toBe(4);
  expect(chart.multiTagNote).toContain("once on each");
  expect(chart.rows).toEqual([["Lever", 1], ["Other", 1], ["Unknown", 3]].map(([label, total]) => ({
    key: String(label).toLowerCase(), label, total, segments: [{ levelId: null, count: total }],
  })));
});

it("uses local calendar boundaries across spring forward and excludes undated applications", () => {
  const rows = ["2026-03-03T05:59Z", "2026-03-03T06:00Z", "2026-03-10T04:59Z", "2026-03-10T05:00Z"]
    .map(at => row(["Lever"], at));
  rows.push({ ...row([]), dateKnown: false });
  expect(platformLevelChartModel({ ...options, rows }).totalApplications).toBe(2);
  expect(platformLevelChartModel({ ...options, rows, day: "2026-03-09" }).totalApplications).toBe(1);
});
