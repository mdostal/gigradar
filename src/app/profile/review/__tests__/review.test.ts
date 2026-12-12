// The consolidation review queue page (PANT-2180): every candidate shows its
// provenance, an edit keeps the candidate's kind, and the Server Actions
// return engine errors as messages. Every name here is invented.
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

const decideMock = vi.fn();
vi.mock("@/lib/episodes/consolidate", () => ({
  decideConsolidationProposals: (...args: unknown[]) => decideMock(...args),
  runConsolidation: vi.fn(),
}));
vi.mock("@/lib/config/save", () => ({ readRawConfig: () => ({}) }));

import type { ConsolidationProposal } from "@/lib/store/episodes";
import { decideReviewAction } from "../actions";
import { parseEditedPayload, provenanceLine, ReviewClient } from "../review-client";

const proposal: ConsolidationProposal = {
  id: 7,
  episodeId: 3,
  kind: "person",
  dedupeKey: "person:robin@acme.test",
  label: "Robin Vale, VP Engineering at Acme Robotics",
  payload: { kind: "person", name: "Robin Vale", email: "robin@acme.test", role: "VP Engineering", company: "Acme Robotics" },
  provenance: {
    episodeId: 3, source: "circleback", externalId: "m1", occurredAt: "2026-12-01T10:00:00Z", title: "Intro call",
    passage: "Robin Vale (VP Engineering, Acme Robotics)", filePath: null, extractor: "rules",
  },
  status: "proposed",
  result: null,
  createdAt: "2026-12-02T00:00:00Z",
  decidedAt: null,
};

describe("review queue", () => {
  it("shows each candidate with the episode and passage it rests on, and approve / edit / dismiss", () => {
    const html = renderToStaticMarkup(createElement(ReviewClient, { initial: [proposal] }));
    expect(html).toContain("Robin Vale, VP Engineering at Acme Robotics");
    expect(html).toContain("circleback · Intro call · 2026-12-01 · read by rules");
    expect(html).toContain("Robin Vale (VP Engineering, Acme Robotics)");
    for (const label of [">Approve<", ">Edit<", ">Dismiss<", ">Approve all<"]) expect(html).toContain(label);
  });

  it("says so when nothing waits", () => {
    expect(renderToStaticMarkup(createElement(ReviewClient, { initial: [] }))).toContain("Nothing waiting for review");
  });

  it("names an agent extraction and a file", () => {
    expect(provenanceLine({ ...proposal.provenance, extractor: "agent", filePath: "notes/panel.md" })).toMatch(/notes\/panel\.md · read by an agent$/);
  });

  it("accepts an edit only when it keeps the kind", () => {
    expect(parseEditedPayload('{"kind":"person","name":"Robin Vale","role":"CTO"}', "person")).toMatchObject({ role: "CTO" });
    expect(() => parseEditedPayload('{"kind":"story","title":"x"}', "person")).toThrow(/keep kind "person"/);
    expect(() => parseEditedPayload("[]", "person")).toThrow(/JSON object/);
  });

  it("passes a decision through and returns an engine error as a message", async () => {
    decideMock.mockReturnValueOnce({ approved: [], dismissed: [7], errors: [] });
    expect(await decideReviewAction({ dismiss: [7] })).toEqual({ ok: true, data: { approved: [], dismissed: [7], errors: [] } });
    expect(decideMock).toHaveBeenCalledWith({ dismiss: [7] });
    vi.spyOn(console, "error").mockImplementation(() => {});
    decideMock.mockImplementationOnce(() => {
      throw new Error("No proposal 9");
    });
    expect(await decideReviewAction({ approve: [9] })).toMatchObject({ ok: false, error: expect.stringContaining("No proposal 9") });
  });
});
