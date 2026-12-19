// PANT-1962 (#365): ATS candidate portals (MyGreenhouse, Workday) as
// application-status sources. The fixtures are hand-written, anonymised
// pages (invented employers and jobs); the signed-in layouts were not seen
// live. No browser and no network.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseHTML } from "linkedom";
import { describe, expect, it } from "vitest";
import type { Config, SourceConfig } from "../../types.js";
import { listApplicationLedger, listGigs } from "../../store/index.js";
import { latestTrackerRuns } from "../../store/tracker-runs.js";
import { runDailyTrackerSync } from "../../../scheduler/daily-trackers.js";
import {
  appliedDateFrom,
  greenhouseJobIdFromUrl,
  myGreenhouseTracker,
  PortalSignInRequired,
  portalSignInState,
  workdayJobIdFromUrl,
  workdayTracker,
} from "../ats-portals.js";
import { importTrackerRows } from "../import.js";
import { syncTracker } from "../reconcile.js";
import { registerAllTrackers } from "../register-all.js";
import { ATS_PORTAL_SOURCE_ID, type TrackerRow } from "../tracker.js";
import { seedApplication, seedGig, stageOf, useTrackerDb } from "./tracker-test-helpers.js";

useTrackerDb();
registerAllTrackers();

const FIXTURES = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures");
const fixture = (name: string) => fs.readFileSync(path.join(FIXTURES, name), "utf8");

function evaluateInPage(script: string, html: string): TrackerRow[] {
  const run = new Function("document", "window", `return ${script};`) as (doc: unknown, win: unknown) => TrackerRow[];
  return JSON.parse(JSON.stringify(run(parseHTML(html).document, {}) ?? null)) as TrackerRow[];
}

const AT = "2026-11-20T15:00:00.000Z";

describe("MyGreenhouse page", () => {
  it("reads employer, role, status, date applied and job link from each application", () => {
    const rows = myGreenhouseTracker.parse!(fixture("mygreenhouse-applications.html"));
    expect(rows.map((r) => [r.company, r.title, r.stageLabel, r.jobUrl ?? null])).toEqual([
      ["Harbor Labs", "Staff Platform Engineer", "Submitted", "https://job-boards.greenhouse.io/harborlabs/jobs/4012345"],
      ["Lakeshore Analytics", "Fractional CTO", "Interviewing", "https://www.lakeshore.example/careers?gh_jid=5550001"],
      ["Northwind Freight", "Head of Data", "No longer under consideration", "https://boards.greenhouse.io/northwind/jobs/7000111"],
      ["Orchard Pay", "Engineering Manager, Payments", "Job closed", null],
    ]);
    const normalized = rows.map((r) => myGreenhouseTracker.normalizeRow!(r, { readAt: AT }));
    expect(normalized.map((r) => [r.jobId ?? null, r.appliedAt ?? null])).toEqual([
      ["4012345", "2026-11-03T12:00:00.000Z"],
      ["5550001", "2026-10-21T00:00:00.000Z"],
      ["7000111", "2026-09-30T12:00:00.000Z"],
      [null, "2026-09-02T12:00:00.000Z"],
    ]);
  });

  it("ships an extractor that stands alone and returns what parse() returns", () => {
    const html = fixture("mygreenhouse-applications.html");
    expect(evaluateInPage(myGreenhouseTracker.extractorScript!, html)).toEqual(myGreenhouseTracker.parse!(html));
  });

  it("refuses the emailed-code sign-in step with what to do, and never takes a code", () => {
    const html = fixture("mygreenhouse-sign-in-code.html");
    expect(portalSignInState(html)).toBe("emailed-code");
    expect(() => myGreenhouseTracker.parse!(html)).toThrow(PortalSignInRequired);
    expect(() => importTrackerRows("mygreenhouse", { html })).toThrow(/type the code into that browser yourself.*never asks for the code and never keeps it/i);
    expect(listGigs()).toEqual([]);
    expect(latestTrackerRuns()).toEqual([]);
    // The tracker contract has nowhere to put a code: nothing asks for one.
    expect(Object.keys(myGreenhouseTracker)).not.toContain("code");
  });

  it("tells a plain sign-in page from the list", () => {
    expect(portalSignInState(fixture("sign-in.html"))).toBe("sign-in");
    expect(portalSignInState(fixture("mygreenhouse-applications.html"))).toBeUndefined();
  });
});

describe("Workday candidate home", () => {
  it("reads each application with the tenant as employer fallback and a tenant-scoped job id", () => {
    const html = fixture("workday-user-home.html");
    const rows = workdayTracker.parse!(html).map((r) => workdayTracker.normalizeRow!(r, { readAt: AT }));
    expect(rows.map((r) => [r.company, r.title, r.stageLabel, r.jobId, r.appliedAt])).toEqual([
      ["Harbor Labs", "Principal Engineer", "Under Consideration", "harborlabs:R10234", "2026-11-02T12:00:00.000Z"],
      ["Harbor Labs", "Director of Platform", "Not Selected", "harborlabs:R10077", "2026-10-14T12:00:00.000Z"],
      ["Harbor Labs", "Site Reliability Lead", "Withdrawn", "harborlabs:R09950", "2026-09-01T12:00:00.000Z"],
    ]);
    expect(rows[0]!.jobUrl).toBe("https://harborlabs.wd5.myworkdayjobs.com/External/job/Remote-USA/Principal-Engineer_R10234");
    expect(evaluateInPage(workdayTracker.extractorScript!, html)).toEqual(workdayTracker.parse!(html));
  });
});

describe("importing a portal page into the applications ledger", () => {
  it("matches by job link or by employer and title, and stores the rest under source ats-portal", () => {
    // Scanned from the employer's Greenhouse board: matched by the job id in its URL.
    const harbor = seedGig({ sourceId: "greenhouse", externalId: "gh-4012345", title: "Staff Platform Engineer", company: "Harbor Labs", url: "https://job-boards.greenhouse.io/harborlabs/jobs/4012345" });
    seedApplication(harbor, "apply-engine");
    // Applied elsewhere: matched by employer and title.
    const lakeshore = seedGig({ sourceId: "mail-digest", externalId: "d-17", title: "Fractional CTO", company: "Lakeshore Analytics", url: "https://jobs.example.com/d-17" });
    seedApplication(lakeshore, "manual");

    const result = importTrackerRows("mygreenhouse", { html: fixture("mygreenhouse-applications.html"), takenAt: AT });

    expect(stageOf(harbor)).toBe("applied");
    expect(stageOf(lakeshore)).toBe("interview");
    expect(result.found.map((f) => [f.gigKey, f.stage, f.gigCreated])).toEqual([
      ["ats-portal:mygreenhouse:7000111", "rejected", true],
      [expect.stringMatching(/^ats-portal:mygreenhouse:applied-/), "applied", true],
    ]);
    expect(result.events.map((e) => e.event)).toEqual(["job closed"]);
    const created = listGigs().filter((g) => g.sourceId === ATS_PORTAL_SOURCE_ID);
    expect(created.map((g) => [g.company, g.title]).sort()).toEqual([["Northwind Freight", "Head of Data"], ["Orchard Pay", "Engineering Manager, Payments"]]);
    const channels = listApplicationLedger().filter((a) => a.gigKey.startsWith("ats-portal:")).map((a) => [a.channel, a.submittedAt]);
    expect(channels.sort()).toEqual([
      ["ats-portal:mygreenhouse", "2026-09-02T12:00:00.000Z"],
      ["ats-portal:mygreenhouse", "2026-09-30T12:00:00.000Z"],
    ]);
    expect(result.unknownLabels).toEqual([]);

    // The same page again changes nothing.
    const again = importTrackerRows("mygreenhouse", { html: fixture("mygreenhouse-applications.html"), takenAt: "2026-11-21T15:00:00Z" });
    expect([again.moved, again.found]).toEqual([[], []]);
  });

  it("imports a Workday tenant's list into the expected statuses", () => {
    const result = importTrackerRows("workday", { html: fixture("workday-user-home.html"), takenAt: AT });
    expect(result.found.map((f) => [f.gigKey, f.company, f.stage])).toEqual([
      ["ats-portal:workday:harborlabs:R10234", "Harbor Labs", "applied"],
      ["ats-portal:workday:harborlabs:R10077", "Harbor Labs", "rejected"],
      ["ats-portal:workday:harborlabs:R09950", "Harbor Labs", "withdrawn"],
    ]);
  });
});

describe("daily sync", () => {
  const config = (accounts: unknown[]): Config => ({ sources: [] as SourceConfig[], accounts }) as unknown as Config;

  it("leaves a portal out until the accounts list names it, then asks for the page as a human step", async () => {
    expect(await runDailyTrackerSync({ config: config([]), timezone: "UTC", now: AT })).toBeUndefined();

    const summary = await runDailyTrackerSync({
      config: config([{ id: "gh", platform: "mygreenhouse", signIn: { method: "email-code" } }]),
      timezone: "UTC",
      now: AT,
    });
    expect(summary?.needsHuman).toMatchObject([{
      trackerId: "mygreenhouse",
      board: "MyGreenhouse",
      pageUrls: ["https://my.greenhouse.io/"],
      importCommand: "npm run trackers:import -- --tracker 'mygreenhouse' --rows rows.json",
      reason: expect.stringMatching(/imports snapshots only\. .*type it into your browser yourself/),
    }]);
    expect(summary?.failed).toEqual([]);
  });

  it("includes Workday when an account lists a tenant", async () => {
    const summary = await runDailyTrackerSync({
      config: config([{ id: "wd-harbor", platform: "workday", tenants: ["harborlabs.wd5.myworkdayjobs.com"] }]),
      timezone: "UTC",
      now: AT,
    });
    expect(summary?.needsHuman.map((n) => n.trackerId)).toEqual(["workday"]);
  });

  it("a portal sync with no source configured points at the import", async () => {
    await expect(syncTracker("mygreenhouse", config([]))).rejects.toThrow(/no fetch of its own.*import_tracker_rows/);
  });
});

describe("job ids", () => {
  it("reads Greenhouse ids from board, embed and employer addresses only", () => {
    expect(greenhouseJobIdFromUrl("https://boards.greenhouse.io/acme/jobs/123")).toBe("123");
    expect(greenhouseJobIdFromUrl("https://job-boards.eu.greenhouse.io/acme/jobs/456/")).toBe("456");
    expect(greenhouseJobIdFromUrl("https://boards.greenhouse.io/embed/job_app?token=789")).toBe("789");
    expect(greenhouseJobIdFromUrl("https://acme.example/careers?gh_jid=42")).toBe("42");
    expect(greenhouseJobIdFromUrl("https://acme.example/jobs/123")).toBeUndefined();
    expect(greenhouseJobIdFromUrl("not a url")).toBeUndefined();
  });

  it("reads Workday ids as tenant and requisition", () => {
    expect(workdayJobIdFromUrl("https://acme.wd1.myworkdayjobs.com/en-US/Careers/job/Remote/Engineer_R-001")).toBe("acme:R-001");
    expect(workdayJobIdFromUrl("https://acme.example/job/Engineer_R1")).toBeUndefined();
  });

  it("reads applied dates and leaves relative ones alone", () => {
    expect(appliedDateFrom("Applied on Nov 3, 2026")).toBe("2026-11-03T12:00:00.000Z");
    expect(appliedDateFrom("Date Submitted 2026-01-31")).toBe("2026-01-31T12:00:00.000Z");
    expect(appliedDateFrom("3 Feb 2026")).toBe("2026-02-03T12:00:00.000Z");
    expect(appliedDateFrom("02/30/2026")).toBeUndefined();
    expect(appliedDateFrom("3 days ago")).toBeUndefined();
  });
});
