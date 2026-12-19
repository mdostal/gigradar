// The apply-loop MCP tools (PANT-1869): queue a gig, read the overview,
// answer a waiting question. Real server over InMemoryTransport, real temp
// store, invented data.
import { describe, expect, it } from "vitest";
import { listApplicantAnswers } from "../../lib/store/answers.js";
import { completeApplyItem, claimNextApplyItem, raiseNeedsAnswer, recordScan } from "../../lib/store/index.js";
import { saveConfig } from "../../lib/config/save.js";
import { getDailyBrief } from "../../lib/store/daily-briefs.js";
import { callTool, connectedClient, expectToolError, makeGig, parseJsonResult, useIsolatedGigradarHome, validConfigDoc } from "./mcp-test-helpers.js";

useIsolatedGigradarHome();

const QUESTION = "Will you now or in the future require visa sponsorship?";

function seed(): string {
  recordScan([{ sourceId: "example-board", gigs: [
    makeGig({ sourceId: "example-board", externalId: "4000001", title: "Staff Platform Engineer", company: "Example Robotics", url: "https://job-boards.greenhouse.io/examplerobotics/jobs/4000001" }),
  ] }]);
  return "example-board:4000001";
}

describe("apply tools", () => {
  it("enqueue_application queues a gig once and list_apply_queue shows it", async () => {
    saveConfig(validConfigDoc() as never);
    const gigKey = seed();
    const { client, close } = await connectedClient();
    try {
      const first = parseJsonResult(await client.callTool({ name: "enqueue_application", arguments: { gigKey } })) as { created: boolean; item: { platform: string } };
      const again = parseJsonResult(await client.callTool({ name: "enqueue_application", arguments: { gigKey } })) as { created: boolean };
      expect(first).toMatchObject({ created: true, item: { platform: "greenhouse", state: "queued" } });
      expect(again.created).toBe(false);
      expect(parseJsonResult(await client.callTool({ name: "list_apply_queue", arguments: { platform: "greenhouse" } }))).toMatchObject([{ gigKey, role: "Staff Platform Engineer" }]);
    } finally {
      await close();
    }
  });

  it("enqueue_application reports an unknown gig as an error", async () => {
    const { client, close } = await connectedClient();
    try {
      const result = await client.callTool({ name: "enqueue_application", arguments: { gigKey: "nope:1" } });
      expect(result.isError).toBe(true);
    } finally {
      await close();
    }
  });

  it("enqueue_application under the default research gate: a listing it could not read queues nothing (PANT-2754)", async () => {
    // No researchGate in config: "required". Tests read no live page, so the read fails.
    saveConfig(validConfigDoc({ researchGate: undefined }) as never);
    const gigKey = seed();
    const { client, close } = await connectedClient();
    try {
      const blocked = parseJsonResult(await client.callTool({ name: "enqueue_application", arguments: { gigKey } }));
      expect(blocked).toMatchObject({ blocked: true, research: { allowed: false, mode: "required", status: "failed", dossier: { facts: [] } } });
      expect(parseJsonResult(await client.callTool({ name: "list_apply_queue", arguments: {} }))).toEqual([]);

      const bypass = parseJsonResult(await client.callTool({ name: "bypass_research_gate", arguments: { subjectKind: "gig", subjectKey: gigKey, reason: "Read the posting myself; it is open." } }));
      expect(bypass).toMatchObject({ allowed: true, status: "bypassed", dossier: { bypassReason: "Read the posting myself; it is open." } });
      expect(parseJsonResult(await client.callTool({ name: "enqueue_application", arguments: { gigKey } }))).toMatchObject({ created: true });
    } finally {
      await close();
    }
  });

  it("enqueue_application under an advisory research gate queues the gig and passes the warning on", async () => {
    saveConfig(validConfigDoc({ researchGate: { applicationsMode: "advisory" } }) as never);
    const gigKey = seed();
    const { client, close } = await connectedClient();
    try {
      const queued = parseJsonResult(await client.callTool({ name: "enqueue_application", arguments: { gigKey } })) as { created: boolean; researchWarnings: string[] };
      expect(queued.created).toBe(true);
      expect(queued.researchWarnings.join(" ")).toMatch(/research/i);
    } finally {
      await close();
    }
  });

  it("answer_needed saves the answer, closes the item, requeues the waiting gig and does not echo the answer", async () => {
    saveConfig(validConfigDoc() as never);
    const gigKey = seed();
    const { client, close } = await connectedClient();
    try {
      await client.callTool({ name: "enqueue_application", arguments: { gigKey } });
      const claimed = claimNextApplyItem({ platform: "greenhouse", lane: "t" });
      raiseNeedsAnswer({ question: QUESTION, kind: "select", options: ["Yes", "No"], gigKey, platform: "greenhouse" });
      completeApplyItem(claimed!.id, { status: "needs-answer", lane: "t" });

      const open = parseJsonResult(await client.callTool({ name: "list_needs_answer", arguments: {} })) as { items: { id: number; question: string }[]; total: number; nextCursor: string | null };
      expect(open.items).toMatchObject([{ question: QUESTION, gigs: [{ gigKey }] }]);
      expect(open.total).toBe(1);
      expect(open.nextCursor).toBeNull();
      const overview = parseJsonResult(await client.callTool({ name: "get_apply_overview", arguments: {} })) as { platforms: unknown[]; needsAnswer: unknown[] };
      expect(overview.platforms).toMatchObject([{ platform: "greenhouse", parked: 1 }]);
      expect(overview.needsAnswer).toHaveLength(1);

      const raw = await client.callTool({ name: "answer_needed", arguments: { id: open.items[0]!.id, answer: "no", topic: "visa-sponsorship" } });
      expect(JSON.stringify(raw)).not.toMatch(/"answer"/);
      expect(parseJsonResult(raw)).toMatchObject({ status: "answered", topic: "visa-sponsorship", requeued: [{ gigKey, platform: "greenhouse" }] });
      expect(listApplicantAnswers().map((a) => [a.topic, a.answer])).toEqual([["visa-sponsorship", "No"]]);
      expect(parseJsonResult(await client.callTool({ name: "list_needs_answer", arguments: {} }))).toEqual({ items: [], total: 0, nextCursor: null });
      expect(parseJsonResult(await client.callTool({ name: "list_apply_queue", arguments: { state: "queued" } }))).toMatchObject([{ gigKey }]);
    } finally {
      await close();
    }
  });

  it("shares browser observations with the queue and ignores retries after the owner answers", async () => {
    const gigKey = seed();
    const { client, close } = await connectedClient();
    try {
      const platform = "greenhouse";
      const observedAt = new Date().toISOString();
      const report = (reportId: string, result: Record<string, unknown>) =>
        client.callTool({ name: "report_browser_apply", arguments: { reportId, platform, observedAt, result } });
      const overview = async () => parseJsonResult(await client.callTool({ name: "get_apply_overview", arguments: {} }));
      await client.callTool({ name: "enqueue_application", arguments: { gigKey } });
      const question = {
        status: "needs-answer", gigKey, reserveSlots: 3,
        questions: [{ label: QUESTION, kind: "select", options: ["Yes", "No"] }],
      };
      expect(parseJsonResult(await report("question", question))).toMatchObject({ replayed: false });
      const open = parseJsonResult(await client.callTool({ name: "list_needs_answer", arguments: {} })) as { items: { id: number }[] };
      expect(await overview()).toMatchObject({
        needsAnswer: [{ question: QUESTION, options: ["Yes", "No"], gigs: [{ gigKey, url: expect.stringContaining("/4000001") }] }],
        platforms: [{ platform, parked: 1, reserveSlots: 3 }],
      });
      await client.callTool({ name: "answer_needed", arguments: { id: open.items[0]!.id, answer: "Yes" } });
      expect(parseJsonResult(await report("question", question))).toMatchObject({ replayed: true });
      expect(await overview()).toMatchObject({ needsAnswer: [], platforms: [{ platform, queued: 1 }] });

      const saved = await client.callTool({
        name: "report_browser_apply",
        arguments: { reportId: "filled", observedAt: new Date().toISOString(), platform, result: { status: "filled", gigKey } },
      });
      expect(parseJsonResult(saved)).toMatchObject({ replayed: false });
      expect(parseJsonResult(await report("limited", { status: "rate-limited", reserveSlots: 0 }))).toMatchObject({ replayed: false });
      expect(await overview()).toMatchObject({
        awaitingSend: [{ gigKey, lastStatus: "filled" }],
        platforms: [{ platform, holdUntil: expect.any(String), reserveSlots: 0 }],
      });
    } finally {
      await close();
    }
  });

  it("report_browser_apply clamps an observation a few minutes ahead of this clock, and refuses one far ahead", async () => {
    const report = (reportId: string, aheadMs: number) => callTool("report_browser_apply", {
      reportId, platform: "greenhouse", observedAt: new Date(Date.now() + aheadMs).toISOString(), result: { status: "rate-limited" },
    });
    expect(parseJsonResult(await report("skewed", 3 * 60_000))).toMatchObject({ replayed: false });
    expect(expectToolError(await report("future", 60 * 60_000))).toContain("in the future");
  });

  it("the read tools answer on an empty store", async () => {
    const { client, close } = await connectedClient();
    try {
      expect(parseJsonResult(await client.callTool({ name: "list_apply_attempts", arguments: {} }))).toEqual([]);
      expect(parseJsonResult(await client.callTool({ name: "list_consents", arguments: {} }))).toEqual([]);
      expect(parseJsonResult(await client.callTool({ name: "get_apply_overview", arguments: {} }))).toMatchObject({ platforms: [], needsAnswer: [], needsHuman: [] });
    } finally {
      await close();
    }
  });
});

describe("get_daily_brief (PANT-1910)", () => {
  it("returns each line's top list and actions, reads a dailyBrief setting, and stores nothing", async () => {
    saveConfig(validConfigDoc({ dailyBrief: { size: 1 } }) as never);
    recordScan([{ sourceId: "example-board", gigs: [
      makeGig({ sourceId: "example-board", externalId: "1", title: "Fractional CTO", company: "Example Robotics", matchedGroupIds: ["g1"], matchedGroupScores: { g1: 0.9 }, rate: { min: 150, unit: "hour" }, closesAt: "2099-01-31" }),
      makeGig({ sourceId: "example-board", externalId: "2", title: "Interim VP Engineering", matchedGroupIds: ["g1"], matchedGroupScores: { g1: 0.3 } }),
    ] }]);
    raiseNeedsAnswer({ question: QUESTION, kind: "select", options: ["Yes", "No"], gigKey: "example-board:1", platform: "greenhouse" });
    const { client, close } = await connectedClient();
    try {
      const all = parseJsonResult(await client.callTool({ name: "get_daily_brief", arguments: {} })) as { lines: { localDay: string }[] };
      expect(all.lines).toMatchObject([{
        line: { id: "g1", label: "Group 1" },
        timezone: "America/Chicago",
        stored: false,
        top: [{ gigKey: "example-board:1", title: "Fractional CTO", closesAt: "2099-01-31", fit: 0.9, currentStatus: "new" }],
        actions: [{ kind: "question", title: QUESTION, question: { options: ["Yes", "No"] } }],
        activity: { sent: [], replies: [], rejections: [] },
      }]);
      expect(parseJsonResult(await client.callTool({ name: "get_daily_brief", arguments: { groupId: "g1" } }))).toMatchObject({ lines: [{ line: { id: "g1" } }] });
      expect(getDailyBrief(all.lines[0]!.localDay, "g1")).toBeUndefined();
      expect((await client.callTool({ name: "get_daily_brief", arguments: { groupId: "nope" } })).isError).toBe(true);
    } finally {
      await close();
    }
  });
});
