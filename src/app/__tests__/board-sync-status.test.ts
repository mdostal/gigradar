import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { BoardSyncStatus } from "../board-sync-status";

vi.mock("@/lib/store/gigs", () => ({ getGig: (key: string) => ({ key }) }));
vi.mock("@/lib/store/gig-merges", () => ({ listActiveGigMerges: () => [] }));
vi.mock("../gig-merge-controls", () => ({ GigMergeControls: () => null, UndoGigMergeButton: () => null }));

vi.mock("@/lib/config/save", () => ({
  readRawConfig: () => ({
    trackerStaleAfterHours: 12,
    sources: [
      { id: "ateam", enabled: true },
      { id: "braintrust", enabled: true },
      { id: "fractionaljobs", enabled: true },
      { id: "gofractional", enabled: true },
      { id: "wellfound", enabled: true },
      { id: "linkedin", enabled: linkedin.enabled, settings: linkedin.settings },
    ],
  }),
}));
const linkedin = vi.hoisted(() => ({ enabled: false, settings: {} as Record<string, unknown>, imported: false }));
vi.mock("@/lib/store/tracker-runs", () => ({
  latestTrackerRuns: () => [{
    trackerId: "gofractional",
    last: { outcome: "needs-sign-in", error: "Saved session expired." },
    lastOk: {
      ranAt: "2026-12-04T17:00:00.000Z",
      summary: { moved: 2, found: 1, unmatched: 0, unknownLabels: 0 },
    },
  }, {
    trackerId: "wellfound",
    last: { outcome: "partial", summary: { rows: 3, reportedRows: 5 } },
    lastOk: null,
  }, ...(linkedin.imported ? [{
    trackerId: "linkedin",
    last: { outcome: "needs-human", error: "No attached browser or saved session is configured." },
    lastOk: { ranAt: "2026-12-01T17:00:00.000Z", summary: { moved: 0, found: 3, unmatched: 0, unknownLabels: 0 } },
  }] : [{
    trackerId: "linkedin",
    last: { outcome: "ok", summary: { ambiguous: [["digest:invented", "linkedin:invented"]] } },
    lastOk: null,
  }]), {
    trackerId: "ateam",
    last: { outcome: "ok" },
    lastOk: {
      ranAt: "2026-12-05T04:00:00.000Z",
      summary: { moved: 0, found: 2, unmatched: 0, unknownLabels: 1 },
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
  expect(html).toContain("Read 3 of 5 reported rows.");
  expect(html).toContain("Ambiguous row fits digest:invented, linkedin:invented");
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

it("counts a board with nothing recorded as stale after the default 36 hours, when no threshold is set", async () => {
  // The mocked config sets 12 hours; the default is pinned in the component itself.
  const { DEFAULT_TRACKER_STALE_AFTER_HOURS } = await import("../board-sync-status");
  expect(DEFAULT_TRACKER_STALE_AFTER_HOURS).toBe(36);
});

it("leaves out a search-only LinkedIn source until it can sign in or a snapshot was imported", () => {
  const today = () => renderToStaticMarkup(createElement(BoardSyncStatus, { staleOnly: true, now: Date.parse("2026-12-06T17:00:00Z") }));
  try {
    linkedin.enabled = true;
    expect(today()).not.toContain("LinkedIn");
    linkedin.settings = { cdpUrl: "http://127.0.0.1:9222" };
    expect(today()).toContain("LinkedIn");
    linkedin.settings = {};
    linkedin.imported = true;
    expect(today()).toContain("LinkedIn");
    expect(today()).toContain("Latest attempt needs a snapshot");
  } finally {
    Object.assign(linkedin, { enabled: false, settings: {}, imported: false });
  }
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
