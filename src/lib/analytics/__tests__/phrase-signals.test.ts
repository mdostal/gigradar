import { describe, expect, it } from "vitest";
import {
  analyzeApplicationSignals,
  computeJdKeywordOverlap,
  detectStaffingAgency,
} from "../phrase-signals.js";

describe("phrase-signals analyzer", () => {
  it("detects self-disqualifying, ai-ism, and meta-leak negative phrases with counts and snippets", () => {
    const summary = analyzeApplicationSignals({
      draftText:
        "I am thrilled to delve into this ever-evolving landscape! Unfortunately I don't have Kubernetes certs and I have not worked with Terraform directly. " +
        "As an AI using stories.md and GigRadar [INSERT COMPANY NAME] TBD.",
    });

    expect(summary.negativeByCategory["self-disqualifying"]).toBeGreaterThanOrEqual(2);
    expect(summary.negativeByCategory["ai-ism"]).toBeGreaterThanOrEqual(3);
    expect(summary.negativeByCategory["meta-leak"]).toBeGreaterThanOrEqual(4);
    expect(summary.negativeCount).toBeGreaterThanOrEqual(9);

    const phrases = summary.negativeMatches.map((m) => m.phrase);
    expect(phrases).toContain("have not worked with");
    expect(phrases).toContain("unfortunately i don't");
    expect(phrases).toContain("delve");
    expect(phrases).toContain("thrilled to");
    expect(phrases).toContain("ever-evolving landscape");
    expect(phrases).toContain("as an ai");
    expect(phrases).toContain("stories.md");
    expect(phrases).toContain("gigradar");
    expect(phrases).toContain("[insert");
    expect(phrases).toContain("tbd");
    for (const match of summary.negativeMatches) {
      expect(match.snippets.length).toBeGreaterThan(0);
    }
  });

  it("detects knockout answers (low years, relocate=No, on-site=No, clearance=No, state-list=No, authorization=No, foreign currency)", () => {
    const summary = analyzeApplicationSignals({
      answersUsed: {
        "Years of Rust experience": "1",
        "Willing to relocate to Austin": "No",
        "Can you work on-site 5 days/week?": "No",
        "Active TS/SCI Security Clearance": "No",
        "Reside in approved state list": "No",
        "Authorized to work in UK": "No",
      },
      jobDescription: "Compensation: £110,000 GBP per year in London.",
    });

    expect(summary.hasKnockoutAnswer).toBe(true);
    expect(summary.negativeByCategory["knockout-answer"]).toBeGreaterThanOrEqual(7);
    const phrases = summary.negativeMatches.map((m) => m.phrase);
    expect(phrases).toContain("low-years=1");
    expect(phrases).toContain("relocate=No");
    expect(phrases).toContain("on-site=No");
    expect(phrases).toContain("clearance=No");
    expect(phrases).toContain("state-list=No");
    expect(phrases).toContain("authorization=No");
    expect(phrases).toContain("foreign-currency");
  });

  it("flags level-mismatch when an executive/CTO profile applies to a sub-$200k IC role", () => {
    const mismatch = analyzeApplicationSignals({
      applicantRoleHint: "Fractional CTO & Founder",
      jobTitle: "Senior Backend Engineer",
      rate: { min: 140_000, max: 165_000, unit: "year" },
    });
    expect(mismatch.hasLevelMismatch).toBe(true);
    expect(mismatch.negativeByCategory["level-mismatch"]).toBe(1);

    // Not a mismatch when role is executive or comp >= $200k
    const alignedExec = analyzeApplicationSignals({
      applicantRoleHint: "Fractional CTO & Founder",
      jobTitle: "VP of Engineering",
      rate: { min: 280_000, max: 340_000, unit: "year" },
    });
    expect(alignedExec.hasLevelMismatch).toBe(false);

    const alignedHighIc = analyzeApplicationSignals({
      applicantRoleHint: "Fractional CTO",
      jobTitle: "Senior Backend Engineer",
      rate: { min: 220_000, max: 260_000, unit: "year" },
    });
    expect(alignedHighIc.hasLevelMismatch).toBe(false);
  });

  it("detects positive signals: quantified metrics, shipped systems, JD keyword overlap, warm/direct, comp-aligned, fresh-apply", () => {
    const summary = analyzeApplicationSignals({
      draftText:
        "I architected and shipped a distributed TypeScript and PostgreSQL pipeline in production that scaled from 200 rps to 15k rps at p99 18ms latency with 99.99% uptime, cutting cloud costs by 42% ($1.2M saved) while leading 14 engineers over 12+ years.",
      jobTitle: "Principal Platform Architect",
      jobDescription:
        "We need a Principal Platform Architect experienced with distributed TypeScript, PostgreSQL, high-throughput pipelines, latency optimization, and cloud cost reduction.",
      company: "Acme Cloud Corp",
      channel: "referral",
      isWarmIntro: true,
      rate: { min: 240_000, max: 320_000, unit: "year" },
      postedAt: "2026-11-01T10:00:00.000Z",
      submittedAt: "2026-11-02T06:00:00.000Z",
    });

    expect(summary.negativeCount).toBe(0);
    expect(summary.positiveByCategory["quantified-metric"]).toBeGreaterThanOrEqual(5);
    expect(summary.positiveByCategory["shipped-system"]).toBeGreaterThanOrEqual(3);
    expect(summary.jdKeywordOverlapPct).not.toBeNull();
    expect(summary.jdKeywordOverlapPct!).toBeGreaterThanOrEqual(25);
    expect(summary.positiveByCategory["jd-keyword-overlap"]).toBe(1);
    expect(summary.isWarmOrDirect).toBe(true);
    expect(summary.isStaffingAgency).toBe(false);
    expect(summary.isCompAligned).toBe(true);
    expect(summary.isFreshApply).toBe(true);
    expect(summary.hoursSincePosted).toBe(20);
  });

  it("detects staffing agencies and supports custom user-added positive & negative phrases", () => {
    expect(detectStaffingAgency("CyberCoders")).toBe(true);
    expect(detectStaffingAgency("Robert Half Technology")).toBe(true);
    expect(detectStaffingAgency("Stripe")).toBe(false);

    const summary = analyzeApplicationSignals(
      {
        draftText: "Built zero-downtime drone autonomy firmware with custom telemetry. Avoided buzzword-soup.",
        company: "TEKsystems",
      },
      {
        customPositivePhrases: ["drone autonomy", { phrase: "zero-downtime", category: "shipped-system" }],
        customNegativePhrases: ["buzzword-soup"],
      },
    );

    expect(summary.isStaffingAgency).toBe(true);
    expect(summary.positiveMatches.some((m) => m.phrase === "drone autonomy" && m.category === "custom-positive")).toBe(true);
    expect(summary.positiveMatches.some((m) => m.phrase === "zero-downtime" && m.category === "shipped-system")).toBe(true);
    expect(summary.negativeMatches.some((m) => m.phrase === "buzzword-soup" && m.category === "custom-negative")).toBe(true);
  });

  it("computes normalized JD keyword overlap accurately", () => {
    const empty = computeJdKeywordOverlap("", "Looking for Rust distributed systems engineer");
    expect(empty.pct).toBeNull();

    const overlap = computeJdKeywordOverlap(
      "Built Rust distributed storage engine with Raft consensus and Kubernetes operators.",
      "Seeking Rust distributed systems engineer with Raft consensus and Kubernetes experience.",
    );
    expect(overlap.pct).toBeGreaterThan(40);
    expect(overlap.matchedKeywords).toEqual(expect.arrayContaining(["rust", "distributed", "raft", "consensus", "kubernetes"]));
  });
});
