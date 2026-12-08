import { describe, expect, it } from "vitest";
import { saveConfig } from "../../lib/config/save.js";
import { recordInboxMessages } from "../../lib/store/inbox-followups.js";
import { getGig, importApplications, listGigs, recordApplication, recordScan, saveDraft, setDraftStatus, setOutcome } from "../../lib/store/index.js";
import { callTool, expectToolError, makeGig, parseJsonResult, useIsolatedGigradarHome, validConfigDoc } from "./mcp-test-helpers.js";

useIsolatedGigradarHome();

const DAY = 24 * 60 * 60 * 1000;

function seedGigs(): void {
  const now = Date.now();
  recordScan(
    [
      {
        sourceId: "braintrust",
        gigs: [
          { ...makeGig({ sourceId: "braintrust", externalId: "1", title: "Fractional CTO", company: "Acme" }), tier: "green", matchBand: "in-band", matchScore: 0.9 },
          { ...makeGig({ sourceId: "braintrust", externalId: "2", title: "Platform Lead" }), tier: "green", matchBand: "out-of-band", matchScore: 0.5, rate: { max: 250, unit: "hour" } },
          { ...makeGig({ sourceId: "braintrust", externalId: "3", title: "Data Engineer" }), tier: "yellow", matchBand: "near-band" },
        ],
      },
      {
        sourceId: "wellfound",
        gigs: [{ ...makeGig({ sourceId: "wellfound", externalId: "9", title: "Head of Eng" }), tier: "green", matchBand: "in-band", matchScore: 0.7 }],
      },
    ],
    { now: new Date(now - 2 * DAY).toISOString() },
  );
}

describe("list_gigs filters", () => {
  it("filters by band, source, search and limit", async () => {
    seedGigs();
    const byBand = parseJsonResult(await callTool("list_gigs", { band: "in-band" })) as { key: string }[];
    expect(byBand.map((g) => g.key).sort()).toEqual(["braintrust:1", "wellfound:9"]);

    const bySource = parseJsonResult(await callTool("list_gigs", { sourceId: "wellfound" })) as { key: string }[];
    expect(bySource.map((g) => g.key)).toEqual(["wellfound:9"]);

    const bySearch = parseJsonResult(await callTool("list_gigs", { search: "acme" })) as { key: string }[];
    expect(bySearch.map((g) => g.key)).toEqual(["braintrust:1"]);

    const limited = parseJsonResult(await callTool("list_gigs", { limit: 2 })) as unknown[];
    expect(limited).toHaveLength(2);
  });

  it("hideOutOfBand drops out-of-band gigs; the default keeps every gig", async () => {
    seedGigs();
    const all = parseJsonResult(await callTool("list_gigs")) as unknown[];
    expect(all).toHaveLength(listGigs().length);
    const hidden = parseJsonResult(await callTool("list_gigs", { hideOutOfBand: true })) as { key: string }[];
    expect(hidden.map((g) => g.key)).not.toContain("braintrust:2");
    expect(hidden).toHaveLength(3);
  });

  it("seen window filters by first-seen time", async () => {
    seedGigs();
    expect(parseJsonResult(await callTool("list_gigs", { seen: "24h" }))).toEqual([]);
    expect(parseJsonResult(await callTool("list_gigs", { seen: "7d" }))).toHaveLength(4);
  });

  it("view today ranks new gigs by pay before score and before applying the limit", async () => {
    seedGigs();
    const today = parseJsonResult(await callTool("list_gigs", { view: "today", hideOutOfBand: false, limit: 1 })) as {
      picks: { key: string }[];
      gigs: { key: string }[];
    };
    expect(today.picks.map((g) => g.key)).toEqual(["braintrust:2", "braintrust:1", "wellfound:9"]);
    expect(today.gigs.map((g) => g.key)).toEqual(["braintrust:2"]);
  });

  it("rejects an unknown band before the handler runs", async () => {
    expectToolError(await callTool("list_gigs", { band: "great" }));
  });
});

describe("get_gig and explain_gate", () => {
  it("get_gig includes the gate verdict against the primary group", async () => {
    saveConfig(validConfigDoc());
    seedGigs();
    const gig = parseJsonResult(await callTool("get_gig", { key: "braintrust:1" })) as {
      key: string;
      gate: { groupId: string; pass: boolean; rules: { outcome: string; reason: string }[] } | null;
    };
    expect(gig.key).toBe("braintrust:1");
    expect(gig.gate?.groupId).toBe("g1");
    expect(typeof gig.gate?.pass).toBe("boolean");
    expect(gig.gate?.rules.length).toBeGreaterThan(0);
  });

  it("get_gig's gate is null before setup", async () => {
    seedGigs();
    const gig = parseJsonResult(await callTool("get_gig", { key: "braintrust:1" })) as { gate: unknown };
    expect(gig.gate).toBeNull();
  });

  it("explain_gate returns per-rule reasons, and errors for an unknown group or gig", async () => {
    saveConfig(validConfigDoc());
    seedGigs();
    const view = parseJsonResult(await callTool("explain_gate", { key: "braintrust:3", groupId: "g1" })) as {
      groupLabel: string;
      rules: { reason: string }[];
    };
    expect(view.groupLabel).toBe("Group 1");
    expect(view.rules.every((r) => typeof r.reason === "string")).toBe(true);

    expect(expectToolError(await callTool("explain_gate", { key: "braintrust:3", groupId: "nope" }))).toContain('no group "nope"');
    expect(expectToolError(await callTool("explain_gate", { key: "missing:1" }))).toContain("no gig found");
  });
});

describe("status writes", () => {
  it("bulk_update_gig_status updates every key and reports bad ones without stopping", async () => {
    seedGigs();
    const result = parseJsonResult(
      await callTool("bulk_update_gig_status", { keys: ["braintrust:1", "missing:1", "wellfound:9"], status: "applied" }),
    ) as { updated: number; errors: { key: string }[] };
    expect(result.updated).toBe(2);
    expect(result.errors.map((e) => e.key)).toEqual(["missing:1"]);
    expect(getGig("braintrust:1")?.status).toBe("applied");
    expect(getGig("wellfound:9")?.status).toBe("applied");
  });

  it("confirm_rank_bucket stores a manual confirmed bucket, and refuses a label the group doesn't have", async () => {
    saveConfig(validConfigDoc());
    seedGigs();
    const result = parseJsonResult(await callTool("confirm_rank_bucket", { key: "braintrust:1", bucket: "Top" })) as { groupId: string };
    expect(result.groupId).toBe("g1");
    expect(getGig("braintrust:1")?.matchedRankBuckets?.g1).toEqual({ bucket: "Top", source: "manual", confirmed: true });

    expect(expectToolError(await callTool("confirm_rank_bucket", { key: "braintrust:1", bucket: "Invented" }))).toContain("not a rank bucket");

    parseJsonResult(await callTool("confirm_rank_bucket", { key: "braintrust:1", bucket: null }));
    expect(getGig("braintrust:1")?.matchedRankBuckets?.g1).toEqual({ bucket: null, source: "manual", confirmed: true });
  });
});

describe("get_metrics", () => {
  it("returns the /metrics rollups", async () => {
    seedGigs();
    saveDraft("braintrust:1", { coverText: "Hi", answers: {} });
    setDraftStatus("braintrust:1", "approved");
    const metrics = parseJsonResult(await callTool("get_metrics", { range: "all" })) as {
      range: string;
      gigsInRange: number;
      draftFunnel: Record<string, number>;
      discoveredByDay: unknown[];
      graphWindowDays: number;
    };
    expect(metrics.range).toBe("all");
    expect(metrics.gigsInRange).toBe(4);
    expect(metrics.draftFunnel.approved).toBe(1);
    expect(metrics.graphWindowDays).toBe(30);
    expect(metrics.discoveredByDay.length).toBeGreaterThan(0);
  });

  // #288: an install with recorded applications and no submitted drafts
  // used to report zero submissions, and `rejected` stayed 0 after an
  // outcome was set on an applied gig.
  it("counts submissions and outcomes from the applications ledger", async () => {
    seedGigs();
    const now = new Date().toISOString();
    recordApplication({ gigKey: "braintrust:1", channel: "greenhouse", resumeUsed: "platform.pdf", answersUsed: null, confirmation: null, submittedAt: now }, { learnedFrom: "apply-engine" });
    recordApplication({ gigKey: "braintrust:2", channel: "manual", resumeUsed: null, answersUsed: null, confirmation: null, submittedAt: now });
    importApplications([{ url: "https://careers.example.org/openings/4411", title: "VP Engineering", company: "Lakeshore Analytics", channel: "linkedin-easy-apply", submittedAt: now, stage: "interview" }]);
    setOutcome("braintrust:2", "rejected", "Not selected");

    const metrics = parseJsonResult(await callTool("get_metrics", { range: "all" })) as {
      applicationsInRange: number;
      submissionsByDay: { count: number }[];
      runRatePerDay: number;
      outcomeCounts: Record<string, number>;
      stageCounts: Record<string, number>;
      stagesReached: Record<string, number>;
      submissions: { byChannel: Record<string, number>; bySource: Record<string, number>; byResume: Record<string, number> };
    };
    expect(metrics.applicationsInRange).toBe(3);
    expect(metrics.submissionsByDay.reduce((sum, b) => sum + b.count, 0)).toBe(3);
    expect(metrics.runRatePerDay).toBeCloseTo(0.1);
    expect(metrics.outcomeCounts.rejected).toBe(1);
    expect(metrics.stageCounts).toMatchObject({ applied: 1, interview: 1, rejected: 1 });
    expect(metrics.stagesReached).toMatchObject({ applied: 3, interview: 1, rejected: 1, offer: 0 });
    expect(metrics.submissions.byChannel).toEqual({ greenhouse: 1, manual: 1, "linkedin-easy-apply": 1 });
    expect(metrics.submissions.bySource).toEqual({ braintrust: 2, import: 1 });
    expect(metrics.submissions.byResume).toEqual({ "platform.pdf": 1, unrecorded: 2 });
    expect(metrics).toMatchObject({
      applicationAnalytics: { dimensions: {
        ats: expect.arrayContaining([expect.objectContaining({ label: "greenhouse", applied: 1, smallSample: true, rank: null })]),
        seniority: expect.arrayContaining([expect.objectContaining({ label: "Executive", interview: 1, responded: 1 })]),
      } },
      feedbackReasons: [{ reason: "No recognized reason", count: 1 }],
    });
  });
});

describe("list_inbox_mail", () => {
  // Every message here is invented.
  it("lists mail outcomes and recruiter leads without the mail link or the mailbox address", async () => {
    seedGigs();
    recordInboxMessages("owner@example.test", [
      {
        id: "rejection", threadId: "thread-rejection", receivedAt: Date.parse("2026-11-02T00:00:00Z"),
        sender: "Acme Careers <no-reply@example.test>", subject: "Your application for Fractional CTO at Acme",
        body: "Thank you for applying for Fractional CTO at Acme. Unfortunately we will not be moving forward.",
      },
      {
        id: "lead", threadId: "thread-lead", receivedAt: Date.parse("2026-11-03T00:00:00Z"),
        sender: "Recruiter <recruiter@example.test>", subject: "New role: Staff Engineer at Example Labs",
        body: "Hello, this role may fit.\nJob posting: https://example.test/jobs/staff",
      },
    ], {}, "gmail-digest");

    const result = await callTool("list_inbox_mail", {});
    const view = parseJsonResult(result) as {
      outcomes: { outcome: string; gigKey: string | null }[]; outcomesTotal: number;
      leads: { state: string; gig: { title: string } }[]; leadsTotal: number;
    };
    expect(view.outcomes).toEqual([expect.objectContaining({ outcome: "rejection", messageId: "rejection", gigKey: null })]);
    expect(view.outcomesTotal).toBe(1);
    expect(view.leads).toEqual([expect.objectContaining({ state: "pending", gig: expect.objectContaining({ title: "Staff Engineer" }) })]);
    expect(JSON.stringify(result)).not.toContain("owner@example.test");
    expect(JSON.stringify(result)).not.toContain("mail.google.com");

    const unmatched = parseJsonResult(await callTool("list_inbox_mail", { unmatchedOnly: true })) as { outcomes: unknown[] };
    expect(unmatched.outcomes).toHaveLength(1);
  });
});
