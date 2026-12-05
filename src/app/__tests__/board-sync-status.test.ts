import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { BoardSyncStatus } from "../board-sync-status";

vi.mock("@/lib/config/save", () => ({
  readRawConfig: () => ({
    sources: [
      { id: "ateam", enabled: true },
      { id: "braintrust", enabled: true },
      { id: "fractionaljobs", enabled: true },
      { id: "gofractional", enabled: true },
      { id: "wellfound", enabled: true },
      { id: "linkedin", enabled: false },
    ],
  }),
}));
vi.mock("@/lib/store/tracker-runs", () => ({
  latestTrackerRuns: () => [{
    trackerId: "gofractional",
    last: { outcome: "needs-human" },
    lastOk: {
      ranAt: "2026-12-04T17:00:00.000Z",
      summary: { moved: 2, found: 1, unmatched: 0, unknownLabels: 0 },
    },
  }, {
    trackerId: "ateam",
    last: { outcome: "ok" },
    lastOk: {
      ranAt: "2026-12-05T04:00:00.000Z",
      summary: { moved: 0, found: 2, unmatched: 0, unknownLabels: 1 },
    },
  }],
}));

it("shows the last successful changes alongside a later challenge and identifies mail-only boards", () => {
  const html = renderToStaticMarkup(createElement(BoardSyncStatus));
  expect(html).toMatch(/datetime="2026-12-04T17:00:00.000Z"/i);
  expect(html).toContain("2 moved · 1 newly found");
  expect(html).toContain("Latest attempt needs verification");
  expect(html).toContain("FractionalJobs");
  expect(html).toContain("Status source: application email");
  expect(html).toContain("Wellfound");
  expect(html).toContain("No successful sync yet");
  expect(html).not.toContain("LinkedIn");
});

it("includes the connected snapshot trackers and shows their last import when present", () => {
  const html = renderToStaticMarkup(createElement(BoardSyncStatus));
  const rows = html.split("</li>");
  const ateam = rows.find((row) => row.includes(">A.Team</span>"));
  const braintrust = rows.find((row) => row.includes(">Braintrust</span>"));
  expect(ateam).toMatch(/datetime="2026-12-05T04:00:00\.000Z"/i);
  expect(ateam).toContain("0 moved · 2 newly found");
  expect(braintrust).toContain("No successful sync yet");
});
