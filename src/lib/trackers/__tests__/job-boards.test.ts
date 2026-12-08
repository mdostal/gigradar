// Applied-list trackers for the major job boards (PANT-1963). Fixtures are
// invented, anonymised saved pages; withBrowserSession is mocked, so no
// browser launches and no network is touched.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import type { Config, SourceConfig } from "../../types.js";

const withBrowserSessionMock = vi.fn();
vi.mock("../../auth/browser-session.js", () => ({
  withBrowserSession: (...args: unknown[]) => withBrowserSessionMock(...args),
}));

import { importTrackerRows } from "../import.js";
import { builtinTracker, diceTracker, glassdoorTracker, indeedTracker, zipRecruiterTracker } from "../job-boards.js";
import { syncTracker } from "../reconcile.js";
import { registerAllTrackers } from "../register-all.js";
import { getTracker } from "../tracker.js";
import { seedApplication, seedGig, stageOf, useTrackerDb } from "./tracker-test-helpers.js";

useTrackerDb();
registerAllTrackers();

const FIXTURES = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures");
const fixture = (name: string) => fs.readFileSync(path.join(FIXTURES, name), "utf8");
const AT = "2026-11-20T15:00:00.000Z";
const normalized = (tracker: typeof indeedTracker, html: string) => tracker.parse!(html).map((row) => tracker.normalizeRow!(row, { readAt: AT }));

describe("job board applied lists (saved pages, no network)", () => {
  it("Indeed: rows with title, employer, status, date and the jk job id; nav and footer links skipped", () => {
    expect(normalized(indeedTracker, fixture("indeed-applied.html"))).toEqual([
      { title: "Fractional CTO", company: "Acme Widgets Co", stageLabel: "Application viewed", updatedText: "Applied 3 days ago", jobUrl: "https://www.indeed.com/viewjob?jk=a1b2c3d4e5f60718&from=myjobs", jobId: "a1b2c3d4e5f60718" },
      { title: "VP of Engineering", company: "Northwind Labs", stageLabel: "Not selected", updatedText: "Nov 2", jobUrl: "https://www.indeed.com/rc/clk?jk=0f1e2d3c4b5a6978&from=myjobs", jobId: "0f1e2d3c4b5a6978" },
    ]);
  });

  it("ZipRecruiter: jid and /k/l/ links", () => {
    expect(normalized(zipRecruiterTracker, fixture("ziprecruiter-applied.html"))).toEqual([
      { title: "Head of Data", company: "Globex Analytics", stageLabel: "Viewed", updatedText: "Applied Nov 14", jobUrl: "https://www.ziprecruiter.com/c/Globex/Job/Head-of-Data/-in-Remote?jid=AbCd1234EfGh", jobId: "AbCd1234EfGh" },
      { title: "Interim CIO", company: "Umbrella Health", stageLabel: "Applied", jobUrl: "https://www.ziprecruiter.com/k/l/AAZZ998877yy", jobId: "AAZZ998877yy" },
    ]);
  });

  it("Dice: role=row cards, both job-detail URL shapes", () => {
    const rows = normalized(diceTracker, fixture("dice-applied.html"));
    expect(rows.map((r) => [r.title, r.company, r.stageLabel, r.jobId])).toEqual([
      ["Fractional CTO", "Acme Widgets Co", "Interviewing", "1b2c3d4e-5f60-4718-8293-a4b5c6d7e8f9"],
      ["Staff Platform Engineer", "Initech Systems", "Submitted", "9a8b7c6d-5e4f-4a3b-2c1d-0e9f8a7b6c5d"],
    ]);
    expect(rows[0]!.updatedText).toBe("11/20/2026");
  });

  it("Glassdoor: table rows, jl and jobListingId links", () => {
    expect(normalized(glassdoorTracker, fixture("glassdoor-applied.html")).map((r) => [r.title, r.company, r.stageLabel, r.updatedText, r.jobId])).toEqual([
      ["VP of Engineering", "Northwind Labs", "Applied", "Oct 30, 2026", "1009000111"],
      ["Chief Financial Officer", "Vandelay Industries", "Job closed", undefined, "1009000222"],
    ]);
  });

  it("Built In: data-role rows; reads the signed-in source's session", () => {
    expect(builtinTracker.sourceId).toBe("builtin-signed-in");
    expect(normalized(builtinTracker, fixture("builtin-applied.html")).map((r) => [r.title, r.company, r.stageLabel, r.updatedText, r.jobId])).toEqual([
      ["SVP, Product", "Hooli Dynamics", "Applied", "2 weeks ago", "3300111"],
      ["Chief of Staff", "Stark Ventures", "Hired", undefined, "3300222"],
    ]);
  });

  it("every board label in the fixtures is known, so nothing is left for the owner to map", () => {
    for (const [tracker, file] of [[indeedTracker, "indeed"], [zipRecruiterTracker, "ziprecruiter"], [diceTracker, "dice"], [glassdoorTracker, "glassdoor"], [builtinTracker, "builtin"]] as const) {
      for (const row of tracker.parse!(fixture(`${file}-applied.html`))) expect(tracker.labels[row.stageLabel.toLowerCase()], `${file}: ${row.stageLabel}`).toBeDefined();
    }
  });

  it("a sign-in page gives no rows", () => {
    expect(indeedTracker.parse!(fixture("sign-in.html"))).toEqual([]);
  });

  it("is registered", () => {
    for (const id of ["indeed", "ziprecruiter", "dice", "glassdoor", "builtin"]) expect(getTracker(id)?.extractorScript).toBeTypeOf("string");
  });
});

describe("job board trackers reconcile into the ledger", () => {
  it("matches an Indeed row to the stored gig by job id and moves its stage", () => {
    const key = seedGig({ sourceId: "indeed", externalId: "0f1e2d3c4b5a6978", title: "VP of Engineering", company: "Northwind Labs", url: "https://www.indeed.com/viewjob?jk=0f1e2d3c4b5a6978" });
    seedApplication(key);
    const result = importTrackerRows("indeed", { html: fixture("indeed-applied.html"), takenAt: AT });
    expect(result.unknownLabels).toEqual([]);
    expect(result.moved.map((m) => [m.gigKey, m.to])).toEqual([[key, "rejected"]]);
    expect(stageOf(key)).toBe("rejected");
  });

  it("matches a Built In row to a gig the public Built In source stored", () => {
    const key = seedGig({ sourceId: "builtin", externalId: "3300111", title: "SVP, Product", company: "Hooli Dynamics", url: "https://builtin.com/job/svp-product/3300111" });
    const result = importTrackerRows("builtin", { html: fixture("builtin-applied.html"), takenAt: AT });
    expect(result.found.find((f) => f.gigKey === key)).toMatchObject({ gigCreated: false, stage: "applied" });
  });

  it("fetches the applied list through a board-scoped session and refuses a page that is not the list", async () => {
    const config = { sources: [{ id: "dice", enabled: true, settings: { sessionStatePath: "/fake/dice.json" } } as SourceConfig] } as unknown as Config;
    const page = (url: string, html: string) => ({ url: () => url, waitForLoadState: async () => undefined, content: async () => html });
    withBrowserSessionMock.mockImplementationOnce(async (opts: { url: string; allowedOrigins: string[] }, run: (p: unknown) => Promise<unknown>) => {
      expect(opts.url).toBe("https://www.dice.com/dashboard/jobs/applied");
      expect(opts.allowedOrigins).toEqual(["dice.com"]);
      return run(page(opts.url, fixture("dice-applied.html")));
    });
    const result = await syncTracker("dice", config, { now: AT });
    expect(result.rows).toBe(2);

    withBrowserSessionMock.mockImplementationOnce(async (_o: unknown, run: (p: unknown) => Promise<unknown>) => run(page("https://www.dice.com/dashboard/login", fixture("sign-in.html"))));
    await expect(diceTracker.fetchApplications!(config.sources[0]!)).rejects.toThrow(/navigated away/);

    withBrowserSessionMock.mockImplementationOnce(async (opts: { url: string }, run: (p: unknown) => Promise<unknown>) => run(page(opts.url, "<main><h1>Applied Jobs</h1><div class='grid'></div></main>")));
    await expect(diceTracker.fetchApplications!(config.sources[0]!)).rejects.toThrow(/found no applications/);

    withBrowserSessionMock.mockImplementationOnce(async (opts: { url: string }, run: (p: unknown) => Promise<unknown>) => run(page(opts.url, "<main><h1>Applied Jobs</h1><p>You haven't applied to any jobs yet.</p></main>")));
    await expect(diceTracker.fetchApplications!(config.sources[0]!)).resolves.toEqual([]);
  });

  it("refuses to fetch with no session configured", async () => {
    await expect(glassdoorTracker.fetchApplications!({ id: "glassdoor", enabled: true } as SourceConfig)).rejects.toThrow(/sessionStatePath/);
  });
});
