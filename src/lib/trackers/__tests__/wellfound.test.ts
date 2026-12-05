// Wellfound's tracker, ported from the hand-wired reconciler's suite
// (#289). Same shape as gofractional.test.ts, plus this board's two pages
// and the job listing id in each row's href. Invented data throughout.
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SourceConfig } from "../../types.js";

const withBrowserSessionMock = vi.fn();
vi.mock("../../auth/browser-session.js", () => ({
  withBrowserSession: (...args: unknown[]) => withBrowserSessionMock(...args),
}));

import { listApplicationDue } from "../../store/application-due.js";
import { getGig, listGigs } from "../../store/index.js";
import { reconcileTrackerRows } from "../reconcile.js";
import { jobIdFromApplicationHref, jobIdFromListingUrl, wellfoundTracker } from "../wellfound.js";
import { historyOf, seedApplication, seedGig, stageOf, useTrackerDb } from "./tracker-test-helpers.js";

useTrackerDb();

type Scraped = { company: string; title: string; statusLabel: string; updatedText: string; deadlineText?: string; href: string };
interface SessionOptions { sourceId: string; allowedOrigins: string[]; url: string }

function stubTwoPages(ongoing: Scraped[], archived: Scraped[]) {
  const captured: SessionOptions[] = [];
  withBrowserSessionMock.mockImplementation(async (options: SessionOptions) => {
    captured.push(options);
    // What the page-side extractor returns: the href as an absolute URL.
    return (options.url.endsWith("/archived") ? archived : ongoing).map(({ statusLabel, href, ...rest }) => ({ ...rest, stageLabel: statusLabel, applicationUrl: `https://wellfound.com${href}` }));
  });
  return () => captured;
}

const cfg: SourceConfig = { id: "wellfound", enabled: true, settings: { sessionStatePath: "/fake/wellfound.json" } };
const sync = async () => reconcileTrackerRows(wellfoundTracker, await wellfoundTracker.fetchApplications!(cfg));
const seed = (externalId: string, title: string) => seedGig({ sourceId: "wellfound", externalId, title, url: `https://wellfound.com/jobs/${externalId}` });

beforeEach(() => {
  withBrowserSessionMock.mockReset();
});

describe("wellfound ids", () => {
  it("reads the job listing id from an application href and from a listing URL", () => {
    expect(jobIdFromApplicationHref("/jobs/applications/700100200-4100200")).toBe("4100200");
    expect(jobIdFromApplicationHref("/jobs/applications/archived/700100201-4100201")).toBe("4100201");
    expect(jobIdFromApplicationHref("/jobs/applications/archived")).toBeUndefined();
    expect(jobIdFromListingUrl("https://wellfound.com/jobs/4100200-founding-cto")).toBe("4100200");
    expect(jobIdFromListingUrl("https://example.com/jobs/4100200-founding-cto")).toBeUndefined();
  });
});

describe("wellfoundTracker", () => {
  it("matches a row to the scanned gig by job listing id, whatever the titles say", async () => {
    const key = seed("4100200-founding-cto", "Founding CTO (Remote)");
    stubTwoPages([{ company: "Acme Robotics", title: "Founding Chief Technology Officer", statusLabel: "Pending", updatedText: "Nov 26", href: "/jobs/applications/700100200-4100200" }], []);

    const result = await sync();

    expect(result.found).toEqual([{ gigKey: key, title: "Founding CTO (Remote)", company: "Acme Robotics", stage: "applied", gigCreated: false }]);
    expect(getGig(key)?.status).toBe("applied");
    expect(listGigs()).toHaveLength(1);
  });

  // The bug #289 names: the old reconciler only looked at gigs whose
  // sourceId was "wellfound", so this application was backfilled as a
  // second gig.
  it("matches an application recorded under another source id instead of backfilling a duplicate", async () => {
    const key = seedGig({ sourceId: "mail-digest", externalId: "d-17", title: "Founding CTO", company: "Acme Robotics", url: "https://wellfound.com/jobs/4100200-founding-cto?utm_source=digest" });
    seedApplication(key, "manual");
    stubTwoPages([], [{ company: "Acme Robotics", title: "Founding CTO", statusLabel: "Expired", updatedText: "Oct 2", href: "/jobs/applications/archived/700100200-4100200" }]);

    const result = await sync();

    expect(result.moved.map((m) => [m.gigKey, m.from, m.to])).toEqual([[key, "applied", "expired"]]);
    expect(result.found).toEqual([]);
    expect(listGigs()).toHaveLength(1);
    expect(getGig(key)).toMatchObject({ status: "archived", outcomeReason: "withdrawn" });
  });

  it("matches by company and title when the gig's URL is not on Wellfound", async () => {
    const key = seedGig({ sourceId: "import", externalId: "i-3", title: "VP Engineering", company: "Lakeshore Analytics, Inc.", url: "https://careers.example.org/openings/77" });
    seedApplication(key, "manual");
    stubTwoPages([{ company: "Lakeshore Analytics", title: "VP Engineering", statusLabel: "Rejected", updatedText: "", href: "/jobs/applications/700100300-4100300" }], []);
    await sync();
    expect(stageOf(key)).toBe("rejected");
    expect(listGigs()).toHaveLength(1);
  });

  it("merges both pages and reads each with the wellfound.com-only allowlist", async () => {
    const a = seed("4100201-staff-engineer", "Staff Engineer");
    const b = seed("4100202-data-lead", "Data Lead");
    const captured = stubTwoPages(
      [{ company: "Acme", title: "Staff Engineer", statusLabel: "Pending", updatedText: "", href: "/jobs/applications/1-4100201" }],
      [{ company: "Acme", title: "Data Lead", statusLabel: "Expired", updatedText: "", href: "/jobs/applications/archived/2-4100202" }],
    );

    await sync();

    expect([stageOf(a), stageOf(b)]).toEqual(["applied", "expired"]);
    expect(captured().map((o) => o.url).sort()).toEqual(["https://wellfound.com/jobs/applications", "https://wellfound.com/jobs/applications/archived"]);
    for (const o of captured()) expect(o).toMatchObject({ sourceId: "wellfound", allowedOrigins: ["wellfound.com"] });
  });

  it("creates a gig keyed by the job listing id for a row nothing matches, once", async () => {
    stubTwoPages([{ company: "Harbor Labs", title: "Head of Platform", statusLabel: "Pending", updatedText: "", href: "/jobs/applications/700100400-4100400" }], []);

    const first = await sync();
    expect(first.found).toEqual([{ gigKey: "wellfound:4100400", title: "Head of Platform", company: "Harbor Labs", stage: "applied", gigCreated: true }]);
    expect(getGig("wellfound:4100400")?.url).toBe("https://wellfound.com/jobs/applications/700100400-4100400");

    expect((await sync()).current.map((c) => c.gigKey)).toEqual(["wellfound:4100400"]);
    expect(listGigs()).toHaveLength(1);
  });

  it("still finds a gig the old reconciler backfilled under the application href", async () => {
    const legacy = seedGig({ sourceId: "wellfound", externalId: "jobs/applications/700100500-4100500", title: "Fractional CTO", url: "https://wellfound.com/jobs/applications/700100500-4100500" });
    stubTwoPages([{ company: "Acme", title: "Fractional CTO", statusLabel: "Pending", updatedText: "", href: "/jobs/applications/700100500-4100500" }], []);
    expect((await sync()).found.map((f) => [f.gigKey, f.gigCreated])).toEqual([[legacy, false]]);
    expect(listGigs()).toHaveLength(1);
  });

  it("reports an unknown label and a row with no title", async () => {
    const key = seed("4100600-cto", "CTO");
    stubTwoPages([
      { company: "Acme", title: "CTO", statusLabel: "Under Consideration", updatedText: "", href: "/jobs/applications/1-4100600" },
      { company: "Acme", title: "", statusLabel: "Pending", updatedText: "", href: "/jobs/applications/2-4100601" },
    ], []);
    const result = await sync();
    expect(result.unknownLabels.map((u) => u.label)).toEqual(["Under Consideration"]);
    expect(result.unmatched.map((u) => u.reason)).toEqual(["no-title"]);
    expect(historyOf(key).at(-1)).toEqual(["event", "label: Under Consideration"]);
  });

  // Ported from the hand-wired reconciler's suite (PANT-1892, PANT-1895).
  it("records a labelled deadline on the matched application with tracker evidence", async () => {
    const key = seedGig({ sourceId: "wellfound", externalId: "1-a", title: "Platform Lead", company: "Example Studio", url: "https://wellfound.com/jobs/1-a" });
    seedApplication(key, "manual");
    stubTwoPages([{
      company: "Example Studio", title: "Platform Lead", statusLabel: "Pending", updatedText: "1 day",
      deadlineText: "Assessment deadline: 2027-02-11T11:00-05:00", href: "/jobs/applications/1-a",
    }], []);

    await sync();

    expect(listApplicationDue()).toMatchObject([{
      gigKey: key, kind: "assessment", at: "2027-02-11T16:00:00.000Z", source: "tracker", evidence: "wellfound.com", briefing: { deadline: "2027-02-11T16:00:00.000Z" },
    }]);
    expect(listGigs()).toHaveLength(1);
  });

  // The old reconciler left a row with an unknown label unplaced; the
  // shared one records it as an application found on the board, so the
  // briefing now hangs off that application.
  it("briefs a recorded interview nothing matched using only the board row, once", async () => {
    stubTwoPages([{
      company: "Example Studio", title: "Platform Lead", statusLabel: "One-way video interview", updatedText: "1 hour ago",
      deadlineText: "HireVue. One attempt. Deadline: 2027-02-11T11:00-05:00.", href: "/jobs/applications/1-a?token=fictional",
    }], []);

    const first = await sync();
    await sync();

    expect(first.unknownLabels.map((u) => u.label)).toEqual(["One-way video interview"]);
    const items = listApplicationDue();
    expect(items).toMatchObject([{
      gigKey: first.found[0]!.gigKey, title: "Platform Lead", kind: "assessment", at: "2027-02-11T16:00:00.000Z", source: "tracker",
      briefing: { platform: "HireVue", format: "One-way recorded interview", attemptLimit: 1, minutes: null },
    }]);
    expect(items).toHaveLength(1);
    expect(JSON.stringify(items)).not.toContain("fictional");
  });

  it("throws a specific error before opening a browser when settings.sessionStatePath is missing", async () => {
    await expect(wellfoundTracker.fetchApplications!({ id: "wellfound", enabled: true, settings: {} })).rejects.toThrow(/missing settings\.sessionStatePath/);
    expect(withBrowserSessionMock).not.toHaveBeenCalled();
  });
});
