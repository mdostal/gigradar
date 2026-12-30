import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Config, Gig } from "../../types.js";
import { closeDb, getDb } from "../../store/db.js";
import { countRecentApplications, recordApplication } from "../../store/applications.js";
import { recordScan } from "../../store/gigs.js";
import { saveDraft, setDraftStatus } from "../../store/drafts.js";
import { setStatus } from "../../store/gigs.js";
import { saveResearchDossier } from "../../store/research.js";
import { listAutoFireDecisions } from "../../store/drafts.js";
import { registerSubmitAdapter } from "../../submit/adapter.js";
import {
  approvedCount,
  checkDailyCapNotExceeded,
  checkDraftContentSanity,
  draftContentProblems,
  checkGigIsFresh,
  checkMatchBandInBand,
  checkNotPaywalled,
  checkTierIsGreen,
  evaluateAutoFire,
  evaluateSubmitFit,
  findAutoFireRule,
  isGraduated,
} from "../autofire.js";

// The research gate (PANT-2754) is tested in src/lib/research/__tests__: off for the tests that fire.
const GATE_OFF = { applicationsMode: "off" } as const;

let tmpDir: string;
let db: DatabaseSync;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gigradar-autofire-test-"));
  db = getDb({ path: path.join(tmpDir, "gigs.db") });
});

afterEach(() => {
  closeDb();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

function makeGig(overrides: Partial<Gig> & { sourceId: string; externalId: string }): Gig {
  return {
    title: "Fractional CTO",
    url: `https://example.test/${overrides.sourceId}/${overrides.externalId}`,
    ...overrides,
  };
}

/** Seeds one gig (with a real tier) and an approved draft for it. */
function seedApprovedDraft(sourceId: string, externalId: string, tier: Gig["tier"]): void {
  recordScan([{ sourceId, gigs: [makeGig({ sourceId, externalId, tier })] }], { db, now: "2026-01-01T00:00:00.000Z" });
  const gigKey = `${sourceId}:${externalId}`;
  saveDraft(gigKey, { coverText: "hi", answers: {} }, { db, now: "2026-01-01T00:00:00.000Z" });
  setDraftStatus(gigKey, "approved", { db, now: "2026-01-01T00:00:00.000Z" });
}

/**
 * group-aware-auto-fire-trust story. Same shape as seedApprovedDraft()
 * above, but stamps `matchedGroupTiers` (and matching `matchedGroupBands`
 * when `matchBand` is given) onto the gig -- what a real multi-group
 * runRadar() scan produces, and what approvedCount()/isGraduated()'s own
 * `groupId` scoping filters on (never the flat `gigs.tier` column for a
 * scoped query).
 */
function seedApprovedDraftForGroups(
  sourceId: string,
  externalId: string,
  matchedGroupTiers: Record<string, Gig["tier"]>,
  opts: { flatTier?: Gig["tier"]; matchBand?: Gig["matchBand"]; matchedGroupBands?: Record<string, Gig["matchBand"]> } = {},
): string {
  recordScan(
    [
      {
        sourceId,
        gigs: [
          makeGig({
            sourceId,
            externalId,
            tier: opts.flatTier,
            matchBand: opts.matchBand,
            matchedGroupTiers: matchedGroupTiers as Gig["matchedGroupTiers"],
            matchedGroupBands: opts.matchedGroupBands as Gig["matchedGroupBands"],
          }),
        ],
      },
    ],
    { db, now: "2026-01-01T00:00:00.000Z" },
  );
  const gigKey = `${sourceId}:${externalId}`;
  saveDraft(gigKey, { coverText: "hi", answers: {} }, { db, now: "2026-01-01T00:00:00.000Z" });
  setDraftStatus(gigKey, "approved", { db, now: "2026-01-01T00:00:00.000Z" });
  return gigKey;
}

function seedDraftWithStatus(
  sourceId: string,
  externalId: string,
  tier: Gig["tier"],
  status: "draft" | "rejected" | "submitted",
): void {
  recordScan([{ sourceId, gigs: [makeGig({ sourceId, externalId, tier })] }], { db, now: "2026-01-01T00:00:00.000Z" });
  const gigKey = `${sourceId}:${externalId}`;
  saveDraft(gigKey, { coverText: "hi", answers: {} }, { db, now: "2026-01-01T00:00:00.000Z" });
  if (status !== "draft") setDraftStatus(gigKey, status, { db, now: "2026-01-01T00:00:00.000Z" });
}

const RULE_3: Config["autoFire"] = {
  rules: [{ sourceId: "src-a", tier: "green", enabled: true, minApprovals: 3, dailyCap: 3 }],
};

describe("approvedCount", () => {
  it("counts approved drafts and submitted drafts that were approved first, never draft/rejected", () => {
    seedDraftWithStatus("src-a", "1", "green", "draft");
    seedDraftWithStatus("src-a", "2", "green", "rejected");
    seedApprovedDraft("src-a", "3", "green");
    seedApprovedDraft("src-a", "4", "green");
    setDraftStatus("src-a:4", "submitted", { db, now: "2026-01-01T00:00:00.000Z" });

    expect(approvedCount("src-a", "green", { db })).toBe(2);
  });

  it("a draft sent with no approval (auto mode, or recorded by hand) does not count toward graduation", () => {
    seedDraftWithStatus("src-a", "1", "green", "submitted");

    expect(approvedCount("src-a", "green", { db })).toBe(0);
  });

  it("only counts drafts for the matching (sourceId, tier) pair", () => {
    seedApprovedDraft("src-a", "1", "green");
    seedApprovedDraft("src-a", "2", "yellow"); // wrong tier
    seedApprovedDraft("src-b", "3", "green"); // wrong source

    expect(approvedCount("src-a", "green", { db })).toBe(1);
  });

  it("returns 0 when nothing has ever been approved for the pair", () => {
    expect(approvedCount("src-a", "green", { db })).toBe(0);
  });

  describe("group-aware-auto-fire-trust story — opts.groupId scoping", () => {
    it("a group-scoped query counts ONLY approvals whose gig was green for that specific group, never another group's approvals for the same sourceId+tier", () => {
      // 3 approvals green for group-a, 1 approval green for group-b -- same
      // sourceId+tier pair throughout. flatTier: "green" on all of them so
      // the UNSCOPED assertion below (which reads the flat gigs.tier column,
      // exactly as it always has) has something real to count.
      seedApprovedDraftForGroups("src-a", "a1", { "group-a": "green" }, { flatTier: "green" });
      seedApprovedDraftForGroups("src-a", "a2", { "group-a": "green" }, { flatTier: "green" });
      seedApprovedDraftForGroups("src-a", "a3", { "group-a": "green" }, { flatTier: "green" });
      seedApprovedDraftForGroups("src-a", "b1", { "group-b": "green" }, { flatTier: "green" });

      expect(approvedCount("src-a", "green", { db, groupId: "group-a" })).toBe(3);
      expect(approvedCount("src-a", "green", { db, groupId: "group-b" })).toBe(1);
      // Unscoped stays exactly what it always was -- every approval for the pair, regardless of group.
      expect(approvedCount("src-a", "green", { db })).toBe(4);
    });

    it("a gig green for MULTIPLE groups counts toward every one of those groups' own scoped queries", () => {
      seedApprovedDraftForGroups("src-a", "both", { "group-a": "green", "group-b": "green" });

      expect(approvedCount("src-a", "green", { db, groupId: "group-a" })).toBe(1);
      expect(approvedCount("src-a", "green", { db, groupId: "group-b" })).toBe(1);
    });
  });
});

describe("isGraduated — the owner's exact worked example (3-approval threshold)", () => {
  it("is false with 2 approvals when minApprovals is 3", () => {
    seedApprovedDraft("src-a", "1", "green");
    seedApprovedDraft("src-a", "2", "green");

    const config = { autoFire: RULE_3 } as Config;
    expect(isGraduated("src-a", "green", config, { db })).toBe(false);
  });

  it("is true once the 3rd approval lands", () => {
    seedApprovedDraft("src-a", "1", "green");
    seedApprovedDraft("src-a", "2", "green");
    seedApprovedDraft("src-a", "3", "green");

    const config = { autoFire: RULE_3 } as Config;
    expect(isGraduated("src-a", "green", config, { db })).toBe(true);
  });

  it("is false for a pair with no configured rule at all, no matter how many approvals exist", () => {
    seedApprovedDraft("src-a", "1", "green");
    seedApprovedDraft("src-a", "2", "green");
    seedApprovedDraft("src-a", "3", "green");

    const config = { autoFire: { rules: [] } } as unknown as Config;
    expect(isGraduated("src-a", "green", config, { db })).toBe(false);
  });

  it("is false when config.autoFire is entirely unset", () => {
    seedApprovedDraft("src-a", "1", "green");
    seedApprovedDraft("src-a", "2", "green");
    seedApprovedDraft("src-a", "3", "green");

    const config = {} as Config;
    expect(isGraduated("src-a", "green", config, { db })).toBe(false);
  });

  it("group-aware-auto-fire-trust story: a group-scoped rule's graduation status is isolated to that group's own approvals -- another group's approvals for the same sourceId+tier never count toward it", () => {
    const scopedRule = { sourceId: "src-a", tier: "green" as const, groupId: "group-b", enabled: true, minApprovals: 2, dailyCap: 3 };
    const config = { autoFire: { rules: [scopedRule] } } as Config;

    // 3 approvals for group-a (well over the threshold) -- must not count toward group-b's rule.
    seedApprovedDraftForGroups("src-a", "a1", { "group-a": "green" });
    seedApprovedDraftForGroups("src-a", "a2", { "group-a": "green" });
    seedApprovedDraftForGroups("src-a", "a3", { "group-a": "green" });
    expect(isGraduated("src-a", "green", config, { db, groupId: "group-b" })).toBe(false);

    // Only once group-b itself accumulates its own 2 approvals does it graduate.
    seedApprovedDraftForGroups("src-a", "b1", { "group-b": "green" });
    expect(isGraduated("src-a", "green", config, { db, groupId: "group-b" })).toBe(false);
    seedApprovedDraftForGroups("src-a", "b2", { "group-b": "green" });
    expect(isGraduated("src-a", "green", config, { db, groupId: "group-b" })).toBe(true);
  });
});

describe("findAutoFireRule", () => {
  it("finds the rule matching (sourceId, tier) exactly", () => {
    const config = { autoFire: RULE_3 } as Config;
    expect(findAutoFireRule("src-a", "green", config)).toEqual(RULE_3!.rules[0]);
  });

  it("returns undefined for a pair with no matching rule", () => {
    const config = { autoFire: RULE_3 } as Config;
    expect(findAutoFireRule("src-a", "yellow", config)).toBeUndefined();
    expect(findAutoFireRule("src-b", "green", config)).toBeUndefined();
  });

  describe("group-aware-auto-fire-trust story — groupId scoping", () => {
    it("an unscoped rule (groupId undefined) still matches ANY groupId passed in -- backward compat", () => {
      const config = { autoFire: RULE_3 } as Config; // RULE_3's rule has no groupId at all
      expect(findAutoFireRule("src-a", "green", config, "group-a")).toEqual(RULE_3!.rules[0]);
      expect(findAutoFireRule("src-a", "green", config, "group-b")).toEqual(RULE_3!.rules[0]);
    });

    it("a rule WITH an explicit groupId only matches that same groupId, never a different one, even for the same sourceId+tier", () => {
      const scopedRule = { sourceId: "src-a", tier: "green" as const, groupId: "group-b", enabled: true, minApprovals: 1, dailyCap: 1 };
      const config = { autoFire: { rules: [scopedRule] } } as Config;

      expect(findAutoFireRule("src-a", "green", config, "group-b")).toEqual(scopedRule);
      expect(findAutoFireRule("src-a", "green", config, "group-a")).toBeUndefined();
      // No groupId passed at all -- a scoped rule must never leak into a groupless lookup.
      expect(findAutoFireRule("src-a", "green", config)).toBeUndefined();
    });

    it("prefers an EXACT (sourceId, tier, groupId) match over a co-existing unscoped rule for the same pair", () => {
      const unscopedRule = { sourceId: "src-a", tier: "green" as const, enabled: true, minApprovals: 3, dailyCap: 3 };
      const scopedRule = { sourceId: "src-a", tier: "green" as const, groupId: "group-b", enabled: true, minApprovals: 1, dailyCap: 1 };
      const config = { autoFire: { rules: [unscopedRule, scopedRule] } } as Config;

      expect(findAutoFireRule("src-a", "green", config, "group-b")).toEqual(scopedRule);
      // A different group falls back to the unscoped rule (still "any group").
      expect(findAutoFireRule("src-a", "green", config, "group-a")).toEqual(unscopedRule);
    });
  });
});

describe("the 4 default checks (design-discussion.md §3.4)", () => {
  it("checkTierIsGreen", () => {
    expect(checkTierIsGreen("green")).toBe(true);
    expect(checkTierIsGreen("yellow")).toBe(false);
    expect(checkTierIsGreen("red")).toBe(false);
    expect(checkTierIsGreen(undefined)).toBe(false);
  });

  it("checkMatchBandInBand -- fails CLOSED on undefined, the deliberate opposite of the display-filter's resolveDisplayBand()", () => {
    expect(checkMatchBandInBand("in-band")).toBe(true);
    expect(checkMatchBandInBand("near-band")).toBe(false);
    expect(checkMatchBandInBand("out-of-band")).toBe(false);
    expect(checkMatchBandInBand(undefined)).toBe(false);
  });

  it("checkDraftContentSanity rejects empty/too-short/refusal-shaped content", () => {
    expect(checkDraftContentSanity({ coverText: "", answers: {} })).toBe(false);
    expect(checkDraftContentSanity({ coverText: "too short", answers: {} })).toBe(false);
    expect(checkDraftContentSanity({ coverText: "I cannot help with generating this kind of content.", answers: {} })).toBe(false);
    expect(
      checkDraftContentSanity({
        coverText: "Dear hiring team, I'm excited to apply for this fractional CTO role given my background.",
        answers: {},
      }),
    ).toBe(true);
  });

  it("checkDraftContentSanity rejects unresolved placeholders in the cover or any answer (PANT-2010)", () => {
    const cover = "Dear hiring team, I'm excited to apply for this fractional CTO role given my background.";
    expect(checkDraftContentSanity({ coverText: `${cover} Regards, [Your Name]`, answers: {} })).toBe(false);
    expect(checkDraftContentSanity({ coverText: cover, answers: { "Start date?": "TBD" } })).toBe(false);
    expect(draftContentProblems({ coverText: cover, answers: { "Why us?": "I admire {{company}}." } }))
      .toEqual(["contains an unresolved placeholder"]);
  });

  it("checkDraftContentSanity rejects a self-disqualifying negative unless an owner-confirmed answer is cited (PANT-2010)", () => {
    const cover = "Dear hiring team, I'm excited to apply for this fractional CTO role given my background.";
    const negative = "I have no LangGraph experience.";
    const content = { coverText: cover, answers: { "LangGraph?": negative } };
    expect(draftContentProblems(content)).toEqual(["states a lack of experience no owner-confirmed answer supports"]);
    const cited = (ids: string[]) => ({
      ...content,
      grounding: { evidenceIds: [], voiceIds: [], warnings: [], citations: [{ question: "LangGraph?", sentence: negative, ids }] },
    });
    expect(checkDraftContentSanity(cited(["resume"]))).toBe(false);
    expect(checkDraftContentSanity(cited(["answer:a1"]))).toBe(true);
    // Compliance negatives are not a lack of experience.
    expect(checkDraftContentSanity({ coverText: cover, answers: { "Sponsorship?": "I do not require visa sponsorship." } })).toBe(true);
  });

  it("checkNotPaywalled passes a free gig, and a paywalled one only with an employer ATS link (PANT-1965)", () => {
    expect(checkNotPaywalled({})).toBe(true);
    expect(checkNotPaywalled({ paywalled: true })).toBe(false);
    expect(checkNotPaywalled({ paywalled: true, applyUrl: "" })).toBe(false);
    expect(checkNotPaywalled({ paywalled: true, applyUrl: "https://jobs.lever.co/example/x" })).toBe(true);
  });

  it("checkGigIsFresh requires status 'new' and no unavailableSince", () => {
    expect(checkGigIsFresh("new", null)).toBe(true);
    expect(checkGigIsFresh("applied", null)).toBe(false);
    expect(checkGigIsFresh("new", "2026-01-01T00:00:00.000Z")).toBe(false);
  });

  it("counts sent applications across sources and channels, with no retry duplicates", () => {
    seedApprovedDraft("src-a", "1", "green");
    seedApprovedDraft("src-b", "2", "green");
    const rule = { sourceId: "src-a", tier: "green" as const, enabled: true, minApprovals: 1, dailyCap: 2 };
    const now = "2026-01-02T00:00:00.000Z";

    expect(checkDailyCapNotExceeded(rule, now, { db })).toBe(true);
    const details = { resumeUsed: null, answersUsed: null, confirmation: null, submittedAt: "2026-01-01T12:00:00.000Z" };
    recordApplication({ ...details, gigKey: "src-a:1", channel: "browser" }, { db });
    recordApplication({ ...details, gigKey: "src-a:1", channel: "browser" }, { db });
    recordApplication({ ...details, gigKey: "src-b:2", channel: "email" }, { db });

    expect(countRecentApplications(now, { db })).toBe(2);
    expect(checkDailyCapNotExceeded(rule, now, { db })).toBe(false);
    expect(checkDailyCapNotExceeded(rule, "2026-01-03T00:00:00.000Z", { db })).toBe(true);
  });
});

describe("evaluateAutoFire — the full decision tree, every stop point independently tested", () => {
  const GOOD_CONTENT = {
    coverText: "Dear hiring team, I'm excited to apply for this fractional CTO role given my background.",
    answers: {},
  };
  const ADAPTER_ID = "test-evaluate-autofire-adapter";
  const CONFIG: Config = {
    autoFire: { rules: [{ sourceId: "src-a", tier: "green", enabled: true, minApprovals: 3, dailyCap: 3 }] },
  } as Config;

  registerSubmitAdapter({ id: ADAPTER_ID, prepare: async () => { throw new Error("Unexpected browser preparation"); } });

  function seedReadyGig(sourceId: string, externalId: string): string {
    // rate-band-match-quality epic: matchBand: "in-band" alongside tier --
    // checkMatchBandInBand() fails closed on undefined, so every "step 5:
    // X check fails"/"step 6: all pass" test below (which isolates ONE
    // specific failure at a time) needs this gig to genuinely be in-band,
    // same as it's genuinely tier: "green".
    recordScan([{ sourceId, gigs: [makeGig({ sourceId, externalId, tier: "green", matchBand: "in-band" })] }], { db, now: "2026-01-01T00:00:00.000Z" });
    return `${sourceId}:${externalId}`;
  }

  it("step 0: kill switch stops everything, regardless of a passing pair", () => {
    const gigKey = seedReadyGig(ADAPTER_ID, "1");
    seedApprovedDraft(ADAPTER_ID, "0a", "green");
    seedApprovedDraft(ADAPTER_ID, "0b", "green");
    seedApprovedDraft(ADAPTER_ID, "0c", "green");
    saveDraft(gigKey, GOOD_CONTENT, { db, now: "2026-01-01T00:00:00.000Z" });
    const config: Config = {
      autoFire: { killSwitch: true, rules: [{ sourceId: ADAPTER_ID, tier: "green", enabled: true, minApprovals: 3, dailyCap: 3 }] },
    } as Config;

    const decision = evaluateAutoFire(gigKey, config, { db, now: "2026-01-02T00:00:00.000Z" });

    expect(decision.fired).toBe(false);
    expect(decision.reasons).toEqual(["kill switch enabled"]);
    expect(listAutoFireDecisions(gigKey, { db })).toHaveLength(1);
  });

  it("no such gig", () => {
    const decision = evaluateAutoFire("nonexistent:1", CONFIG, { db, now: "2026-01-01T00:00:00.000Z" });
    expect(decision.fired).toBe(false);
    expect(decision.reasons[0]).toMatch(/no such gig/);
  });

  it("step 1: no configured rule for this (source, tier) pair", () => {
    const gigKey = seedReadyGig("no-rule-source", "1");
    const decision = evaluateAutoFire(gigKey, CONFIG, { db, now: "2026-01-01T00:00:00.000Z" });
    expect(decision.fired).toBe(false);
    expect(decision.reasons[0]).toMatch(/no auto-fire rule configured/);
  });

  it("step 2: rule disabled", () => {
    const gigKey = seedReadyGig("src-a", "1");
    const config: Config = {
      autoFire: { rules: [{ sourceId: "src-a", tier: "green", enabled: false, minApprovals: 1, dailyCap: 3 }] },
    } as Config;
    const decision = evaluateAutoFire(gigKey, config, { db, now: "2026-01-01T00:00:00.000Z" });
    expect(decision.fired).toBe(false);
    expect(decision.reasons).toEqual(["auto-fire rule disabled for this (source, tier) pair"]);
  });

  it("step 3: not yet graduated", () => {
    const gigKey = seedReadyGig("src-a", "1");
    const decision = evaluateAutoFire(gigKey, CONFIG, { db, now: "2026-01-01T00:00:00.000Z" });
    expect(decision.fired).toBe(false);
    expect(decision.reasons[0]).toMatch(/not yet graduated: 0\/3 approvals/);
  });

  it("step 4: graduated + enabled but no SubmitAdapter registered for the source", () => {
    seedApprovedDraft("src-no-adapter", "a", "green");
    seedApprovedDraft("src-no-adapter", "b", "green");
    seedApprovedDraft("src-no-adapter", "c", "green");
    const gigKey = seedReadyGig("src-no-adapter", "1");
    const config: Config = {
      autoFire: { rules: [{ sourceId: "src-no-adapter", tier: "green", enabled: true, minApprovals: 3, dailyCap: 3 }] },
    } as Config;

    const decision = evaluateAutoFire(gigKey, config, { db, now: "2026-01-01T00:00:00.000Z" });
    expect(decision.fired).toBe(false);
    expect(decision.reasons[0]).toMatch(/no SubmitAdapter registered/);
  });

  it("step 5: tier check fails even when the pair's own rule targets a non-green tier (stricter-than-the-rule safety net)", () => {
    const config: Config = {
      autoFire: { rules: [{ sourceId: ADAPTER_ID, tier: "yellow", enabled: true, minApprovals: 1, dailyCap: 3 }] },
    } as Config;
    recordScan([{ sourceId: ADAPTER_ID, gigs: [makeGig({ sourceId: ADAPTER_ID, externalId: "yellow-1", tier: "yellow" })] }], {
      db,
      now: "2026-01-01T00:00:00.000Z",
    });
    const gigKey = `${ADAPTER_ID}:yellow-1`;
    saveDraft(gigKey, GOOD_CONTENT, { db, now: "2026-01-01T00:00:00.000Z" });
    setDraftStatus(gigKey, "approved", { db, now: "2026-01-01T00:00:00.000Z" }); // graduates it (minApprovals: 1)

    const decision = evaluateAutoFire(gigKey, config, { db, now: "2026-01-02T00:00:00.000Z" });
    expect(decision.fired).toBe(false);
    expect(decision.reasons.some((r) => r.includes("tier check failed"))).toBe(true);
  });

  it("step 5: paywall check fails for a gig whose board required payment and no employer ATS link is known (PANT-1965)", () => {
    seedApprovedDraft(ADAPTER_ID, "pw-a", "green");
    seedApprovedDraft(ADAPTER_ID, "pw-b", "green");
    seedApprovedDraft(ADAPTER_ID, "pw-c", "green");
    recordScan([{ sourceId: ADAPTER_ID, gigs: [
      makeGig({ sourceId: ADAPTER_ID, externalId: "pw-1", tier: "green", matchBand: "in-band", paywalled: true }),
      makeGig({ sourceId: ADAPTER_ID, externalId: "pw-2", tier: "green", matchBand: "in-band", paywalled: true, applyUrl: "https://boards.greenhouse.io/example/jobs/4400001" }),
    ] }], { db, now: "2026-01-01T00:00:00.000Z" });
    const config: Config = {
      autoFire: { rules: [{ sourceId: ADAPTER_ID, tier: "green", enabled: true, minApprovals: 3, dailyCap: 3 }] },
    } as Config;
    for (const id of ["pw-1", "pw-2"]) saveDraft(`${ADAPTER_ID}:${id}`, GOOD_CONTENT, { db, now: "2026-01-01T00:00:00.000Z" });

    const refused = evaluateAutoFire(`${ADAPTER_ID}:pw-1`, config, { db, now: "2026-01-02T00:00:00.000Z" });
    expect(refused.fired).toBe(false);
    expect(refused.reasons.some((r) => r.includes("paywall check failed"))).toBe(true);
    const viaAts = evaluateAutoFire(`${ADAPTER_ID}:pw-2`, config, { db, now: "2026-01-02T00:00:00.000Z" });
    expect(viaAts.reasons.some((r) => r.includes("paywall check failed"))).toBe(false);
  });

  it("step 5: match-band check fails for a green-tier gig that's out-of-band (the real, live-confirmed trigger for this epic)", () => {
    seedApprovedDraft(ADAPTER_ID, "mb-a", "green");
    seedApprovedDraft(ADAPTER_ID, "mb-b", "green");
    seedApprovedDraft(ADAPTER_ID, "mb-c", "green");
    recordScan([{ sourceId: ADAPTER_ID, gigs: [makeGig({ sourceId: ADAPTER_ID, externalId: "mb-1", tier: "green", matchBand: "out-of-band" })] }], {
      db,
      now: "2026-01-01T00:00:00.000Z",
    });
    const gigKey = `${ADAPTER_ID}:mb-1`;
    saveDraft(gigKey, GOOD_CONTENT, { db, now: "2026-01-01T00:00:00.000Z" });
    const config: Config = {
      autoFire: { rules: [{ sourceId: ADAPTER_ID, tier: "green", enabled: true, minApprovals: 3, dailyCap: 3 }] },
    } as Config;

    const decision = evaluateAutoFire(gigKey, config, { db, now: "2026-01-02T00:00:00.000Z" });
    expect(decision.fired).toBe(false);
    expect(decision.reasons.some((r) => r.includes("match-band check failed"))).toBe(true);
  });

  it("step 5: match-band check fails CLOSED for a green-tier gig scanned before this epic shipped (no matchBand at all)", () => {
    seedApprovedDraft(ADAPTER_ID, "nb-a", "green");
    seedApprovedDraft(ADAPTER_ID, "nb-b", "green");
    seedApprovedDraft(ADAPTER_ID, "nb-c", "green");
    // No matchBand field at all -- makeGig()'s default shape, mirroring a
    // pre-epic gig exactly.
    recordScan([{ sourceId: ADAPTER_ID, gigs: [makeGig({ sourceId: ADAPTER_ID, externalId: "nb-1", tier: "green" })] }], {
      db,
      now: "2026-01-01T00:00:00.000Z",
    });
    const gigKey = `${ADAPTER_ID}:nb-1`;
    saveDraft(gigKey, GOOD_CONTENT, { db, now: "2026-01-01T00:00:00.000Z" });
    const config: Config = {
      autoFire: { rules: [{ sourceId: ADAPTER_ID, tier: "green", enabled: true, minApprovals: 3, dailyCap: 3 }] },
    } as Config;

    const decision = evaluateAutoFire(gigKey, config, { db, now: "2026-01-02T00:00:00.000Z" });
    expect(decision.fired).toBe(false);
    expect(decision.reasons.some((r) => r.includes("match-band check failed"))).toBe(true);
  });

  it("step 5: no draft exists for the gig", () => {
    seedApprovedDraft(ADAPTER_ID, "nd-a", "green");
    seedApprovedDraft(ADAPTER_ID, "nd-b", "green");
    seedApprovedDraft(ADAPTER_ID, "nd-c", "green");
    const gigKey = seedReadyGig(ADAPTER_ID, "no-draft-1");
    const config: Config = {
      autoFire: { rules: [{ sourceId: ADAPTER_ID, tier: "green", enabled: true, minApprovals: 3, dailyCap: 3 }] },
    } as Config;

    const decision = evaluateAutoFire(gigKey, config, { db, now: "2026-01-01T00:00:00.000Z" });
    expect(decision.fired).toBe(false);
    expect(decision.reasons).toContain("no draft exists for this gig");
  });

  it("step 5: draft content sanity check fails", () => {
    seedApprovedDraft(ADAPTER_ID, "cs-a", "green");
    seedApprovedDraft(ADAPTER_ID, "cs-b", "green");
    seedApprovedDraft(ADAPTER_ID, "cs-c", "green");
    const gigKey = seedReadyGig(ADAPTER_ID, "cs-1");
    saveDraft(gigKey, { coverText: "too short", answers: {} }, { db, now: "2026-01-01T00:00:00.000Z" });
    const config: Config = {
      autoFire: { rules: [{ sourceId: ADAPTER_ID, tier: "green", enabled: true, minApprovals: 3, dailyCap: 3 }] },
    } as Config;

    const decision = evaluateAutoFire(gigKey, config, { db, now: "2026-01-01T00:00:00.000Z" });
    expect(decision.fired).toBe(false);
    expect(decision.reasons.some((r) => r.includes("content sanity check failed"))).toBe(true);
  });

  it("step 5: freshness check fails for a gig that's already been marked applied", () => {
    seedApprovedDraft(ADAPTER_ID, "fr-a", "green");
    seedApprovedDraft(ADAPTER_ID, "fr-b", "green");
    seedApprovedDraft(ADAPTER_ID, "fr-c", "green");
    const gigKey = seedReadyGig(ADAPTER_ID, "fr-1");
    saveDraft(gigKey, GOOD_CONTENT, { db, now: "2026-01-01T00:00:00.000Z" });
    setStatus(gigKey, "applied", { db });
    const config: Config = {
      autoFire: { rules: [{ sourceId: ADAPTER_ID, tier: "green", enabled: true, minApprovals: 3, dailyCap: 3 }] },
    } as Config;

    const decision = evaluateAutoFire(gigKey, config, { db, now: "2026-01-01T00:00:00.000Z" });
    expect(decision.fired).toBe(false);
    expect(decision.reasons.some((r) => r.includes("freshness check failed"))).toBe(true);
  });

  it("#700: a closed stored record is refused with the way to reopen it, and only a reopened one passes", () => {
    const gigKey = seedReadyGig(ADAPTER_ID, "closed-1");
    const config = { profile: {}, sources: [], groups: [], submitPolicy: { mode: "auto" } } as unknown as Config;
    const fresh = () => evaluateSubmitFit(gigKey, config, { db, route: "browser" }).refusals.find((r) => r.rule === "fresh")?.reason;
    expect(fresh()).toBeUndefined();

    // The scan stops seeing it.
    recordScan([{ sourceId: ADAPTER_ID, gigs: [{ sourceId: ADAPTER_ID, externalId: "still-here", title: "Other", url: "https://example.test/other" }] }], { db });
    expect(fresh()).toContain('freshness check failed: status="archived"');
    expect(fresh()).toContain("stored record is closed");
    expect(fresh()).toContain("update_gig_status status=new");

    setStatus(gigKey, "new", { db });
    expect(fresh()).toBeUndefined();

    // Applied or ignored is a decision, not a closed record: no invitation to reopen.
    for (const status of ["applied", "ignored"] as const) {
      setStatus(gigKey, status, { db });
      expect(fresh()).toContain("freshness check failed");
      expect(fresh()).not.toContain("update_gig_status");
    }
  });

  it("step 5: daily cap check fails", () => {
    seedApprovedDraft(ADAPTER_ID, "dc-a", "green");
    seedApprovedDraft(ADAPTER_ID, "dc-b", "green");
    seedApprovedDraft(ADAPTER_ID, "dc-c", "green");
    const gigKey = seedReadyGig(ADAPTER_ID, "dc-1");
    saveDraft(gigKey, GOOD_CONTENT, { db, now: "2026-01-01T00:00:00.000Z" });
    const config: Config = {
      autoFire: { rules: [{ sourceId: ADAPTER_ID, tier: "green", enabled: true, minApprovals: 3, dailyCap: 1 }] },
    } as Config;
    seedApprovedDraft("another-source", "sent", "green");
    recordApplication({
      gigKey: "another-source:sent", channel: "browser", resumeUsed: null, answersUsed: null, confirmation: null,
      submittedAt: "2026-01-01T00:00:00.000Z",
    }, { db });

    const decision = evaluateAutoFire(gigKey, config, { db, now: "2026-01-01T06:00:00.000Z" });
    expect(decision.fired).toBe(false);
    expect(decision.reasons.some((r) => r.includes("daily cap reached"))).toBe(true);
  });

  it("step 6: every check passes -- decision says fire, rule snapshot attached, persisted", () => {
    seedApprovedDraft(ADAPTER_ID, "ok-a", "green");
    seedApprovedDraft(ADAPTER_ID, "ok-b", "green");
    seedApprovedDraft(ADAPTER_ID, "ok-c", "green");
    const gigKey = seedReadyGig(ADAPTER_ID, "ok-1");
    saveDraft(gigKey, GOOD_CONTENT, { db, now: "2026-01-01T00:00:00.000Z" });
    const rule = { sourceId: ADAPTER_ID, tier: "green" as const, enabled: true, minApprovals: 3, dailyCap: 3 };
    const config: Config = { researchGate: GATE_OFF, autoFire: { rules: [rule] } } as Config;

    const decision = evaluateAutoFire(gigKey, config, { db, now: "2026-01-02T00:00:00.000Z" });

    expect(decision.fired).toBe(true);
    // The fixture has no fit score and no pay: both allowed by default, and said so (#657).
    expect(decision.reasons).toEqual([
      "all checks passed",
      "allowed with missing information: no fit score (submitPolicy.missingInfo.fitScore = allow)",
      "allowed with missing information: pay unknown, the listing posts no figure (submitPolicy.missingInfo.pay = allow)",
    ]);
    expect(decision.ruleSnapshot).toEqual(rule);
    expect(decision.mode).toBe("graduated");
    const persisted = listAutoFireDecisions(gigKey, { db });
    // `mode` is returned to the caller but has no column of its own.
    expect(persisted[0]).toEqual({ ...decision, mode: undefined, refusals: undefined, missingInfo: undefined, allowed: false, dailyCap: null });
  });

  it("research gate (PANT-2754): required holds without public research, advisory fires with a warning", () => {
    seedApprovedDraft(ADAPTER_ID, "rg-a", "green");
    seedApprovedDraft(ADAPTER_ID, "rg-b", "green");
    seedApprovedDraft(ADAPTER_ID, "rg-c", "green");
    const gigKey = seedReadyGig(ADAPTER_ID, "rg-1");
    saveDraft(gigKey, GOOD_CONTENT, { db, now: "2026-01-01T00:00:00.000Z" });
    const rule = { sourceId: ADAPTER_ID, tier: "green" as const, enabled: true, minApprovals: 3, dailyCap: 3 };
    const now = "2026-01-02T00:00:00.000Z";

    const required = evaluateAutoFire(gigKey, { autoFire: { rules: [rule] } } as Config, { db, now });
    expect(required.fired).toBe(false);
    expect(required.reasons.some((r) => r.startsWith("research gate (required)"))).toBe(true);

    const advisory = evaluateAutoFire(gigKey, { researchGate: { applicationsMode: "advisory" }, autoFire: { rules: [rule] } } as Config, { db, now });
    expect(advisory.fired).toBe(true);
    expect(advisory.reasons.some((r) => r.startsWith("research: Research gate (advisory)"))).toBe(true);

    saveResearchDossier({ subjectKind: "gig", subjectKey: gigKey, status: "verified", fetchedAt: now, expiresAt: "2026-01-02T12:00:00.000Z" }, { db });
    expect(evaluateAutoFire(gigKey, { autoFire: { rules: [rule] } } as Config, { db, now }).fired).toBe(true);
  });

  it("every evaluateAutoFire() call persists exactly one autofire_decisions row, whatever the outcome", () => {
    const gigKey = seedReadyGig("no-rule-source-2", "1");
    evaluateAutoFire(gigKey, CONFIG, { db, now: "2026-01-01T00:00:00.000Z" });
    evaluateAutoFire(gigKey, CONFIG, { db, now: "2026-01-02T00:00:00.000Z" });
    expect(listAutoFireDecisions(gigKey, { db })).toHaveLength(2);
  });

  describe("group-aware-auto-fire-trust story", () => {
    const MULTI_GROUP_ADAPTER_ID = "test-group-aware-autofire-adapter";
    registerSubmitAdapter({ id: MULTI_GROUP_ADAPTER_ID, prepare: async () => { throw new Error("Unexpected browser preparation"); } });

    const TWO_GROUPS = [
      { id: "group-a", label: "Group A", needs: { engagementProfiles: [] } },
      { id: "group-b", label: "Group B", needs: { engagementProfiles: [] } },
    ] as unknown as Config["groups"];

    /** Same shape as seedReadyGig() above, but stamps per-group matchedGroupTiers/matchedGroupBands instead of the flat tier/matchBand. */
    function seedReadyGigForGroups(externalId: string, matchedGroupTiers: Record<string, Gig["tier"]>, matchedGroupBands: Record<string, Gig["matchBand"]>): string {
      recordScan(
        [
          {
            sourceId: MULTI_GROUP_ADAPTER_ID,
            gigs: [
              makeGig({
                sourceId: MULTI_GROUP_ADAPTER_ID,
                externalId,
                matchedGroupTiers: matchedGroupTiers as Gig["matchedGroupTiers"],
                matchedGroupBands: matchedGroupBands as Gig["matchedGroupBands"],
              }),
            ],
          },
        ],
        { db, now: "2026-01-01T00:00:00.000Z" },
      );
      const gigKey = `${MULTI_GROUP_ADAPTER_ID}:${externalId}`;
      saveDraft(gigKey, GOOD_CONTENT, { db, now: "2026-01-01T00:00:00.000Z" });
      return gigKey;
    }

    it("regression: an existing (no-groupId) rule fires for a multi-group gig via ANY matched green group, and its graduation count stays global -- completely unchanged from single-group behavior", () => {
      // 3 approvals, split across two different groups -- an unscoped rule's
      // count has always been global (read off the flat gigs.tier column),
      // and must stay global -- flatTier: "green" on all of them so that
      // column has something real to count, same as every real gig would.
      seedApprovedDraftForGroups(MULTI_GROUP_ADAPTER_ID, "reg-a", { "group-a": "green" }, { flatTier: "green" });
      seedApprovedDraftForGroups(MULTI_GROUP_ADAPTER_ID, "reg-b", { "group-b": "green" }, { flatTier: "green" });
      seedApprovedDraftForGroups(MULTI_GROUP_ADAPTER_ID, "reg-c", { "group-a": "green" }, { flatTier: "green" });

      const rule = { sourceId: MULTI_GROUP_ADAPTER_ID, tier: "green" as const, enabled: true, minApprovals: 3, dailyCap: 3 };
      const config: Config = { researchGate: GATE_OFF, groups: TWO_GROUPS, autoFire: { rules: [rule] } } as Config;

      // Only green for group-b -- an unscoped rule must still fire (mirrors
      // isGreenForAnyGroup()'s "any in-scope group" principle).
      const gigKey = seedReadyGigForGroups("reg-1", { "group-b": "green" }, { "group-b": "in-band" });

      const decision = evaluateAutoFire(gigKey, config, { db, now: "2026-01-02T00:00:00.000Z" });
      expect(decision.fired).toBe(true);
      expect(decision.ruleSnapshot).toEqual(rule);
    });

    it("a NEW rule with an explicit groupId only fires for gigs green-tier under THAT group -- never a different group's green match, even the same sourceId+tier", () => {
      const scopedRule = { sourceId: MULTI_GROUP_ADAPTER_ID, tier: "green" as const, groupId: "group-b", enabled: true, minApprovals: 1, dailyCap: 3 };
      const config: Config = { researchGate: GATE_OFF, groups: TWO_GROUPS, autoFire: { rules: [scopedRule] } } as Config;

      seedApprovedDraftForGroups(MULTI_GROUP_ADAPTER_ID, "grad", { "group-b": "green" }); // graduates the group-b rule (minApprovals: 1)

      // Green for group-a only -- the group-b-scoped rule must NOT apply.
      const gigKeyA = seedReadyGigForGroups("gig-a-only", { "group-a": "green" }, { "group-a": "in-band" });
      const decisionA = evaluateAutoFire(gigKeyA, config, { db, now: "2026-01-02T00:00:00.000Z" });
      expect(decisionA.fired).toBe(false);
      expect(decisionA.reasons[0]).toMatch(/no auto-fire rule configured/);

      // Green for group-b -- the scoped rule applies and fires.
      const gigKeyB = seedReadyGigForGroups("gig-b-only", { "group-b": "green" }, { "group-b": "in-band" });
      const decisionB = evaluateAutoFire(gigKeyB, config, { db, now: "2026-01-02T00:00:00.000Z" });
      expect(decisionB.fired).toBe(true);
      expect(decisionB.ruleSnapshot).toEqual(scopedRule);
    });

    it("precedence: a DISABLED rule on an earlier-declared group never blocks a LATER group's enabled, graduated rule from firing (avoids a real under-fire regression)", () => {
      const disabledOnA = { sourceId: MULTI_GROUP_ADAPTER_ID, tier: "green" as const, groupId: "group-a", enabled: false, minApprovals: 1, dailyCap: 3 };
      const enabledOnB = { sourceId: MULTI_GROUP_ADAPTER_ID, tier: "green" as const, groupId: "group-b", enabled: true, minApprovals: 1, dailyCap: 3 };
      const config: Config = { researchGate: GATE_OFF, groups: TWO_GROUPS, autoFire: { rules: [disabledOnA, enabledOnB] } } as Config;

      seedApprovedDraftForGroups(MULTI_GROUP_ADAPTER_ID, "grad-b", { "group-b": "green" }); // graduates group-b's rule

      // Green for BOTH groups -- group-a (declared first) only has a disabled rule.
      const gigKey = seedReadyGigForGroups("both-groups", { "group-a": "green", "group-b": "green" }, { "group-a": "in-band", "group-b": "in-band" });
      const decision = evaluateAutoFire(gigKey, config, { db, now: "2026-01-02T00:00:00.000Z" });

      expect(decision.fired).toBe(true);
      expect(decision.ruleSnapshot).toEqual(enabledOnB);
    });

    it("precedence: when MULTIPLE groups each have an enabled, applicable rule, the FIRST group in config.groups' own declared order wins, deterministically", () => {
      const ruleOnA = { sourceId: MULTI_GROUP_ADAPTER_ID, tier: "green" as const, groupId: "group-a", enabled: true, minApprovals: 1, dailyCap: 3 };
      const ruleOnB = { sourceId: MULTI_GROUP_ADAPTER_ID, tier: "green" as const, groupId: "group-b", enabled: true, minApprovals: 1, dailyCap: 3 };
      const config: Config = { researchGate: GATE_OFF, groups: TWO_GROUPS, autoFire: { rules: [ruleOnA, ruleOnB] } } as Config;

      seedApprovedDraftForGroups(MULTI_GROUP_ADAPTER_ID, "grad-a", { "group-a": "green" });
      seedApprovedDraftForGroups(MULTI_GROUP_ADAPTER_ID, "grad-b2", { "group-b": "green" });

      const gigKey = seedReadyGigForGroups("both-groups-2", { "group-a": "green", "group-b": "green" }, { "group-a": "in-band", "group-b": "in-band" });
      const decision = evaluateAutoFire(gigKey, config, { db, now: "2026-01-02T00:00:00.000Z" });

      expect(decision.fired).toBe(true);
      expect(decision.ruleSnapshot).toEqual(ruleOnA);
    });
  });
});

describe("adjacent-role-fit (PANT-4309): an unread duty-fit listing never carries a tier-based submit", () => {
  const SOURCE = "test-duty-fit-unread";
  const groups = (dutyFit: boolean) => [
    { id: "g", label: "G", needs: { engagementProfiles: [] }, ...(dutyFit ? { dutyFit: { enabled: true } } : {}) },
  ] as unknown as Config["groups"];
  const config = (dutyFit: boolean, mode: "auto" | "graduated" = "auto"): Config => ({
    profile: {}, sources: [], researchGate: GATE_OFF, groups: groups(dutyFit),
    submitPolicy: { default: mode, autoTiers: ["green", "yellow"], requireInBand: true },
  }) as unknown as Config;

  function seed(externalId: string, description?: string): string {
    recordScan([{ sourceId: SOURCE, gigs: [makeGig({
      sourceId: SOURCE, externalId, description,
      matchedGroupTiers: { g: "yellow" }, matchedGroupBands: { g: "in-band" },
    })] }], { db, now: "2026-01-01T00:00:00.000Z" });
    return `${SOURCE}:${externalId}`;
  }

  it("a duty-fit group holds a yellow listing with no description, naming the setting", () => {
    const key = seed("unread-1");
    const fit = evaluateSubmitFit(key, config(true), { db, route: "browser" });
    expect(fit.allowed).toBe(false);
    const r = fit.refusals.find((x) => x.rule === "fit-tier");
    expect(r?.reason).toContain("listing not read yet");
    expect(r?.configKey).toBe("groups.g.dutyFit.minDescriptionChars");
  });

  it("graduated mode is held the same way", () => {
    const key = seed("unread-2", "Short blurb.");
    const fit = evaluateSubmitFit(key, config(true, "graduated"), { db, route: "browser" });
    expect(fit.refusals.some((x) => x.reason.includes("listing not read yet"))).toBe(true);
  });

  it("regression (AC5): without dutyFit the same yellow listing passes autoTiers exactly as before", () => {
    const key = seed("unread-3");
    const fit = evaluateSubmitFit(key, config(false), { db, route: "browser" });
    expect(fit.refusals.some((x) => x.rule === "fit-tier")).toBe(false);
  });

  it("a duty-fit listing with its full text is judged on its stored tier, not held", () => {
    const key = seed("read-1", "We need someone to run platform engineering. ".repeat(10));
    const fit = evaluateSubmitFit(key, config(true), { db, route: "browser" });
    expect(fit.refusals.some((x) => x.reason.includes("listing not read yet"))).toBe(false);
  });
});

describe("adjacent-role-fit (PANT-4309) review R2: a duty-fit group the gig never passed does not hold it back", () => {
  it("a gig green in a keyword group, tiered but unmatched in a duty-fit group, keeps its auto fit", () => {
    const SOURCE = "test-duty-fit-unmatched";
    recordScan([{ sourceId: SOURCE, gigs: [makeGig({
      sourceId: SOURCE, externalId: "1", description: undefined,
      matchedGroupIds: ["kw"],
      matchedGroupTiers: { kw: "green", duty: "yellow" }, matchedGroupBands: { kw: "in-band", duty: "in-band" },
    })] }], { db, now: "2026-01-01T00:00:00.000Z" });
    const config = {
      profile: {}, sources: [], researchGate: GATE_OFF,
      groups: [
        { id: "kw", label: "KW", needs: { engagementProfiles: [] } },
        { id: "duty", label: "Duty", needs: { engagementProfiles: [] }, dutyFit: { enabled: true } },
      ],
      submitPolicy: { default: "auto", autoTiers: ["green"], requireInBand: true },
    } as unknown as Config;
    const fit = evaluateSubmitFit(`${SOURCE}:1`, config, { db, route: "browser" });
    expect(fit.refusals.some((x) => x.reason.includes("listing not read yet"))).toBe(false);
    expect(fit.refusals.some((x) => x.rule === "fit-tier")).toBe(false);
  });
});
