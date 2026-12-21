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
import { historyOf, seedApplication, seedGig, stageOf, useTrackerDb } from "./tracker-test-helpers.js";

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

describe("A.Team fast-apply (PANT-3246)", () => {
  const html = fixture("ateam-fast.html");
  const tracker = getTracker("ateam")!;
  const live = "ateam:application-live";

  it("reads the same four cards in a browser and snapshot and replays in reverse without moving stages", () => {
    const rows = tracker.parse!(html);
    const run = new Function("document", `return ${tracker.extractorScript};`);
    const document = parseHTML(html).document;
    expect(run(document)).toEqual(rows);
    expect(document.querySelectorAll("article")).toHaveLength(4);
    expect(rows).toHaveLength(4);
    expect(rows[0]).toMatchObject({ title: "Atlas", role: "Architect", company: "Blue Finch", stageLabel: "Proposed" });
    expect(rows[1]).toMatchObject({ title: "Orchard", company: "Pear Labs", role: "Designer" });
    expect(rows[3]).toMatchObject({ role: "Designer", statusReason: "Role canceled", stageLabel: "Concluded" });
    expect(importTrackerRows("ateam", { rows: [...rows].reverse() }).found).toHaveLength(4);
    const before = historyOf(live);
    expect(importTrackerRows("ateam", { html })).toMatchObject({ found: [], moved: [], unmatched: [], events: [] });
    expect(stageOf(live)).toBe("proposed");
    expect(historyOf(live)).toEqual(before);
    expect(stageOf("ateam:application-past")).toBe("expired");
    expect(stageOf("ateam:application-short")).toBe("screen");
    expect(historyOf("ateam:application-hold")).toContainEqual(["event", "on-hold"]);
    expect(listGigs()).toHaveLength(4);
  });

  it("reports unreadable cards in the page script and the importer", () => {
    const partial = html.replace("<span>Designer</span>", "");
    const run = new Function("document", `return ${tracker.extractorScript};`);
    expect(() => run(parseHTML(partial).document)).toThrow("read 3 of 4");
    expect(importTrackerRows("ateam", { html: partial })).toMatchObject({ outcome: "partial", rows: 3, reportedRows: 4 });
    expect(listGigs()).toEqual([]);
  });

  it("uses historical edit evidence, never closes a missing sibling and rejects count gaps", () => {
    const key = seedGig({ sourceId: "ateam", externalId: "shared", title: "Atlas", company: "Blue Finch",
      url: "https://platform.a.team/mission/shared/apply/architect/edit/live" });
    seedApplication(key);
    const rows = tracker.parse!(html);
    expect(importTrackerRows("ateam", { rows: [rows[0]] }).moved[0]?.gigKey).toBe(key);
    importTrackerRows("ateam", { rows: [rows[3]] });
    expect(stageOf(key)).toBe("proposed");
    expect(listGigs()).toHaveLength(2);
    const partial = html.replace("Active (2)", "Active (3)").replace("Proposed", "Role canceled");
    expect(importTrackerRows("ateam", { html: partial })).toMatchObject({ outcome: "partial", rows: 4, reportedRows: 5 });
    expect(stageOf(key)).toBe("proposed");
  });

  it("sends old name matches to review without creating or closing an application", () => {
    const keys = ["a", "b"].map((externalId) => seedGig({ sourceId: "ateam", externalId, title: "Atlas", company: "Blue Finch" }));
    keys.forEach((key) => seedApplication(key));
    const result = importTrackerRows("ateam", { rows: [tracker.parse!(html)[3]] });
    expect(result.unmatched[0]).toMatchObject({ reason: "ambiguous", candidateGigKeys: keys });
    expect(listGigs()).toHaveLength(2);
    expect(keys.map(stageOf)).toEqual(["applied", "applied"]);
  });
});
