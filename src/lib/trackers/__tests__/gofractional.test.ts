// GoFractional's tracker, ported from the hand-wired reconciler's suite
// (#289): withBrowserSession is mocked, the store is a real temp SQLite db,
// and each case goes through the tracker's fetch and the shared
// reconciler, as `reconcile_statuses` does. Invented data throughout.
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SourceConfig } from "../../types.js";

const withBrowserSessionMock = vi.fn();
vi.mock("../../auth/browser-session.js", () => ({
  withBrowserSession: (...args: unknown[]) => withBrowserSessionMock(...args),
}));

import { listApplicationDue } from "../../store/application-due.js";
import { getGig, listGigs } from "../../store/index.js";
import { gofractionalTracker } from "../gofractional.js";
import { reconcileTrackerRows } from "../reconcile.js";
import { historyOf, seedGig, stageOf, useTrackerDb } from "./tracker-test-helpers.js";

useTrackerDb();

type Scraped = { company: string; title: string; statusLabel: string; updatedText: string; deadlineText?: string; assessmentDomains?: string[] };
interface SessionOptions { sourceId: string; allowedOrigins: string[]; url: string; attended: boolean }

function stub(rows: Scraped[]) {
  let captured: SessionOptions | undefined;
  withBrowserSessionMock.mockImplementation(async (options: SessionOptions) => {
    captured = options;
    return rows.map(({ statusLabel, ...row }) => ({ ...row, stageLabel: statusLabel }));
  });
  return () => captured;
}

const cfg: SourceConfig = { id: "gofractional", enabled: true, settings: { sessionStatePath: "/fake/gf.json" } };
const sync = async () => reconcileTrackerRows(gofractionalTracker, await gofractionalTracker.fetchApplications!(cfg));
const seed = (externalId: string, title: string) => seedGig({ sourceId: "gofractional", externalId, title, url: `https://www.gofractional.com/job/${externalId}` });

beforeEach(() => {
  withBrowserSessionMock.mockReset();
});

describe("gofractionalTracker", () => {
  it("names the assessment platform from the row's link host and keeps the reply deadline", async () => {
    const key = seed("platform-lead-example", "Platform Lead");
    stub([{
      company: "Example Studio", title: "Platform Lead", statusLabel: "Applied", updatedText: "1 day ago",
      deadlineText: "Coding test. Reply by 2027-02-11T11:00-05:00", assessmentDomains: ["app.codesignal.com"],
    }]);

    await sync();
    await sync();

    const items = listApplicationDue();
    expect(items.map((i) => [i.gigKey, i.kind, i.at, i.evidence]).sort()).toEqual([
      [key, "assessment", null, "app.gofractional.com"],
      [key, "reply", "2027-02-11T16:00:00.000Z", "https://app.gofractional.com/work"],
    ]);
    expect(items.find((i) => i.kind === "assessment")?.briefing).toMatchObject({ platform: "CodeSignal", format: "Coding assessment" });
  });

  it("records a tracked gig as applied when the board shows 'Applied'", async () => {
    const key = seed("fractional-cto-acme", "Fractional CTO");
    stub([{ company: "Acme", title: "Fractional CTO", statusLabel: "Applied", updatedText: "2 days ago" }]);

    const result = await sync();

    expect(result.found).toEqual([{ gigKey: key, title: "Fractional CTO", company: "Acme", stage: "applied", gigCreated: false }]);
    expect(getGig(key)?.status).toBe("applied");
    expect(historyOf(key)).toEqual([[null, "applied", "tracker"]]);
  });

  it("maps 'Passed' to rejected, with the board's own label as the note", async () => {
    const key = seed("staff-eng-northwind", "Staff Backend Engineer");
    stub([{ company: "Northwind", title: "Staff Backend Engineer", statusLabel: "Passed", updatedText: "1 month ago" }]);

    await sync();

    expect(stageOf(key)).toBe("rejected");
    expect(getGig(key)).toMatchObject({ status: "archived", outcomeReason: "rejected", outcomeNote: "Passed (https://app.gofractional.com/work)" });
  });

  it("maps 'Withdrawn' to the withdrawn stage and 'Shortlisted' to screen", async () => {
    const a = seed("a", "Platform Lead");
    const b = seed("b", "Data Lead");
    stub([
      { company: "Acme", title: "Platform Lead", statusLabel: "Withdrawn", updatedText: "" },
      { company: "Acme", title: "Data Lead", statusLabel: "Shortlisted", updatedText: "" },
    ]);
    await sync();
    expect([stageOf(a), stageOf(b)]).toEqual(["withdrawn", "screen"]);
    expect(getGig(b)?.status).toBe("interview");
  });

  it("reports an application already at the board's stage as current and writes nothing", async () => {
    const key = seed("fractional-cto-acme", "Fractional CTO");
    stub([{ company: "Acme", title: "Fractional CTO", statusLabel: "Under Review", updatedText: "" }]);
    await sync();
    const again = await sync();
    expect(again.current).toEqual([{ gigKey: key, title: "Fractional CTO", stage: "applied" }]);
    expect(again.moved).toEqual([]);
    expect(historyOf(key)).toHaveLength(1);
  });

  it("creates a gig for a row with no stored gig, and does not create it twice", async () => {
    stub([{ company: "Lakeshore Analytics", title: "Head of Platform", statusLabel: "Passed", updatedText: "" }]);

    const first = await sync();
    const key = "gofractional:applied-lakeshore-analytics-head-of-platform";
    expect(first.found).toEqual([{ gigKey: key, title: "Head of Platform", company: "Lakeshore Analytics", stage: "rejected", gigCreated: true }]);
    expect(getGig(key)).toMatchObject({ url: "https://app.gofractional.com/work", status: "archived", outcomeReason: "rejected" });

    const second = await sync();
    expect(second.found).toEqual([]);
    expect(listGigs()).toHaveLength(1);
  });

  it("matches titles tolerant of case, punctuation and spacing", async () => {
    const key = seed("fractional-cto-acme", "Fractional CTO / Head of Engineering");
    stub([{ company: "Acme", title: "fractional cto   head of engineering", statusLabel: "Applied", updatedText: "" }]);
    expect((await sync()).found.map((f) => f.gigKey)).toEqual([key]);
  });

  it("reports a row with no title, an ambiguous title and an unknown label, guessing none of them", async () => {
    seed("dup-1", "Fractional CTO");
    seed("dup-2", "Fractional CTO");
    const known = seed("solo", "Data Lead");
    stub([
      { company: "Acme", title: "", statusLabel: "Applied", updatedText: "" },
      { company: "", title: "Fractional CTO", statusLabel: "Applied", updatedText: "" },
      { company: "Acme", title: "Data Lead", statusLabel: "On Hold", updatedText: "" },
    ]);

    const result = await sync();

    expect(result.unmatched.map((u) => u.reason)).toEqual(["no-title", "ambiguous"]);
    expect(result.unknownLabels.map((u) => [u.label, u.gigKey])).toEqual([["On Hold", known]]);
    expect(stageOf(known)).toBe("applied");
  });

  it("reads the real /work URL with the gofractional-only origin allowlist, unattended", async () => {
    const captured = stub([]);
    await sync();
    expect(captured()).toMatchObject({ sourceId: "gofractional", url: "https://app.gofractional.com/work", allowedOrigins: ["gofractional.com"], attended: false });
  });

  it("throws a specific error before opening a browser when settings.sessionStatePath is missing", async () => {
    await expect(gofractionalTracker.fetchApplications!({ id: "gofractional", enabled: true, settings: {} })).rejects.toThrow(/missing settings\.sessionStatePath/);
    expect(withBrowserSessionMock).not.toHaveBeenCalled();
  });
});

describe("the live past-jobs markup (read signed in, 2026-12-04)", () => {
  const job = (id: string, title: string, company: string, label: string) =>
    `<li><div aria-hidden="true"><img alt=""></div><div><div><div><a href="/work/jobs/cm${id}0000000000000000000"><span>View </span>${title}<span> at ${company}</span></a></div><p>${company} · Engineering · remote · <span>Job ID #${id}</span></p></div><div><p><span>$6,300/month</span></p><p>20 h a week</p></div><div><span><span data-variant="destructive">${label}</span></span><p>Updated 3 months ago</p></div></div></li>`;
  const page = `<html><body><main><button aria-expanded="true">Past jobs (3)</button><section><h2>Past jobs</h2><ul>${job("cmsjcyc1", "Fractional Senior Developer", "Acme Robotics", "Not selected")}${job("cmrb82x0", "Fractional Engineering Leader", "Harbor Labs", "Job closed")}<li><div aria-hidden="true">H</div><div><div><div><a href="https://www.gofractional.com/job/fractional-cto-cmux082c" target="_blank" aria-label="View Fractional CTO at Healthcare Software Company (opens in a new tab)">Fractional CTO</a></div><p>Healthcare Software Company · Engineering · Remote · <span>Job ID #cmux082c</span></p></div><div><p><span>$130-$155/hr</span></p><p>5–10 h a week</p></div><div><span><span>Not selected</span></span><p>Updated 22 days ago</p></div></div></li></ul></section></main></body></html>`;

  it("reads the title from the link's own text and the company from the Job ID line", () => {
    const rows = gofractionalTracker.parse!(page);
    expect(rows.map((r) => [r.jobId, r.title, r.company, r.stageLabel, r.updatedText])).toEqual([
      ["cmsjcyc1", "Fractional Senior Developer", "Acme Robotics", "Not selected", "Updated 3 months ago"],
      ["cmrb82x0", "Fractional Engineering Leader", "Harbor Labs", "Job closed", "Updated 3 months ago"],
      // Most jobs link to the public posting, with no spans around the title.
      ["cmux082c", "Fractional CTO", "Healthcare Software Company", "Not selected", "Updated 22 days ago"],
    ]);
    expect(rows[2]!.jobUrl).toBe("https://www.gofractional.com/job/fractional-cto-cmux082c");
    expect(rows[0]!.applicationUrl).toBe("https://app.gofractional.com/work/jobs/cmcmsjcyc10000000000000000000");
  });
});
