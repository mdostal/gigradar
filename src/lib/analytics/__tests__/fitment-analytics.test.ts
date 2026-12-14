import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  closeDb,
  getDb,
  recordApplication,
  recordScan,
  saveApplicantAnswer,
  saveDraft,
  setApplicationStage,
} from "../../store/index.js";
import {
  buildFitmentAnalytics,
  classifyCohort,
  exportFitmentTrainingData,
  redactPiiText,
} from "../fitment-analytics.js";
import { connectedClient } from "../../../mcp/__tests__/mcp-test-helpers.js";

let tmpDataDir: string;
let tmpConfigDir: string;
let origDataHome: string | undefined;
let origConfigHome: string | undefined;

beforeEach(() => {
  tmpDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "gigradar-fitment-data-"));
  tmpConfigDir = fs.mkdtempSync(path.join(os.tmpdir(), "gigradar-fitment-config-"));
  origDataHome = process.env.XDG_DATA_HOME;
  origConfigHome = process.env.XDG_CONFIG_HOME;
  process.env.XDG_DATA_HOME = tmpDataDir;
  process.env.XDG_CONFIG_HOME = tmpConfigDir;
});

afterEach(() => {
  closeDb();
  if (origDataHome === undefined) delete process.env.XDG_DATA_HOME;
  else process.env.XDG_DATA_HOME = origDataHome;
  if (origConfigHome === undefined) delete process.env.XDG_CONFIG_HOME;
  else process.env.XDG_CONFIG_HOME = origConfigHome;
  fs.rmSync(tmpDataDir, { recursive: true, force: true });
  fs.rmSync(tmpConfigDir, { recursive: true, force: true });
});

function seedSampleApplications() {
  const db = getDb();

  recordScan(
    [
      {
        sourceId: "direct-ats",
        gigs: [
          {
            sourceId: "direct-ats",
            externalId: "adv-1",
            title: "Fractional CTO & AI Architect",
            company: "Northstar AI",
            url: "https://jobs.ashbyhq.com/northstar/adv-1",
            rate: { min: 250, max: 325, unit: "hour" },
            postedAt: "2026-11-01T10:00:00.000Z",
            description: "Lead AI agent platform architecture with TypeScript, PostgreSQL, and low-latency distributed orchestration.",
            matchScore: 0.92,
          },
          {
            sourceId: "direct-ats",
            externalId: "adv-2",
            title: "Principal Distributed Systems Architect",
            company: "Meridian Cloud",
            url: "https://job-boards.greenhouse.io/meridian/jobs/adv-2",
            rate: { min: 260_000, max: 340_000, unit: "year" },
            postedAt: "2026-11-03T12:00:00.000Z",
            description: "Scale distributed cloud infrastructure, reduce p99 latency, and mentor staff engineers.",
            matchScore: 0.88,
          },
          {
            sourceId: "direct-ats",
            externalId: "pend-1",
            title: "Staff AI Platform Engineer",
            company: "Horizon Labs",
            url: "https://jobs.ashbyhq.com/horizon/pend-1",
            rate: { min: 240_000, max: 290_000, unit: "year" },
            postedAt: "2026-11-10T08:00:00.000Z",
            description: "Build production agent evaluation pipelines.",
            matchScore: 0.81,
          },
        ],
      },
      {
        sourceId: "linkedin",
        gigs: [
          {
            sourceId: "linkedin",
            externalId: "rej-1",
            title: "Senior Software Engineer",
            company: "CyberCoders",
            url: "https://www.linkedin.com/jobs/view/rej-1",
            rate: { min: 130_000, max: 155_000, unit: "year" },
            postedAt: "2026-10-15T10:00:00.000Z",
            description: "Full-time on-site role requiring active clearance.",
            matchScore: 0.41,
          },
          {
            sourceId: "linkedin",
            externalId: "rej-2",
            title: "Backend Software Engineer",
            company: "MegaCorp Repeat",
            url: "https://www.linkedin.com/jobs/view/rej-2",
            rate: { min: 140_000, max: 160_000, unit: "year" },
            postedAt: "2026-10-10T10:00:00.000Z",
            description: "Backend engineer maintaining legacy ERP services.",
            matchScore: 0.45,
          },
          {
            sourceId: "linkedin",
            externalId: "exp-1",
            title: "Software Engineer",
            company: "MegaCorp Repeat",
            url: "https://www.linkedin.com/jobs/view/exp-1",
            rate: { min: 150_000, max: 170_000, unit: "year" },
            postedAt: "2026-10-05T10:00:00.000Z",
            description: "Generalist SWE role.",
            matchScore: 0.5,
          },
          {
            sourceId: "linkedin",
            externalId: "rej-3",
            title: "Platform Software Engineer",
            company: "MegaCorp Repeat",
            url: "https://www.linkedin.com/jobs/view/rej-3",
            rate: { min: 155_000, max: 175_000, unit: "year" },
            postedAt: "2026-10-02T10:00:00.000Z",
            description: "Platform maintenance.",
            matchScore: 0.42,
          },
        ],
      },
    ],
    { db },
  );

  // Advanced applications: strong positive signals, no negative signals, fresh applies
  saveDraft(
    "direct-ats:adv-1",
    {
      coverText:
        "I architected and shipped an AI agent platform in TypeScript and PostgreSQL in production scaling from 500 rps to 20k rps at 25ms p99 latency with 99.95% uptime, leading 12 engineers. Reach me at founder@example.com or 555-867-5309.",
      answers: {},
    },
    { db },
  );
  recordApplication(
    {
      gigKey: "direct-ats:adv-1",
      channel: "referral",
      resumeUsed: "cto-ai-2026",
      answersUsed: { "Years of TypeScript": "10" },
      confirmation: "Warm intro via founder",
      submittedAt: "2026-11-01T18:00:00.000Z",
    },
    { db },
  );
  setApplicationStage("direct-ats:adv-1", "interview", { source: "mail", at: "2026-11-03T10:00:00.000Z" }, { db });

  saveDraft(
    "direct-ats:adv-2",
    {
      coverText:
        "Migrated and deployed distributed cloud infrastructure cutting p99 latency by 60% and saving $2.4M annually across 15+ years.",
      answers: {},
    },
    { db },
  );
  recordApplication(
    {
      gigKey: "direct-ats:adv-2",
      channel: "direct",
      resumeUsed: "cto-ai-2026",
      answersUsed: { "Years of distributed systems": "12" },
      confirmation: "Direct greenhouse confirmation",
      submittedAt: "2026-11-04T06:00:00.000Z",
    },
    { db },
  );
  setApplicationStage("direct-ats:adv-2", "screen", { source: "mail", at: "2026-11-06T10:00:00.000Z" }, { db });

  // Rejected & expired applications: AI-isms, self-disqualifying, meta-leak, knockouts, level mismatch, repeat company
  saveDraft(
    "linkedin:rej-1",
    {
      coverText:
        "As a Fractional CTO, I am thrilled to delve into this ever-evolving landscape! Unfortunately I don't have direct clearance and have not worked with SAP. [INSERT COMPANY NAME] via GigRadar.",
      answers: {},
    },
    { db },
  );
  recordApplication(
    {
      gigKey: "linkedin:rej-1",
      channel: "linkedin-easy-apply",
      resumeUsed: "cto-exec-generic",
      answersUsed: { "Willing to relocate?": "No", "Active clearance?": "No", "Years of SAP experience": "0" },
      confirmation: "Submitted via Easy Apply",
      submittedAt: "2026-10-25T10:00:00.000Z",
    },
    { db },
  );
  setApplicationStage("linkedin:rej-1", "rejected", { source: "mail", at: "2026-10-28T10:00:00.000Z" }, { db });

  saveDraft(
    "linkedin:rej-2",
    {
      coverText: "Fractional CTO thrilled to delve into synergy. I have no direct experience with legacy ERP.",
      answers: {},
    },
    { db },
  );
  recordApplication(
    {
      gigKey: "linkedin:rej-2",
      channel: "linkedin-easy-apply",
      resumeUsed: "cto-exec-generic",
      answersUsed: { "On-site 5 days/week?": "No" },
      confirmation: "Easy Apply receipt",
      submittedAt: "2026-10-20T10:00:00.000Z",
    },
    { db },
  );
  setApplicationStage("linkedin:rej-2", "rejected", { source: "mail", at: "2026-10-24T10:00:00.000Z" }, { db });

  saveDraft(
    "linkedin:exp-1",
    {
      coverText: "CTO thrilled to explore this cutting-edge tapestry of synergy.",
      answers: {},
    },
    { db },
  );
  recordApplication(
    {
      gigKey: "linkedin:exp-1",
      channel: "linkedin-easy-apply",
      resumeUsed: "cto-exec-generic",
      answersUsed: {},
      confirmation: null,
      submittedAt: "2026-10-18T10:00:00.000Z",
    },
    { db },
  );
  setApplicationStage("linkedin:exp-1", "expired", { source: "scan", at: "2026-11-01T10:00:00.000Z" }, { db });

  saveDraft(
    "linkedin:rej-3",
    {
      coverText: "Founder & CTO with no direct experience in COBOL, thrilled to delve.",
      answers: {},
    },
    { db },
  );
  recordApplication(
    {
      gigKey: "linkedin:rej-3",
      channel: "linkedin-easy-apply",
      resumeUsed: "cto-exec-generic",
      answersUsed: { "Relocate?": "No" },
      confirmation: null,
      submittedAt: "2026-10-16T10:00:00.000Z",
    },
    { db },
  );
  setApplicationStage("linkedin:rej-3", "rejected", { source: "mail", at: "2026-10-19T10:00:00.000Z" }, { db });

  // Pending
  recordApplication(
    {
      gigKey: "direct-ats:pend-1",
      channel: "direct",
      resumeUsed: "cto-ai-2026",
      answersUsed: {},
      confirmation: "Applied",
      submittedAt: "2026-11-10T18:00:00.000Z",
    },
    { db },
  );

  // Answer memory knockout audit entry
  saveApplicantAnswer(
    { topic: "security-clearance", question: "Do you hold an active security clearance?", answer: "No" },
    { db },
  );

  return db;
}

describe("fitment-analytics engine", () => {
  it("classifies stages into outcome cohorts accurately", () => {
    expect(classifyCohort("screen")).toBe("advanced");
    expect(classifyCohort("interview")).toBe("advanced");
    expect(classifyCohort("assessment")).toBe("advanced");
    expect(classifyCohort("offer")).toBe("advanced");
    expect(classifyCohort("rejected")).toBe("rejected");
    expect(classifyCohort("expired")).toBe("expired");
    expect(classifyCohort("ghosted")).toBe("expired");
    expect(classifyCohort("applied")).toBe("pending");
    expect(classifyCohort("viewed")).toBe("pending");
    expect(classifyCohort("withdrawn")).toBe("withdrawn");
  });

  it("produces rich cohort comparison, positive/negative phrase lifts, breakdowns, learned weights, and recommendations", () => {
    const db = seedSampleApplications();
    const report = buildFitmentAnalytics({ db, applicantRoleHint: "Fractional CTO" });

    // Summary funnel
    expect(report.summary.totalApplications).toBe(7);
    expect(report.summary.cohorts).toEqual({
      advanced: 2,
      rejected: 3,
      expired: 1,
      pending: 1,
      withdrawn: 0,
    });
    expect(report.summary.resolvedCount).toBe(6);
    expect(report.summary.advanceRate).toBeCloseTo(2 / 7, 3);
    expect(report.summary.explicitRejectRate).toBeCloseTo(3 / 7, 3);
    expect(report.summary.rejectionRate).toBeCloseTo(4 / 7, 3);

    // Cohort comparison: advanced has higher positive count, lower negative count, lower knockout & level mismatch
    expect(report.cohortComparison.advanced.avgPositivePhraseCount).toBeGreaterThan(
      report.cohortComparison.rejected.avgPositivePhraseCount,
    );
    expect(report.cohortComparison.rejected.avgNegativePhraseCount).toBeGreaterThan(
      report.cohortComparison.advanced.avgNegativePhraseCount,
    );
    expect(report.cohortComparison.rejected.knockoutAnswerRate).toBeGreaterThan(0.5);
    expect(report.cohortComparison.advanced.knockoutAnswerRate).toBe(0);
    expect(report.cohortComparison.rejected.levelMismatchRate).toBeGreaterThan(0.5);
    expect(report.cohortComparison.advanced.levelMismatchRate).toBe(0);

    // Top phrases ranked by lift
    expect(report.topNegativePhrases.length).toBeGreaterThan(0);
    expect(report.topNegativePhrases[0]!.lift).toBeGreaterThan(0);
    expect(report.topNegativePhrases.some((p) => p.phrase === "thrilled to")).toBe(true);
    expect(report.topPositivePhrases.length).toBeGreaterThan(0);
    expect(report.topPositivePhrases[0]!.lift).toBeGreaterThan(0);

    // Breakdowns
    const repeat3 = report.breakdowns.companyRepeatBucket.find((b) => b.label === "3+x");
    expect(repeat3?.total).toBe(3);
    expect(repeat3?.advanced).toBe(0);
    expect(report.breakdowns.resumeUsed.find((r) => r.label === "cto-ai-2026")?.advanced).toBe(2);
    expect(report.breakdowns.channel.find((c) => c.label === "linkedin-easy-apply")?.rejected).toBe(3);

    // Learned feature weights: positive features have positive weights, negative features have negative weights
    const weightByFeature = new Map(report.learnedWeights.map((w) => [w.feature, w]));
    expect(weightByFeature.get("has_quantified_metric")!.weight).toBeGreaterThan(0);
    expect(weightByFeature.get("has_ai_ism")!.weight).toBeLessThan(0);
    expect(weightByFeature.get("has_knockout_answer")!.weight).toBeLessThan(0);
    expect(weightByFeature.get("has_level_mismatch")!.weight).toBeLessThan(0);

    // Recommendations & answer memory audit
    expect(report.recommendations.length).toBeGreaterThanOrEqual(4);
    expect(report.recommendations.some((r) => r.priority === "high")).toBe(true);
    expect(report.answerMemoryAudit.knockoutTopics).toContain("security-clearance");
  });

  it("exports jsonl-tabular, jsonl-sft (with PII redaction by default), and memory-facts", () => {
    const db = seedSampleApplications();

    // 1. jsonl-tabular
    const tabular = exportFitmentTrainingData({ format: "jsonl-tabular", db });
    expect(tabular.redactPii).toBe(true);
    expect(tabular.recordCount).toBe(6); // excludes pending by default
    const tabLines = tabular.content.split("\n").map((line) => JSON.parse(line));
    expect(tabLines).toHaveLength(6);
    expect(tabLines.filter((r) => r.label === 1)).toHaveLength(2);
    expect(tabLines.filter((r) => r.label === 0)).toHaveLength(4);
    expect(tabLines[0].id).toMatch(/^app_[a-f0-9]{12}$/);

    // 2. jsonl-sft (must redact email & phone in draft snippet)
    const sft = exportFitmentTrainingData({ format: "jsonl-sft", db });
    expect(sft.recordCount).toBe(6);
    expect(sft.content).not.toContain("founder@example.com");
    expect(sft.content).not.toContain("555-867-5309");
    expect(sft.content).toContain("[REDACTED_EMAIL]");
    expect(sft.content).toContain("[REDACTED_PHONE]");
    const sftRows = sft.content.split("\n").map((line) => JSON.parse(line));
    expect(sftRows[0].messages).toHaveLength(3);
    expect(sftRows[0].messages[0].role).toBe("system");

    // 3. memory-facts
    const facts = exportFitmentTrainingData({ format: "memory-facts", db });
    expect(facts.recordCount).toBeGreaterThan(3);
    expect(facts.content).toContain("advance rate");
    expect(facts.content).not.toContain("founder@example.com");

    // Helper direct PII check
    expect(redactPiiText("Contact jane@corp.io or (402) 555-1212 https://linkedin.com/in/janedoe")).toBe(
      "Contact [REDACTED_EMAIL] or [REDACTED_PHONE] [REDACTED_PROFILE_URL]",
    );
  });

  it("wires get_fitment_analytics and export_fitment_training_data through the MCP server cleanly", async () => {
    seedSampleApplications();
    const { client, close } = await connectedClient();
    try {
      const analyticsRes = await client.callTool({ name: "get_fitment_analytics", arguments: {} });
      expect(analyticsRes.isError).toBeFalsy();
      const report = JSON.parse((analyticsRes.content as { text: string }[])[0]!.text);
      expect(report.summary.totalApplications).toBe(7);
      expect(report.learnedWeights.length).toBeGreaterThan(0);

      const exportRes = await client.callTool({
        name: "export_fitment_training_data",
        arguments: { format: "jsonl-sft", outputFileName: "test-sft.jsonl" },
      });
      expect(exportRes.isError).toBeFalsy();
      const exported = JSON.parse((exportRes.content as { text: string }[])[0]!.text);
      expect(exported.recordCount).toBe(6);
      expect(exported.outputPath).toContain(path.join("exports", "test-sft.jsonl"));
      expect(fs.existsSync(exported.outputPath)).toBe(true);

      // Path traversal must be rejected
      const badExport = await client.callTool({
        name: "export_fitment_training_data",
        arguments: { format: "jsonl-tabular", outputFileName: "../escape.jsonl" },
      });
      expect(badExport.isError).toBe(true);
    } finally {
      await close();
    }
  });
});
