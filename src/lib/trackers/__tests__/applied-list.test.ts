import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseHTML } from "linkedom";
import { describe, expect, it } from "vitest";
import { listGigs } from "../../store/index.js";
import { latestTrackerRuns } from "../../store/tracker-runs.js";
import { importTrackerRows } from "../import.js";
import { shouldMoveStage } from "../reconcile.js";
import { registerAllTrackers } from "../register-all.js";
import { getTracker } from "../tracker.js";
import { stageOf, useTrackerDb } from "./tracker-test-helpers.js";

useTrackerDb();
registerAllTrackers();

const FIXTURES = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures");
const fixture = (name: string) => fs.readFileSync(path.join(FIXTURES, name), "utf8");

describe("A.Team tracker (PANT-2528)", () => {
  it("maps Proposed, Shortlisted, In review, On Hold, Role canceled, and Skills mismatch", () => {
    const result = importTrackerRows("ateam", { html: fixture("ateam-applied.html"), takenAt: "2026-12-14T15:00:00.000Z" });
    expect(result.outcome).toBe("ok");
    expect(result.rows).toBe(6);
    expect(result.unknownLabels).toEqual([]);

    expect(stageOf("ateam:67a100000000000000000001")).toBe("proposed");
    expect(stageOf("ateam:67a100000000000000000002")).toBe("screen");
    expect(stageOf("ateam:67a100000000000000000003")).toBe("applied");
    expect(stageOf("ateam:67a100000000000000000004")).toBe("applied");
    expect(result.events).toEqual([{ gigKey: "ateam:67a100000000000000000004", event: "on-hold" }]);

    // Role canceled and Skills mismatch close the application with their reason.
    expect(stageOf("ateam:67a100000000000000000005")).toBe("expired");
    expect(stageOf("ateam:67a100000000000000000006")).toBe("rejected");
    const gigs = new Map(listGigs().map((g) => [g.key, g]));
    expect(gigs.get("ateam:67a100000000000000000005")).toMatchObject({
      status: "archived",
      outcomeReason: "withdrawn",
      outcomeNote: expect.stringContaining("Role canceled"),
    });
    expect(gigs.get("ateam:67a100000000000000000006")).toMatchObject({
      status: "archived",
      outcomeReason: "rejected",
      outcomeNote: expect.stringContaining("Skills mismatch"),
    });
  });

  it("treats proposed as a distinct stage ahead of screen (shortlisted)", () => {
    expect(shouldMoveStage("screen", "proposed")).toBe(true);
    expect(shouldMoveStage("proposed", "screen")).toBe(false);
    expect(shouldMoveStage("proposed", "interview")).toBe(true);
  });

  it("never takes 'Edit' or 'Invite teammates' links as a job title and raises parse-failed when cards yield zero rows", () => {
    const brokenHtml = `<!doctype html>
      <div>
        <div class="mission-card">
          <a href="/mission/67a100000000000000000010/apply/67a200000000000000000010/edit/67a300000000000000000010">Edit</a>
          <a href="/mission/67a100000000000000000010/invite">Invite teammates</a>
        </div>
        <div class="mission-card">
          <a href="/mission/67a100000000000000000011/apply/67a200000000000000000011/edit/67a300000000000000000011">Edit</a>
        </div>
      </div>`;

    const ateam = getTracker("ateam")!;
    expect(() => ateam.parse!(brokenHtml)).toThrow(/layout changed/i);

    const run = new Function("document", `return ${ateam.extractorScript!};`) as (doc: unknown) => unknown;
    expect(() => run(parseHTML(brokenHtml).document)).toThrow(/parse-failed:.*layout changed/i);

    const result = importTrackerRows("ateam", { html: brokenHtml, takenAt: "2026-12-14T15:00:00.000Z" });
    expect(result).toMatchObject({
      outcome: "parse-failed",
      rows: 0,
      pageUrl: "https://platform.a.team/mission-control/applied",
      jobRows: 2,
    });
    expect(latestTrackerRuns()).toMatchObject([
      { trackerId: "ateam", lastOk: null, last: { outcome: "parse-failed", error: expect.stringContaining("layout changed") } },
    ]);
  });
});

describe("Braintrust tracker (PANT-2528)", () => {
  it("lists both open and closed (?history=1) pages and maps open cards to applied and closed cards to expired", () => {
    const braintrust = getTracker("braintrust")!;
    expect(braintrust.pageUrls).toEqual([
      "https://app.usebraintrust.com/my-work/applications",
      "https://app.usebraintrust.com/my-work/applications?history=1",
    ]);

    const openResult = importTrackerRows("braintrust", { html: fixture("braintrust-open-applications.html"), takenAt: "2026-12-14T15:00:00.000Z" });
    expect(openResult.outcome).toBe("ok");
    expect(openResult.rows).toBe(2);
    expect(stageOf("braintrust:1000000207")).toBe("applied");
    expect(stageOf("braintrust:1000000208")).toBe("applied");

    const closedResult = importTrackerRows("braintrust", { html: fixture("braintrust-closed-applications.html"), takenAt: "2026-12-14T15:05:00.000Z" });
    expect(closedResult.outcome).toBe("ok");
    expect(closedResult.rows).toBe(1);
    expect(stageOf("braintrust:1000000301")).toBe("expired");
  });

  it("raises parse-failed when Braintrust renders application cards but yields zero rows", () => {
    const brokenHtml = `<!doctype html>
      <div>
        <h1>My work</h1>
        <div class="application-card">
          <a href="/my-work/applications/test-99">Edit</a>
          <a href="/jobs/1000000999/invite">Invite teammates</a>
        </div>
      </div>`;

    const result = importTrackerRows("braintrust", { html: brokenHtml, takenAt: "2026-12-14T15:00:00.000Z" });
    expect(result).toMatchObject({
      outcome: "parse-failed",
      rows: 0,
      pageUrl: "https://app.usebraintrust.com/my-work/applications",
      jobRows: 1,
    });
  });
});
