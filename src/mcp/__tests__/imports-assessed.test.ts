// Gigs first found by an import get a real tier (PANT-3103): import_applications,
// import_tracker_rows, record_application and import_source_snapshot judge a
// new gig through assessGig() and store its tier, band, score and assessment
// kind, instead of leaving it yellow at score 0 with no reason. Every company,
// id and URL is invented.
import { describe, expect, it, vi } from "vitest";

vi.mock("../../lib/notify/desktop.js", () => ({ sendDesktopNotification: vi.fn(async () => undefined) }));

import { assessGig } from "../../lib/apply/assess.js";
import { ConfigSchema } from "../../lib/config/schema.js";
import { readRawConfig, saveConfig } from "../../lib/config/save.js";
import { getGig } from "../../lib/store/index.js";
import type { StoredGig } from "../../lib/store/types.js";
import { TITLE_ONLY_ASSESSMENT_REASON } from "../../lib/types.js";
import { callTool, parseJsonResult, useIsolatedGigradarHome, validConfigDoc } from "./mcp-test-helpers.js";

useIsolatedGigradarHome();

const DESCRIPTION = "Fractional contract role, 20 hours a week, fully remote. Lead the data platform and analytics team.";

interface LedgerRow { gigKey: string; status: string; recorded: boolean }

/** import_applications goes through the ledger reconcile (#537): its rows, each missing one recorded. */
async function importRows(applications: Record<string, unknown>[]): Promise<LedgerRow[]> {
  return (parseJsonResult(await callTool("import_applications", { applications })) as { rows: LedgerRow[] }).rows;
}

function setup(extra: Record<string, unknown> = {}) {
  const doc = validConfigDoc(extra);
  const groups = doc.groups as Record<string, unknown>[];
  groups[0]!.roleArea = { coreTitles: ["Head of Data"], keywords: [], redKeywords: ["Sales"] };
  saveConfig(doc);
}

function expected(gig: StoredGig) {
  const config = ConfigSchema.parse(readRawConfig());
  return assessGig(gig, config);
}

/** The PANT-3103 bug: a new gig stored yellow at score 0 with no assessment. */
function unassessed(gig: StoredGig): boolean {
  return gig.tier === "yellow" && !gig.matchScore && gig.assessment === undefined;
}

describe("new gigs from imports are assessed", () => {
  it("import_applications stores assessGig's tier, band and score for a listing with a description", async () => {
    setup();
    const [row] = await importRows([{
      url: "https://jobs.example.com/listing/head-of-data-4711",
      title: "Head of Data",
      company: "Southwind Labs",
      description: DESCRIPTION,
      channel: "manual",
    }]);
    expect(row).toMatchObject({ status: "missing", recorded: true });
    const gig = getGig(row!.gigKey)!;
    const a = expected(gig);
    expect(gig).toMatchObject({ tier: a.tier, matchBand: a.band, matchScore: a.score, assessment: "full" });
    expect(gig.tier).toBe("green");
    expect(gig.description).toBe(DESCRIPTION);
    expect(unassessed(gig)).toBe(false);
  });

  it("labels a title-only import, with the reason visible through explain_gate", async () => {
    setup();
    const [row] = await importRows([{
      url: "https://jobs.example.com/listing/sales-lead-4712",
      title: "Sales Lead",
      channel: "manual",
    }]);
    const gig = getGig(row!.gigKey)!;
    expect(gig).toMatchObject({ tier: "red", assessment: "title-only" });
    expect(gig).toMatchObject({ priorityLevel: null, priorityLevelSource: "rule", unleveledCause: "title-only", priorityReasons: ["title-only import: not enough to place"] });
    expect(unassessed(gig)).toBe(false);
    const gate = parseJsonResult(await callTool("explain_gate", { key: row!.gigKey })) as { rules: { id: string; outcome: string; blocking: boolean; reason: string }[] };
    expect(gate.rules).toContainEqual(expect.objectContaining({ id: "title-only", outcome: "info", blocking: false, reason: TITLE_ONLY_ASSESSMENT_REASON }));
  });

  it("import_tracker_rows stores an assessed tier on a gig it creates", async () => {
    setup();
    const result = parseJsonResult(await callTool("import_tracker_rows", { trackerId: "braintrust", rows: [
      { company: "Alder Test Labs", title: "Head of Data", stageLabel: "Interview", jobUrl: "https://app.usebraintrust.com/jobs/1000000301/" },
    ] })) as { found: { gigKey: string; gigCreated: boolean }[] };
    expect(result.found).toMatchObject([{ gigKey: "braintrust:1000000301", gigCreated: true }]);
    const gig = getGig("braintrust:1000000301")!;
    const a = expected(gig);
    expect(gig).toMatchObject({ tier: "green", matchBand: a.band, matchScore: a.score, assessment: "title-only" });
    expect(unassessed(gig)).toBe(false);
  });

  it("record_application for an unknown URL stores an assessed tier", async () => {
    setup();
    const recorded = parseJsonResult(await callTool("record_application", {
      atsUrl: "https://jobs.ashbyhq.com/southwind/7a8b7c6d-5e4f-4a3b-9c2d-1e0f9a8b7c6d",
      title: "Sales Lead",
      company: "Southwind Labs",
      channel: "ashby",
      resumeUsed: null,
      answersUsed: null,
      confirmation: null,
    })) as { gigKey: string };
    const gig = getGig(recorded.gigKey)!;
    expect(gig).toMatchObject({ tier: "red", assessment: "title-only" });
    expect(gig.matchBand).toBe(expected(gig).band);
    expect(unassessed(gig)).toBe(false);
  });

  it("record_application stores an assessed tier on a new gig filed under a configured board source", async () => {
    setup({ sources: [{ id: "ladders", enabled: true }] });
    const recorded = parseJsonResult(await callTool("record_application", {
      boardUrl: "https://www.theladders.com/job/head-of-data-southwind_81239999",
      title: "Head of Data",
      company: "Southwind Labs",
      channel: "ladders",
      resumeUsed: null,
      answersUsed: null,
      confirmation: null,
    })) as { gigKey: string; gigMatch: { created: boolean; by: string; sourceId: string } };
    expect(recorded.gigMatch).toMatchObject({ created: true, by: "new", sourceId: "ladders" });
    const gig = getGig(recorded.gigKey)!;
    const a = expected(gig);
    expect(gig).toMatchObject({ sourceId: "ladders", tier: "green", matchBand: a.band, matchScore: a.score, assessment: "title-only" });
    expect(unassessed(gig)).toBe(false);
  });

  it("import_applications' dry run records nothing, so assesses no gig", async () => {
    setup();
    const url = "https://jobs.example.com/listing/head-of-data-4715";
    const rows = (parseJsonResult(await callTool("import_applications", { dryRun: true, applications: [{ url, title: "Head of Data", channel: "manual" }] })) as { rows: LedgerRow[] }).rows;
    expect(rows).toMatchObject([{ status: "missing", recorded: false, gigKey: null }]);
    const [row] = await importRows([{ url, title: "Head of Data", channel: "manual" }]);
    expect(getGig(row!.gigKey)).toMatchObject({ tier: "green", assessment: "title-only" });
  });

  it("does not re-assess a gig that already exists", async () => {
    setup();
    const url = "https://jobs.example.com/listing/head-of-data-4713";
    const [first] = await importRows([{ url, title: "Head of Data", channel: "manual" }]);
    const doc = validConfigDoc();
    (doc.groups as Record<string, unknown>[])[0]!.roleArea = { coreTitles: [], keywords: [], redKeywords: ["Head"] };
    saveConfig(doc);
    await callTool("import_applications", { applications: [{ url, title: "Head of Data", channel: "manual" }] });
    expect(getGig(first!.gigKey)).toMatchObject({ tier: "green" });
  });

  it("still records with no saved config, leaving the gig unassessed", async () => {
    const [row] = await importRows([{
      url: "https://jobs.example.com/listing/head-of-data-4714", title: "Head of Data", channel: "manual",
    }]);
    expect(row).toMatchObject({ recorded: true });
    expect(getGig(row!.gigKey)?.assessment).toBeUndefined();
  });
});
