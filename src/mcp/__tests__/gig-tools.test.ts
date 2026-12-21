import { describe, expect, it } from "vitest";
import { saveConfig } from "../../lib/config/save.js";
import { recordInboxMessages } from "../../lib/store/inbox-followups.js";
import { getGig, importApplications, listGigs, recordApplication, recordScan, saveDraft, setDraftStatus, setApplicationStage, setOutcome } from "../../lib/store/index.js";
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
    const byBand = parseJsonResult(await callTool("list_gigs", { band: "in-band" })) as { gigs: { key: string }[]; total: number; nextCursor: string | null };
    expect(byBand.gigs.map((g) => g.key).sort()).toEqual(["braintrust:1", "wellfound:9"]);
    expect(byBand.total).toBe(2);
    expect(byBand.nextCursor).toBeNull();

    const bySource = parseJsonResult(await callTool("list_gigs", { sourceId: "wellfound" })) as { gigs: { key: string }[] };
    expect(bySource.gigs.map((g) => g.key)).toEqual(["wellfound:9"]);

    const bySearch = parseJsonResult(await callTool("list_gigs", { search: "acme" })) as { gigs: { key: string }[] };
    expect(bySearch.gigs.map((g) => g.key)).toEqual(["braintrust:1"]);

    const limited = parseJsonResult(await callTool("list_gigs", { limit: 2 })) as { gigs: unknown[]; total: number; nextCursor: string | null };
    expect(limited.gigs).toHaveLength(2);
    expect(limited.total).toBe(4);
    expect(limited.nextCursor).toEqual(expect.any(String));
  });

  it("hideOutOfBand drops out-of-band gigs; the default keeps every gig", async () => {
    seedGigs();
    const all = parseJsonResult(await callTool("list_gigs")) as { gigs: unknown[]; total: number };
    expect(all.gigs).toHaveLength(listGigs().length);
    expect(all.total).toBe(listGigs().length);
    const hidden = parseJsonResult(await callTool("list_gigs", { hideOutOfBand: true })) as { gigs: { key: string }[] };
    expect(hidden.gigs.map((g) => g.key)).not.toContain("braintrust:2");
    expect(hidden.gigs).toHaveLength(3);
  });

  it("seen window filters by first-seen time", async () => {
    seedGigs();
    expect(parseJsonResult(await callTool("list_gigs", { seen: "24h" }))).toEqual({ gigs: [], total: 0, nextCursor: null });
    expect((parseJsonResult(await callTool("list_gigs", { seen: "7d" })) as { gigs: unknown[] }).gigs).toHaveLength(4);
  });

  it("view today ranks new gigs by pay before score and before applying the limit", async () => {
    seedGigs();
    const today = parseJsonResult(await callTool("list_gigs", { view: "today", hideOutOfBand: false, limit: 1 })) as {
      picks: { key: string }[];
      gigs: { key: string }[];
      total: number;
      nextCursor: string | null;
    };
    expect(today.picks.map((g) => g.key)).toEqual(["braintrust:2", "braintrust:1", "wellfound:9"]);
    expect(today.gigs.map((g) => g.key)).toEqual(["braintrust:2"]);
    expect(today.total).toBe(4);
    expect(today.nextCursor).toEqual(expect.any(String));
  });

  it("pages in a stable order with short rows and caps the default response size", async () => {
    const bigDescription = "Detailed role description. ".repeat(200);
    const gigs = Array.from({ length: 120 }, (_, i) => ({
      ...makeGig({
        sourceId: "braintrust",
        externalId: String(i + 1).padStart(3, "0"),
        title: `Role ${i + 1}`,
        company: `Company ${i + 1}`,
        description: bigDescription,
      }),
      tier: "green" as const,
      matchBand: "in-band" as const,
    }));
    recordScan([{ sourceId: "braintrust", gigs }], { now: "2026-12-14T12:00:00.000Z" });

    // Default response: capped at 50 short rows, no description, well under 50 KB.
    const defaultRaw = await callTool("list_gigs");
    const defaultText = ((defaultRaw.content as { text: string }[])[0])!.text;
    expect(defaultText.length).toBeLessThan(50_000);

    const first = JSON.parse(defaultText) as { gigs: Record<string, unknown>[]; total: number; nextCursor: string | null };
    expect(first.total).toBe(120);
    expect(first.gigs).toHaveLength(50);
    expect(first.nextCursor).toEqual(expect.any(String));
    expect(first.gigs[0]).not.toHaveProperty("description");
    expect(first.gigs[0]).toMatchObject({
      key: "braintrust:001",
      title: "Role 1",
      company: "Company 1",
      sourceId: "braintrust",
      tier: "green",
      matchBand: "in-band",
      status: "new",
    });

    // Walk all pages with an explicit limit and verify stable, non-overlapping order covering all 120 keys.
    const seenKeys: string[] = [];
    let cursor: string | undefined;
    let pages = 0;
    do {
      const page = parseJsonResult(await callTool("list_gigs", { limit: 35, ...(cursor ? { cursor } : {}) })) as {
        gigs: { key: string }[];
        total: number;
        nextCursor: string | null;
      };
      expect(page.total).toBe(120);
      seenKeys.push(...page.gigs.map((g) => g.key));
      cursor = page.nextCursor ?? undefined;
      pages++;
    } while (cursor);

    expect(pages).toBe(4);
    expect(seenKeys).toHaveLength(120);
    expect(new Set(seenKeys).size).toBe(120);
    expect(seenKeys).toEqual([...seenKeys].sort());

    // Explicit includeDescription: true includes the description.
    const withDesc = parseJsonResult(await callTool("list_gigs", { limit: 1, includeDescription: true })) as {
      gigs: { description?: string }[];
    };
    expect(withDesc.gigs[0]?.description).toBe(bigDescription);

    // Malformed cursor returns a clean tool error.
    expectToolError(await callTool("list_gigs", { cursor: "not-a-valid-cursor" }));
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

  it("update_gig_status refuses 'ignored' with no or a blank reason and leaves the gig unchanged", async () => {
    seedGigs();
    for (const args of [{}, { reason: "" }, { reason: "   " }]) {
      const message = expectToolError(await callTool("update_gig_status", { key: "braintrust:1", status: "ignored", ...args }));
      expect(message).toContain("A reason is required to ignore a gig: pass reason (for example 'Not a fit: hands-on coding role').");
    }
    expect(getGig("braintrust:1")).toMatchObject({ status: "new", outcomeNote: null });
  });

  it("bulk_update_gig_status refuses 'ignored' with no reason before updating any gig", async () => {
    seedGigs();
    const message = expectToolError(await callTool("bulk_update_gig_status", { keys: ["braintrust:1", "wellfound:9"], status: "ignored" }));
    expect(message).toContain("A reason is required to ignore a gig");
    expect(getGig("braintrust:1")?.status).toBe("new");
    expect(getGig("wellfound:9")?.status).toBe("new");
  });

  it("other statuses still need no reason", async () => {
    seedGigs();
    for (const status of ["applied", "interview", "archived", "new"]) {
      parseJsonResult(await callTool("update_gig_status", { key: "braintrust:1", status }));
      expect(getGig("braintrust:1")?.status).toBe(status);
    }
    parseJsonResult(await callTool("bulk_update_gig_status", { keys: ["wellfound:9"], status: "archived" }));
    expect(getGig("wellfound:9")?.status).toBe("archived");
  });

  it("update_gig_status and bulk_update_gig_status keep the reason as the outcome note", async () => {
    seedGigs();
    const one = parseJsonResult(
      await callTool("update_gig_status", { key: "braintrust:1", status: "ignored", reason: "  Rate too low  " }),
    ) as { status: string; outcomeNote: string | null };
    expect(one).toMatchObject({ status: "ignored", outcomeNote: "Rate too low" });

    parseJsonResult(await callTool("bulk_update_gig_status", { keys: ["wellfound:9"], status: "ignored", reason: "Onsite only" }));
    expect(getGig("wellfound:9")?.outcomeNote).toBe("Onsite only");

    // No reason leaves an existing note alone.
    parseJsonResult(await callTool("update_gig_status", { key: "braintrust:1", status: "new" }));
    expect(getGig("braintrust:1")?.outcomeNote).toBe("Rate too low");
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
    expect(view.outcomes).toEqual([expect.objectContaining({ outcome: "rejection", messageId: "rejection", gigKey: null, match: "unmatched" })]);
    expect(view.outcomesTotal).toBe(1);
    expect(view.leads).toEqual([expect.objectContaining({ state: "pending", gig: expect.objectContaining({ title: "Staff Engineer" }) })]);
    expect(JSON.stringify(result)).not.toContain("owner@example.test");
    expect(JSON.stringify(result)).not.toContain("mail.google.com");

    const unmatched = parseJsonResult(await callTool("list_inbox_mail", { unmatchedOnly: true })) as { outcomes: unknown[] };
    expect(unmatched.outcomes).toHaveLength(1);
  });

  it("links each outcome to its gig, labels a receipt a receipt and keeps newsletters out of interview and assessment (#556)", async () => {
    seedGigs();
    recordScan([{
      sourceId: "example-board",
      gigs: [
        { ...makeGig({ sourceId: "example-board", externalId: "4000001", title: "Staff Platform Engineer", company: "Example Robotics", url: "https://job-boards.greenhouse.io/examplerobotics/jobs/4000001" }), tier: "green" },
        { ...makeGig({ sourceId: "example-board", externalId: "northwind", title: "Head of Data", company: "Northwind", url: "https://jobs.lever.co/northwind/1111" }), tier: "green" },
        { ...makeGig({ sourceId: "example-board", externalId: "contoso", title: "Growth Advisor", company: "Contoso", url: "https://contoso.example/careers/growth" }), tier: "green" },
      ],
    }]);
    // Every message here is invented.
    const at = (day: number) => Date.parse(`2026-11-${String(day).padStart(2, "0")}T00:00:00Z`);
    recordInboxMessages("owner@example.test", [
      {
        id: "rejection", threadId: "t-rejection", receivedAt: at(2),
        sender: "Example Robotics <no-reply@us.greenhouse-mail.io>", subject: "Update from Example Robotics",
        body: "Thank you for your interest. Unfortunately we will not be moving forward with your application.\nRole: https://job-boards.greenhouse.io/examplerobotics/jobs/4000001",
      },
      {
        id: "receipt", threadId: "t-receipt", receivedAt: at(3),
        sender: "Acme Careers <careers@acme.example>", subject: "Thank you for applying for Fractional CTO at Acme",
        body: "We received your application. If your background is a match, we'd like to schedule an interview with you.",
      },
      {
        id: "interview", threadId: "t-interview", receivedAt: at(4),
        sender: "Northwind <no-reply@hire.lever.co>", subject: "Interview invitation: Head of Data at Northwind",
        body: "We'd like to schedule an interview with you. Please book a time that suits you.",
      },
      {
        id: "assessment", threadId: "t-assessment", receivedAt: at(5),
        sender: "Contoso Talent <talent@contoso.example>", subject: "Your Growth Advisor application at Contoso",
        body: "Thanks for your interest in the role. Please complete the coding test within 5 days.",
      },
      {
        id: "newsletter-list", threadId: "t-newsletter-list", receivedAt: at(6), mailingList: true,
        sender: "Hiring Weekly <hello@hiringweekly.example>", subject: "Interview invitation season: Head of Data at Northwind",
        body: "We'd like to invite you to interview practice. Please complete the coding test within 5 days to warm up.",
      },
      {
        id: "newsletter-service", threadId: "t-newsletter-service", receivedAt: at(7),
        sender: "Career Notes <careernotes@substack.com>", subject: "Could you share your availability for an interview?",
        body: "Please book an interview with yourself this week, and complete the coding test within 5 days.",
      },
    ], {}, "gmail-digest");

    const view = parseJsonResult(await callTool("list_inbox_mail", {})) as {
      outcomes: { messageId: string; outcome: string; gigKey: string | null; match: string }[];
    };
    expect(view.outcomes.map(({ messageId, outcome, gigKey, match }) => ({ messageId, outcome, gigKey, match }))).toEqual([
      { messageId: "assessment", outcome: "assessment", gigKey: "example-board:contoso", match: "matched" },
      { messageId: "interview", outcome: "interview", gigKey: "example-board:northwind", match: "matched" },
      { messageId: "receipt", outcome: "receipt", gigKey: "braintrust:1", match: "matched" },
      { messageId: "rejection", outcome: "rejection", gigKey: "example-board:4000001", match: "matched" },
    ]);
  });
});

it("reports corrected decisions and advanced platform pulls in both MCP reports", async () => {
  seedGigs();
  const at = "2026-11-03T10:00:00.000Z";
  for (const gigKey of ["braintrust:1", "braintrust:2", "braintrust:3", "wellfound:9"]) {
    recordApplication({ gigKey, submittedAt: at, channel: "manual", resumeUsed: null, answersUsed: null, confirmation: null });
  }
  setApplicationStage("braintrust:1", "proposed", { source: "tracker", at });
  setApplicationStage("braintrust:1", "rejected", { source: "tracker", evidence: "Not selected", at });
  setOutcome("braintrust:1", "client-pulled", null, { learnedFrom: "mail", at });
  setOutcome("braintrust:2", "scope-removed", null, { learnedFrom: "mail", at });
  setOutcome("braintrust:3", "filled", null, { learnedFrom: "mail", at });
  setOutcome("wellfound:9", "rejected", null, { learnedFrom: "mail", at });
  recordScan([{ sourceId: "catalant", gigs: [makeGig({ sourceId: "catalant", externalId: "4", title: "Consultant" })] }]);
  recordApplication({ gigKey: "catalant:4", submittedAt: at, channel: "manual", resumeUsed: null, answersUsed: null, confirmation: null });
  setOutcome("catalant:4", "archived-inactive", null, { learnedFrom: "mail", at });
  const metrics = parseJsonResult(await callTool("get_metrics", { range: "all" }));
  expect(metrics).toMatchObject({ stagesReached: { rejected: 1 } });
  const weekly = parseJsonResult(await callTool("get_weekly_review", { week: "2026-11-02" }));
  expect(weekly).toHaveProperty("summary.schedule.state");
  for (const report of [metrics, weekly]) {
    expect(report).toMatchObject({
      outcomeCounts: { rejected: 1, client_pulled: 1, scope_removed: 1, archived_inactive: 1, filled: 1, withdrawn: 0 },
      platformPullRates: expect.arrayContaining([
        expect.objectContaining({ platform: "braintrust", applications: 3, pulls: 2, pullRate: 2 / 3, advancedPullRate: 1 }),
        expect.objectContaining({ platform: "catalant", pullRate: 1 }),
        expect.objectContaining({ platform: "wellfound", pullRate: 0, advancedPullRate: null }),
      ]),
    });
  }
});

it("pins owner levels through rescans and apply saves, recomputing only active rule rows", async () => {
  const first = { id: "first", label: "First", unbanded: "include" };
  const second = { id: "second", label: "Second", unbanded: "include" };
  expect(saveConfig(validConfigDoc({ apply: { priorityLevels: [first, second] } })).ok).toBe(true);
  seedGigs();
  const key = "braintrust:1";
  const manual = { key, levelId: "first", reason: "  Owner choice 7  " };
  for (const edit of [{ levelId: "unknown" }, { reason: "" }, { reason: " " }, { reason: "x".repeat(201) }]) {
    expectToolError(await callTool("set_priority_level", { ...manual, ...edit }));
  }
  expect(getGig(key)?.priorityLevelSource).toBeUndefined();
  parseJsonResult(await callTool("set_priority_level", manual));
  parseJsonResult(await callTool("set_priority_level", { ...manual, key: "braintrust:2", levelId: null }));
  recordScan([{ sourceId: "braintrust", gigs: listGigs({ sourceId: "braintrust" }).map((gig) => ({
    ...gig, priorityAssignment: { levelId: "second", reasons: ["from scan"] },
  })) }]);
  expect(getGig(key)).toMatchObject({ priorityLevel: "first", priorityLevelSource: "manual" });
  parseJsonResult(await callTool("update_gig_status", { key: "wellfound:9", status: "archived" }));
  const result = parseJsonResult(await callTool("save_config_section", { apply: { priorityLevels: [second, first] } }));
  expect(result).toMatchObject({ levelsRecomputed: 1 });
  expect(getGig("wellfound:9")?.priorityLevelSource).toBeUndefined();
  expect(getGig("braintrust:2")).toMatchObject({ priorityLevel: null, priorityLevelSource: "manual" });
  expect(getGig("braintrust:3")).toMatchObject({ priorityLevel: "second", priorityLevelSource: "rule" });
  const pinned = { key, priorityLevel: "first", priorityReasons: [manual.reason] };
  expect(parseJsonResult(await callTool("get_gig", { key }))).toMatchObject({ ...pinned, priorityLevelSource: "manual" });
  expect(parseJsonResult(await callTool("list_gigs"))).toMatchObject({ gigs: expect.arrayContaining([expect.objectContaining(pinned)]) });
});
