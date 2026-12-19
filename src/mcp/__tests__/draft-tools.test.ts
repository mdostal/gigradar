import { beforeEach, describe, expect, it, vi } from "vitest";

// The LLM-backed generators and the credential lookup are mocked: these
// tests pin the MCP tools' own behaviour (preamble checks, persistence,
// state rules), never a live model call.
const mocks = vi.hoisted(() => ({
  credential: { value: undefined as undefined | { kind: "api-key"; provider: "anthropic"; value: string } },
  stageApplication: vi.fn(),
  generatePrepPacket: vi.fn(),
}));

vi.mock("../../lib/config/env-store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../lib/config/env-store.js")>()),
  resolveLlmCredential: () => mocks.credential.value,
}));
vi.mock("../../lib/apply/runner.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../lib/apply/runner.js")>()),
  stageApplication: mocks.stageApplication,
}));
vi.mock("../../lib/apply/prep.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../lib/apply/prep.js")>()),
  generatePrepPacket: mocks.generatePrepPacket,
}));

import { saveConfig } from "../../lib/config/save.js";
import { getDraft, getGig, getInterviewPrep, recordScan, saveDraft, setDraftStatus } from "../../lib/store/index.js";
import { MISSING_API_KEY_ERROR } from "../tools/drafts.js";
import { callTool, expectToolError, makeGig, parseJsonResult, useIsolatedGigradarHome, validConfigDoc } from "./mcp-test-helpers.js";

useIsolatedGigradarHome();

const KEY = "braintrust:1";

beforeEach(() => {
  mocks.credential.value = undefined;
  mocks.stageApplication.mockReset();
  mocks.generatePrepPacket.mockReset();
  recordScan([{ sourceId: "braintrust", gigs: [{ ...makeGig({ sourceId: "braintrust", externalId: "1", title: "Fractional CTO", company: "Acme" }), tier: "green" }] }]);
});

describe("list_drafts / get_draft", () => {
  it("returns drafts with a gig summary, filterable by status", async () => {
    saveDraft(KEY, { coverText: "Hello", answers: { why: "fit" } });
    const page = parseJsonResult(await callTool("list_drafts")) as { drafts: { gigKey: string; gig: { title: string; company: string } }[]; total: number; nextCursor: string | null };
    expect(page.drafts).toHaveLength(1);
    expect(page.total).toBe(1);
    expect(page.nextCursor).toBeNull();
    expect(page.drafts[0]?.gig).toMatchObject({ title: "Fractional CTO", company: "Acme" });

    expect(parseJsonResult(await callTool("list_drafts", { status: "approved" }))).toEqual({ drafts: [], total: 0, nextCursor: null });

    const draft = parseJsonResult(await callTool("get_draft", { key: KEY })) as { content: { coverText: string } };
    expect(draft.content.coverText).toBe("Hello");
    expect(expectToolError(await callTool("get_draft", { key: "missing:1" }))).toContain("no draft found");
  });
});

describe("generate_draft", () => {
  it("refuses without an LLM key, with the dashboard's own message", async () => {
    saveConfig(validConfigDoc());
    expect(expectToolError(await callTool("generate_draft", { key: KEY }))).toContain(MISSING_API_KEY_ERROR);
    expect(mocks.stageApplication).not.toHaveBeenCalled();
  });

  it("refuses when the config doesn't parse yet", async () => {
    mocks.credential.value = { kind: "api-key", provider: "anthropic", value: "sk-test" };
    expect(expectToolError(await callTool("generate_draft", { key: KEY }))).toContain("incomplete or invalid");
  });

  it("stages via stageApplication() and returns the stored draft, never echoing the key", async () => {
    saveConfig(validConfigDoc());
    mocks.credential.value = { kind: "api-key", provider: "anthropic", value: "sk-test-secret" };
    mocks.stageApplication.mockImplementation(async (r: { gig: { sourceId: string; externalId: string } }) => {
      saveDraft(`${r.gig.sourceId}:${r.gig.externalId}`, { coverText: "Drafted", answers: {} });
    });
    const result = await callTool("generate_draft", { key: KEY, resumeId: "r1" });
    const draft = parseJsonResult(result) as { status: string; content: { coverText: string } };
    expect(draft).toMatchObject({ status: "draft", content: { coverText: "Drafted" } });
    expect(mocks.stageApplication).toHaveBeenCalledWith(expect.objectContaining({ tier: "green" }), expect.anything(), mocks.credential.value, {}, "r1");
    expect(JSON.stringify(result)).not.toContain("sk-test-secret");
  });
});

describe("update_draft_content", () => {
  it("merges cover text and answers while the draft is a draft", async () => {
    saveDraft(KEY, { coverText: "Old", answers: { a: "1", b: "2" } });
    const draft = parseJsonResult(await callTool("update_draft_content", { key: KEY, answers: { b: "two", c: "3" } })) as {
      content: { coverText: string; answers: Record<string, string> };
    };
    expect(draft.content).toMatchObject({ coverText: "Old", answers: { a: "1", b: "two", c: "3" } });

    parseJsonResult(await callTool("update_draft_content", { key: KEY, coverText: "New" }));
    expect(getDraft(KEY)?.content.coverText).toBe("New");
  });

  it("refuses to edit an approved draft (saving would silently un-approve it)", async () => {
    saveDraft(KEY, { coverText: "Old", answers: {} });
    setDraftStatus(KEY, "approved");
    expect(expectToolError(await callTool("update_draft_content", { key: KEY, coverText: "New" }))).toContain('is "approved"');
    expect(getDraft(KEY)).toMatchObject({ status: "approved", content: { coverText: "Old" } });
  });

  it("refuses an empty edit", async () => {
    saveDraft(KEY, { coverText: "Old", answers: {} });
    expect(expectToolError(await callTool("update_draft_content", { key: KEY }))).toContain("coverText and/or answers");
  });
});

describe("set_draft_status and mark_draft_submitted", () => {
  it("approving only changes status: the gig stays 'new' and nothing is submitted", async () => {
    saveDraft(KEY, { coverText: "Hi", answers: {} });
    const draft = parseJsonResult(await callTool("set_draft_status", { key: KEY, status: "approved" })) as { status: string; submittedAt: unknown };
    expect(draft.status).toBe("approved");
    expect(draft.submittedAt).toBeNull();
    expect(getGig(KEY)?.status).toBe("new");
  });

  it("set_draft_status accepts only approved or rejected", async () => {
    saveDraft(KEY, { coverText: "Hi", answers: {} });
    expectToolError(await callTool("set_draft_status", { key: KEY, status: "submitted" }));
    expect(getDraft(KEY)?.status).toBe("draft");
  });

  it("mark_draft_submitted records the user's own submission: draft submitted, gig applied", async () => {
    saveDraft(KEY, { coverText: "Hi", answers: {} });
    setDraftStatus(KEY, "approved");
    const draft = parseJsonResult(await callTool("mark_draft_submitted", { key: KEY })) as { status: string; submittedAt: string };
    expect(draft.status).toBe("submitted");
    expect(draft.submittedAt).toEqual(expect.any(String));
    expect(getGig(KEY)?.status).toBe("applied");

    // A submitted draft can't be re-reviewed; recording it twice is a no-op.
    expect(expectToolError(await callTool("set_draft_status", { key: KEY, status: "rejected" }))).toContain("already");
    expect((parseJsonResult(await callTool("mark_draft_submitted", { key: KEY })) as { status: string }).status).toBe("submitted");
  });

  it("mark_draft_submitted refuses a draft with an automated submission in flight", async () => {
    saveDraft(KEY, { coverText: "Hi", answers: {} });
    setDraftStatus(KEY, "submitting");
    expect(expectToolError(await callTool("mark_draft_submitted", { key: KEY }))).toContain("in flight");
    expect(getDraft(KEY)?.status).toBe("submitting");
  });
});

describe("prep packets", () => {
  const packet = {
    score: 80,
    rationale: "Good fit",
    topStrengths: ["TS"],
    keyGaps: [],
    recommendation: "Apply",
    predictedQuestions: ["Why?"],
    starlaStories: [],
    atsScore: { score: 70, matchedKeywords: [], missingKeywords: [] },
  };

  it("get_prep_packet errors until one exists; generate_prep_packet stores it", async () => {
    expect(expectToolError(await callTool("get_prep_packet", { key: KEY }))).toContain("no prep packet found");

    saveConfig(validConfigDoc());
    mocks.credential.value = { kind: "api-key", provider: "anthropic", value: "sk-test" };
    mocks.generatePrepPacket.mockResolvedValue(packet);
    const stored = parseJsonResult(await callTool("generate_prep_packet", { key: KEY })) as { content: { score: number }; gig: { title: string } };
    expect(stored.content.score).toBe(80);
    expect(stored.gig.title).toBe("Fractional CTO");
    expect(getInterviewPrep(KEY)?.content).toMatchObject({ score: 80 });

    const read = parseJsonResult(await callTool("get_prep_packet", { key: KEY })) as { content: { rationale: string } };
    expect(read.content.rationale).toBe("Good fit");
  });

  it("generate_prep_packet refuses without an LLM key", async () => {
    saveConfig(validConfigDoc());
    expect(expectToolError(await callTool("generate_prep_packet", { key: KEY }))).toContain(MISSING_API_KEY_ERROR);
    expect(mocks.generatePrepPacket).not.toHaveBeenCalled();
  });
});
