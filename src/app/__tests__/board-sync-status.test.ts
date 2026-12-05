import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { BoardSyncStatus } from "../board-sync-status";

vi.mock("@/lib/config/save", () => ({
  readRawConfig: () => ({
    trackerStaleAfterHours: 12,
    sources: [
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
    last: { outcome: "needs-sign-in", error: "Saved session expired." },
    lastOk: {
      ranAt: "2026-12-04T17:00:00.000Z",
      summary: { moved: 2, found: 1, unmatched: 0, unknownLabels: 0 },
    },
  }],
}));

it("shows the last successful changes alongside a later challenge and identifies mail-only boards", () => {
  const html = renderToStaticMarkup(createElement(BoardSyncStatus, {}));
  expect(html).toMatch(/datetime="2026-12-04T17:00:00.000Z"/i);
  expect(html).toContain("2 moved · 1 newly found");
  expect(html).toContain("Latest attempt needs sign-in");
  expect(html).toContain("FractionalJobs");
  expect(html).toContain("Status source: application email");
  expect(html).toContain("Wellfound");
  expect(html).toContain("No successful sync yet");
  expect(html).not.toContain("LinkedIn");
});

it("shows stale boards on Today using the configured threshold and latest attempt", () => {
  const atAge = (hours: number) => renderToStaticMarkup(createElement(BoardSyncStatus, {
    staleOnly: true,
    now: Date.parse("2026-12-04T17:00:00Z") + hours * 3_600_000,
  }));
  expect(atAge(12)).not.toContain("GoFractional");
  expect(atAge(13)).toContain("GoFractional");
  expect(atAge(13)).toContain("Saved session expired.");
  expect(atAge(13)).not.toContain("FractionalJobs");
});
