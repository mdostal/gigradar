import { describe, expect, it, vi } from "vitest";
import type { StageHistoryEntry, StoredGig } from "../store/index.js";
import { computeApplicationAnalytics } from "./application-analytics.js";
import { analyticsMinimum, withApplicationDimensions } from "./application-dimensions.js";
import { analyzeFeedback } from "./feedback-analysis.js";

const { credential, generate } = vi.hoisted(() => ({
  credential: vi.fn(),
  generate: vi.fn(),
}));
vi.mock("ai", async (importOriginal) => ({
  ...await importOriginal<typeof import("ai")>(),
  generateText: generate,
}));
vi.mock("../config/env-store.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../config/env-store.js")>(),
  resolveLlmCredential: credential,
}));

const now = Date.parse("2026-12-01T12:00:00Z");
const ago = (days: number) => new Date(now - days * 86_400_000).toISOString();
const gig: StoredGig = {
  key: "board:one", externalId: "one", sourceId: "board", title: "Senior Platform Engineer",
  url: "https://jobs.lever.co/example/one", employmentType: "contract", matchedGroupIds: ["platform", "infra", "infra"],
  rate: { max: 160, unit: "hour" }, firstSeen: ago(20), lastSeen: ago(1), status: "archived",
  unavailableSince: null, reappearedAt: null, outcomeReason: "rejected", outcomeNote: "The rate was above our budget.",
};
const applications = withApplicationDimensions([
  { gigKey: gig.key, sourceId: "board", channel: "manual", resumeUsed: "platform", submittedAt: ago(10), dateKnown: true, lastInboundMessageAt: null, repliedSinceInbound: null, stage: "rejected", stageUpdatedAt: ago(1) },
  { gigKey: "board:two", sourceId: "board", channel: "manual", resumeUsed: null, submittedAt: ago(4), dateKnown: true, lastInboundMessageAt: null, repliedSinceInbound: null, stage: "applied", stageUpdatedAt: ago(4) },
  { gigKey: "mail:one", sourceId: "mail", channel: "mail", resumeUsed: null, submittedAt: ago(3), dateKnown: true, lastInboundMessageAt: null, repliedSinceInbound: null, stage: "applied", stageUpdatedAt: ago(3) },
], [gig]);
const stage = (id: number, toStage: StageHistoryEntry["toStage"], daysAgo: number, event?: string): StageHistoryEntry => ({
  id, gigKey: gig.key, kind: event ? "event" : "stage", event: event ?? null,
  fromStage: "applied", toStage, at: ago(daysAgo), evidence: null, learnedFrom: "tracker",
});

describe("application analytics", () => {
  it("deduplicates milestones, uses the earliest response, and ranks only eligible groups", () => {
    const history = [
      stage(1, "offer", -1), stage(2, "screen", 5), stage(3, "interview", 2), stage(4, "rejected", 1),
      stage(5, "applied", 9, "application-viewed"), stage(6, "screen", 11),
      stage(7, "screen", 6), stage(8, "screen", 8, "resume downloaded"),
    ];
    const analytics = computeApplicationAnalytics(applications, history, "30d", now, analyticsMinimum({ applicationAnalytics: { minimumApplications: 2 } }));
    expect(analytics.dimensions.channel).toMatchObject([
      { label: "manual", applied: 2, viewed: 1, responded: 1, screen: 1, interview: 1, offer: 0, rejected: 1,
        rank: 1, responseTime: { medianDays: 4, samples: 1 }, rejectionTime: { medianDays: 9, samples: 1 } },
      { label: "mail", applied: 1, responded: 0, smallSample: true, rank: null,
        responseTime: { medianDays: null, samples: 0 } },
    ]);
    expect(analytics.dimensions.ats).toEqual(expect.arrayContaining([expect.objectContaining({ label: "lever" })]));
    expect(analytics.dimensions.resume.some((b) => b.label === "platform")).toBe(true);
    expect(analytics.dimensions.source.some((b) => b.label === "board")).toBe(true);
    expect(analytics.dimensions.seniority.some((b) => b.label === "Senior / Lead")).toBe(true);
    expect(analytics.dimensions.payBand.some((b) => b.label === "$150 to under $200/hour")).toBe(true);
    expect(analytics.dimensions.engagement.some((b) => b.label === "contract")).toBe(true);
    expect(analytics.dimensions.roleGroup).toEqual(expect.arrayContaining([
      expect.objectContaining({ label: "infra", applied: 1 }), expect.objectContaining({ label: "platform", applied: 1 }),
    ]));
    expect(analytics.weekly.current).toEqual({ applied: 2, firstResponses: 1, firstAdvances: 1, firstRejections: 1 });
    expect(analytics.weekly.previous).toEqual({ applied: 1, firstResponses: 0, firstAdvances: 0, firstRejections: 0 });
    expect(analytics.weekly.progress.find((item) => item.dimension === "channel")?.working).toContain("manual");
    expect(computeApplicationAnalytics(applications, history, "7d", now, 2).dimensions.channel.find((bucket) => bucket.label === "manual")?.advanced).toBe(0);
  });

  it("counts feedback locally with no model credential", async () => {
    credential.mockReturnValue(undefined);
    expect(await analyzeFeedback([gig.outcomeNote!, "Not selected"], "We required more hands-on experience."))
      .toEqual({ status: "no-credential", themes: [], counts: [
        { reason: "Compensation", count: 1 }, { reason: "Experience or qualifications", count: 1 },
        { reason: "No recognized reason", count: 1 },
      ] });
    expect(generate).not.toHaveBeenCalled();
  });

  it("adds model themes without replacing local counts", async () => {
    credential.mockReturnValue({ kind: "api-key", provider: "openai", value: "fixture-key" });
    generate.mockResolvedValueOnce({ output: { themes: ["Compensation exceeded the budget"] } });
    const result = await analyzeFeedback([gig.outcomeNote!]);
    expect(result).toEqual({
      status: "analyzed",
      counts: [{ reason: "Compensation", count: 1 }],
      themes: ["Compensation exceeded the budget"],
    });
    expect(generate).toHaveBeenCalledWith(expect.objectContaining({ prompt: expect.stringContaining(gig.outcomeNote!) }));
  });
});
