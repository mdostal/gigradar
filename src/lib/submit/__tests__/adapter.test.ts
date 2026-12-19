import { describe, expect, it, vi } from "vitest";
import type { ApplyProfileConfig, DraftContent, Gig } from "../../types.js";
import { getSubmitAdapter, listSubmitAdapters, registerSubmitAdapter, submitReviewedApplication } from "../adapter.js";

const GIG: Gig = { sourceId: "test-source", externalId: "1", title: "x", url: "https://example.test/1" };
const DRAFT: DraftContent = { coverText: "hi", answers: {} };
const APPLY_PROFILE: ApplyProfileConfig = { email: "me@example.test" };

describe("SubmitAdapter registry", () => {
  it("registers and looks up an adapter by id", () => {
    registerSubmitAdapter({
      id: "test-adapter-lookup",
      prepare: async () => { throw new Error("Unexpected browser preparation"); },
    });

    const found = getSubmitAdapter("test-adapter-lookup");
    expect(found?.id).toBe("test-adapter-lookup");
  });

  it("returns undefined for an unregistered id", () => {
    expect(getSubmitAdapter("never-registered")).toBeUndefined();
  });

  it("throws on a duplicate id registration", () => {
    registerSubmitAdapter({ id: "test-adapter-dup", prepare: async () => { throw new Error("Unexpected browser preparation"); } });
    expect(() => registerSubmitAdapter({ id: "test-adapter-dup", prepare: async () => { throw new Error("Unexpected browser preparation"); } })).toThrow(
      /duplicate submit adapter id/,
    );
  });

  it("listSubmitAdapters includes every registered adapter", () => {
    registerSubmitAdapter({ id: "test-adapter-list", prepare: async () => { throw new Error("Unexpected browser preparation"); } });
    expect(listSubmitAdapters().some((a) => a.id === "test-adapter-list")).toBe(true);
  });

  it.each(["vp-engineering.pdf", null, ""] as const)("refuses review attachment %j", async (shown) => {
    const submit = vi.fn();
    const close = vi.fn();
    const attachment = { fileName: "ai-agentic.pdf", data: Buffer.from("fixture"), mediaType: "application/pdf" };
    const adapter = {
      id: "review-mismatch",
      prepare: vi.fn(async () => ({ readResumeFileName: async () => shown, submit, close })),
    };
    await expect(submitReviewedApplication(adapter, GIG, DRAFT, APPLY_PROFILE, attachment)).rejects.toThrow(/refusing to submit/);
    expect(adapter.prepare).toHaveBeenCalledWith(GIG, DRAFT, APPLY_PROFILE, attachment);
    expect(submit).not.toHaveBeenCalled();
    expect(close).toHaveBeenCalledOnce();
  });

  it("with no resume stored, refuses a review screen that shows a preselected file and submits when it shows none", async () => {
    const submit = vi.fn(async () => ({ ok: true as const, confirmation: "confirmed" }));
    const showing = (shown: string | null) => ({ id: "review-no-resume", prepare: async () => ({ readResumeFileName: async () => shown, submit }) });
    await expect(submitReviewedApplication(showing("last-used-resume.pdf"), GIG, DRAFT, APPLY_PROFILE, null)).rejects.toThrow(/expected no resume on the review page, found "last-used-resume.pdf"/);
    expect(submit).not.toHaveBeenCalled();
    await expect(submitReviewedApplication(showing(null), GIG, DRAFT, APPLY_PROFILE, null)).resolves.toMatchObject({ confirmation: "confirmed" });
    expect(submit).toHaveBeenCalledOnce();
  });

  it("submits after reading the expected attachment", async () => {
    const attachment = { fileName: "ai-agentic.pdf", data: Buffer.from("fixture"), mediaType: "application/pdf" };
    const submit = vi.fn(async () => ({ ok: true as const, confirmation: "confirmed" }));
    const adapter = { id: "review-match", prepare: async () => ({ readResumeFileName: async () => attachment.fileName, submit }) };
    await expect(submitReviewedApplication(adapter, GIG, DRAFT, APPLY_PROFILE, attachment)).resolves.toEqual({
      ok: true, confirmation: "confirmed",
    });
    expect(submit).toHaveBeenCalledOnce();
  });
});
