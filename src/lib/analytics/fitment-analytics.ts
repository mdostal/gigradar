/**
 * Application Outcome & Fitment Analytics + Training Corpus Export.
 *
 * Reads GigRadar's SQLite tables (`applications`, `gigs`, `application_drafts`,
 * `application_stage_history`, `applicant_answers`) and produces:
 *   - Outcome cohort funnel & comparison table
 *   - Top positive & negative phrases ranked by lift + frequency
 *   - Breakdowns by channel, source_id, resume_used, companyRepeatBucket, compBand, seniorityFit
 *   - Regularized empirical log-odds feature weights (`learnedWeights`)
 *   - Concrete prioritized recommendations
 *   - PII-safe training / model-memory exports (`jsonl-tabular`, `jsonl-sft`, `memory-facts`)
 */
import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { getDb } from "../store/db.js";
import { parseAnswersUsed } from "../store/applications.js";
import type { DraftContent } from "../types.js";
import {
  analyzeApplicationSignals,
  type PhraseSignalsConfig,
  type PhraseSignalSummary,
} from "./phrase-signals.js";

export type OutcomeCohort = "advanced" | "rejected" | "expired" | "pending" | "withdrawn";
export type ComparedCohort = "advanced" | "rejected" | "expired" | "pending";
export type CompanyRepeatBucket = "1x" | "2x" | "3+x";

export interface CohortMetrics {
  count: number;
  avgNegativePhraseCount: number;
  avgPositivePhraseCount: number;
  avgJdOverlapPct: number | null;
  avgMatchScore: number | null;
  avgCompanyRepeatCount: number;
  agencyRate: number;
  directRate: number;
  levelMismatchRate: number;
  knockoutAnswerRate: number;
  freshApplyRate: number | null;
}

export interface PhraseLiftEntry {
  phrase: string;
  category: string;
  totalCount: number;
  applicationCount: number;
  advancedCount: number;
  rejectedExpiredCount: number;
  advancedRate: number;
  rejectedExpiredRate: number;
  /**
   * For negative phrases: rejectedExpiredRate - advancedRate (higher = worse).
   * For positive phrases: advancedRate - rejectedExpiredRate (higher = better).
   */
  lift: number;
  sampleSnippets: string[];
}

export interface DimensionBreakdownRow {
  label: string;
  total: number;
  advanced: number;
  rejected: number;
  expired: number;
  pending: number;
  withdrawn: number;
  advanceRate: number;
  rejectionRate: number;
}

export interface LearnedFeatureWeight {
  feature: string;
  label: string;
  /** Bounded [-1, 1] regularized weight via tanh(logOdds / 2). */
  weight: number;
  /** Regularized log-odds ratio ln(odds_advanced / odds_rejected_expired). */
  logOdds: number;
  /** Raw rate difference: advancedRate - rejectedExpiredRate. */
  lift: number;
  advancedRate: number;
  rejectedExpiredRate: number;
  sampleCount: number;
  direction: "positive" | "negative" | "neutral";
}

export interface FitmentRecommendation {
  priority: "high" | "medium" | "low";
  category: string;
  title: string;
  evidence: string;
  action: string;
}

export interface AnswerMemoryAudit {
  totalSavedAnswers: number;
  knockoutTopics: string[];
}

export interface FitmentAnalyticsSummary {
  totalApplications: number;
  cohorts: Record<OutcomeCohort, number>;
  resolvedCount: number;
  advanceRate: number;
  resolvedAdvanceRate: number;
  rejectionRate: number;
  explicitRejectRate: number;
}

export interface FitmentAnalyticsReport {
  generatedAt: string;
  summary: FitmentAnalyticsSummary;
  cohortComparison: Record<ComparedCohort, CohortMetrics>;
  topNegativePhrases: PhraseLiftEntry[];
  topPositivePhrases: PhraseLiftEntry[];
  breakdowns: {
    channel: DimensionBreakdownRow[];
    sourceId: DimensionBreakdownRow[];
    resumeUsed: DimensionBreakdownRow[];
    companyRepeatBucket: DimensionBreakdownRow[];
    compBand: DimensionBreakdownRow[];
    seniorityFit: DimensionBreakdownRow[];
  };
  learnedWeights: LearnedFeatureWeight[];
  recommendations: FitmentRecommendation[];
  answerMemoryAudit: AnswerMemoryAudit;
}

export interface FitmentAnalyticsOptions {
  db?: DatabaseSync;
  phraseConfig?: PhraseSignalsConfig;
  applicantRoleHint?: string;
}

export type FitmentExportFormat = "jsonl-tabular" | "jsonl-sft" | "memory-facts";

export interface ExportFitmentOptions extends FitmentAnalyticsOptions {
  format: FitmentExportFormat;
  redactPii?: boolean;
  includePending?: boolean;
}

export interface MemoryFact {
  id: string;
  category: string;
  confidence: "high" | "medium" | "low";
  fact: string;
  evidence: string;
}

export interface FitmentExportResult {
  format: FitmentExportFormat;
  redactPii: boolean;
  recordCount: number;
  content: string;
  records: unknown[];
}

interface JoinedApplicationRow {
  gig_key: string;
  channel: string;
  resume_used: string | null;
  cover_letter_used: string | null;
  answers_used: string | null;
  confirmation: string | null;
  submitted_at: string;
  stage: string;
  source_id: string | null;
  title: string | null;
  company: string | null;
  rate_min: number | null;
  rate_max: number | null;
  rate_unit: string | null;
  posted_at: string | null;
  first_seen: string | null;
  description: string | null;
  match_score: number | null;
  tier: string | null;
  match_band: string | null;
  draft_content: string | null;
}

interface StageHistoryRow {
  gig_key: string;
  to_stage: string;
}

interface ApplicantAnswerRow {
  topic: string;
  question: string;
  answer: string;
}

interface EnrichedApplication {
  gigKey: string;
  title: string;
  company: string | null;
  normalizedCompany: string;
  sourceId: string;
  channel: string;
  resumeUsed: string;
  stage: string;
  cohort: OutcomeCohort;
  everAdvanced: boolean;
  submittedAt: string;
  matchScore: number | null;
  compBand: string;
  seniorityFit: string;
  companyRepeatCount: number;
  companyRepeatBucket: CompanyRepeatBucket;
  signals: PhraseSignalSummary;
  draftSnippet: string;
}

const ADVANCED_STAGES = new Set(["screen", "interview", "assessment", "offer"]);

export function classifyCohort(stage: string): OutcomeCohort {
  const s = stage.trim().toLowerCase();
  if (ADVANCED_STAGES.has(s)) return "advanced";
  if (s === "rejected") return "rejected";
  if (s === "expired" || s === "ghosted") return "expired";
  if (s === "withdrawn") return "withdrawn";
  return "pending";
}

function round(value: number, decimals = 4): number {
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}

function normalizeCompany(company: string | null | undefined): string {
  if (!company) return "";
  return company
    .toLowerCase()
    .replace(/\b(?:inc|llc|ltd|corp|corporation|co|company|technologies|labs|group|holdings)\b\.?/g, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

function classifyCompBand(
  rateMin: number | null,
  rateMax: number | null,
  rateUnit: string | null,
): string {
  const raw = rateMax ?? rateMin;
  if (raw === null || !Number.isFinite(raw) || raw <= 0 || !rateUnit) return "Unknown";
  if (rateUnit === "hour") {
    if (raw < 100) return "< $100/hr";
    if (raw < 175) return "$100-$174/hr";
    if (raw < 250) return "$175-$249/hr";
    return "$250+/hr";
  }
  const annual = rateUnit === "month" ? raw * 12 : raw;
  if (annual < 150_000) return "< $150k/yr";
  if (annual < 200_000) return "$150k-$199k/yr";
  if (annual < 300_000) return "$200k-$299k/yr";
  if (annual < 450_000) return "$300k-$449k/yr";
  return "$450k+/yr";
}

function classifySeniorityFit(title: string, hasLevelMismatch: boolean): string {
  if (hasLevelMismatch) return "Overqualified / Level mismatch";
  if (/\b(?:cto|chief|cio|ceo|vp|vice president|founder|fractional)\b/i.test(title)) return "Executive / Fractional";
  if (/\b(?:director|head of|engineering manager|manager)\b/i.test(title)) return "Director / Management";
  if (/\b(?:principal|staff|distinguished|architect|fellow)\b/i.test(title)) return "Staff / Principal / Architect";
  if (/\b(?:senior|sr\.?|lead)\b/i.test(title)) return "Senior / Lead IC";
  if (/\b(?:junior|jr\.?|entry|intern|associate)\b/i.test(title)) return "Entry / Junior IC";
  return "General / Unspecified";
}

function companyRepeatBucket(count: number): CompanyRepeatBucket {
  if (count <= 1) return "1x";
  if (count === 2) return "2x";
  return "3+x";
}

function extractDraftText(rawContent: string | null): string {
  if (!rawContent) return "";
  try {
    const parsed = JSON.parse(rawContent) as Partial<DraftContent>;
    const parts: string[] = [];
    if (typeof parsed.coverText === "string" && parsed.coverText.trim()) parts.push(parsed.coverText.trim());
    if (parsed.answers && typeof parsed.answers === "object") {
      for (const [q, a] of Object.entries(parsed.answers)) {
        if (typeof a === "string" && a.trim()) parts.push(`${q}: ${a.trim()}`);
      }
    }
    return parts.join("\n\n");
  } catch {
    return rawContent;
  }
}

function loadEnrichedApplications(options: FitmentAnalyticsOptions = {}): {
  records: EnrichedApplication[];
  answerMemoryAudit: AnswerMemoryAudit;
} {
  const db = options.db ?? getDb();

  const rows = db.prepare(`
    SELECT
      a.gig_key,
      a.channel,
      a.resume_used,
      a.cover_letter_used,
      a.answers_used,
      a.confirmation,
      a.submitted_at,
      a.stage,
      g.source_id,
      g.title,
      g.company,
      g.rate_min,
      g.rate_max,
      g.rate_unit,
      g.posted_at,
      g.first_seen,
      g.description,
      g.match_score,
      g.tier,
      g.match_band,
      d.content AS draft_content
    FROM applications a
    LEFT JOIN gigs g ON g.key = a.gig_key
    LEFT JOIN application_drafts d ON d.gig_key = a.gig_key
    ORDER BY a.submitted_at DESC
  `).all() as unknown as JoinedApplicationRow[];

  const historyRows = db.prepare(`
    SELECT gig_key, to_stage
    FROM application_stage_history
    WHERE kind = 'stage'
  `).all() as unknown as StageHistoryRow[];

  const everAdvancedKeys = new Set<string>();
  for (const h of historyRows) {
    if (ADVANCED_STAGES.has(h.to_stage.toLowerCase())) {
      everAdvancedKeys.add(h.gig_key);
    }
  }

  // Audit applicant_answers for knockout entries
  const savedAnswers = db.prepare("SELECT topic, question, answer FROM applicant_answers").all() as unknown as ApplicantAnswerRow[];
  const knockoutTopics: string[] = [];
  for (const row of savedAnswers) {
    const check = analyzeApplicationSignals(
      { answersUsed: { [row.question || row.topic]: row.answer } },
      options.phraseConfig,
    );
    if (check.hasKnockoutAnswer) knockoutTopics.push(row.topic);
  }

  // Count applications per normalized company
  const companyCounts = new Map<string, number>();
  for (const row of rows) {
    const norm = normalizeCompany(row.company);
    if (norm) companyCounts.set(norm, (companyCounts.get(norm) ?? 0) + 1);
  }

  const records: EnrichedApplication[] = rows.map((row) => {
    const parsedAnswers = parseAnswersUsed(row.answers_used);
    const draftText = extractDraftText(row.draft_content);
    const rateUnit: "hour" | "month" | "year" | null =
      row.rate_unit === "hour" || row.rate_unit === "month" || row.rate_unit === "year"
        ? row.rate_unit
        : null;
    const rate = rateUnit
      ? {
          unit: rateUnit,
          ...(row.rate_min !== null ? { min: row.rate_min } : {}),
          ...(row.rate_max !== null ? { max: row.rate_max } : {}),
        }
      : null;

    const signals = analyzeApplicationSignals(
      {
        coverText: row.cover_letter_used && row.cover_letter_used !== "false" ? row.cover_letter_used : null,
        draftText,
        answersUsed: parsedAnswers,
        confirmationNote: row.confirmation,
        jobTitle: row.title,
        jobDescription: row.description,
        company: row.company,
        sourceId: row.source_id,
        channel: row.channel,
        resumeUsed: row.resume_used,
        applicantRoleHint: options.applicantRoleHint,
        rate,
        postedAt: row.posted_at,
        firstSeen: row.first_seen,
        submittedAt: row.submitted_at,
      },
      options.phraseConfig,
    );

    const normCompany = normalizeCompany(row.company);
    const repeatCount = normCompany ? (companyCounts.get(normCompany) ?? 1) : 1;
    const title = row.title?.trim() || "(Untitled)";
    const cohort = classifyCohort(row.stage);

    return {
      gigKey: row.gig_key,
      title,
      company: row.company?.trim() || null,
      normalizedCompany: normCompany,
      sourceId: row.source_id?.trim() || "unknown",
      channel: row.channel?.trim() || "unknown",
      resumeUsed: row.resume_used?.trim() || "Unknown",
      stage: row.stage,
      cohort,
      everAdvanced: cohort === "advanced" || everAdvancedKeys.has(row.gig_key),
      submittedAt: row.submitted_at,
      matchScore: row.match_score,
      compBand: classifyCompBand(row.rate_min, row.rate_max, rateUnit),
      seniorityFit: classifySeniorityFit(title, signals.hasLevelMismatch),
      companyRepeatCount: repeatCount,
      companyRepeatBucket: companyRepeatBucket(repeatCount),
      signals,
      draftSnippet: draftText.slice(0, 280),
    };
  });

  return {
    records,
    answerMemoryAudit: {
      totalSavedAnswers: savedAnswers.length,
      knockoutTopics: [...new Set(knockoutTopics)].sort(),
    },
  };
}

function avg(values: number[]): number {
  if (values.length === 0) return 0;
  return round(values.reduce((acc, v) => acc + v, 0) / values.length, 3);
}

function avgNullable(values: Array<number | null>): number | null {
  const valid = values.filter((v): v is number => v !== null && Number.isFinite(v));
  if (valid.length === 0) return null;
  return round(valid.reduce((acc, v) => acc + v, 0) / valid.length, 3);
}

function computeCohortMetrics(items: EnrichedApplication[]): CohortMetrics {
  const count = items.length;
  if (count === 0) {
    return {
      count: 0,
      avgNegativePhraseCount: 0,
      avgPositivePhraseCount: 0,
      avgJdOverlapPct: null,
      avgMatchScore: null,
      avgCompanyRepeatCount: 0,
      agencyRate: 0,
      directRate: 0,
      levelMismatchRate: 0,
      knockoutAnswerRate: 0,
      freshApplyRate: null,
    };
  }
  const freshKnown = items.filter((r) => r.signals.isFreshApply !== null);
  return {
    count,
    avgNegativePhraseCount: avg(items.map((r) => r.signals.negativeCount)),
    avgPositivePhraseCount: avg(items.map((r) => r.signals.positiveCount)),
    avgJdOverlapPct: avgNullable(items.map((r) => r.signals.jdKeywordOverlapPct)),
    avgMatchScore: avgNullable(items.map((r) => r.matchScore)),
    avgCompanyRepeatCount: avg(items.map((r) => r.companyRepeatCount)),
    agencyRate: round(items.filter((r) => r.signals.isStaffingAgency).length / count, 4),
    directRate: round(items.filter((r) => !r.signals.isStaffingAgency).length / count, 4),
    levelMismatchRate: round(items.filter((r) => r.signals.hasLevelMismatch).length / count, 4),
    knockoutAnswerRate: round(items.filter((r) => r.signals.hasKnockoutAnswer).length / count, 4),
    freshApplyRate: freshKnown.length > 0
      ? round(freshKnown.filter((r) => r.signals.isFreshApply === true).length / freshKnown.length, 4)
      : null,
  };
}

function rankPhraseLifts(
  records: EnrichedApplication[],
  polarity: "negative" | "positive",
): PhraseLiftEntry[] {
  const advancedTotal = records.filter((r) => r.cohort === "advanced").length;
  const negTotal = records.filter((r) => r.cohort === "rejected" || r.cohort === "expired").length;

  const map = new Map<
    string,
    {
      phrase: string;
      category: string;
      totalCount: number;
      applicationCount: number;
      advancedCount: number;
      rejectedExpiredCount: number;
      snippets: string[];
    }
  >();

  for (const rec of records) {
    const matches = polarity === "negative" ? rec.signals.negativeMatches : rec.signals.positiveMatches;
    const seenInApp = new Set<string>();
    for (const m of matches) {
      const key = `${m.category}::${m.phrase}`;
      let entry = map.get(key);
      if (!entry) {
        entry = {
          phrase: m.phrase,
          category: m.category,
          totalCount: 0,
          applicationCount: 0,
          advancedCount: 0,
          rejectedExpiredCount: 0,
          snippets: [],
        };
        map.set(key, entry);
      }
      entry.totalCount += m.count;
      if (!seenInApp.has(key)) {
        seenInApp.add(key);
        entry.applicationCount += 1;
        if (rec.cohort === "advanced") entry.advancedCount += 1;
        if (rec.cohort === "rejected" || rec.cohort === "expired") entry.rejectedExpiredCount += 1;
      }
      for (const snip of m.snippets) {
        if (entry.snippets.length < 3 && !entry.snippets.includes(snip)) {
          entry.snippets.push(snip);
        }
      }
    }
  }

  const entries: PhraseLiftEntry[] = [];
  for (const e of map.values()) {
    const advancedRate = advancedTotal > 0 ? round(e.advancedCount / advancedTotal, 4) : 0;
    const rejectedExpiredRate = negTotal > 0 ? round(e.rejectedExpiredCount / negTotal, 4) : 0;
    const lift = polarity === "negative"
      ? round(rejectedExpiredRate - advancedRate, 4)
      : round(advancedRate - rejectedExpiredRate, 4);
    entries.push({
      phrase: e.phrase,
      category: e.category,
      totalCount: e.totalCount,
      applicationCount: e.applicationCount,
      advancedCount: e.advancedCount,
      rejectedExpiredCount: e.rejectedExpiredCount,
      advancedRate,
      rejectedExpiredRate,
      lift,
      sampleSnippets: e.snippets,
    });
  }

  entries.sort(
    (a, b) =>
      b.lift - a.lift ||
      b.applicationCount - a.applicationCount ||
      b.totalCount - a.totalCount ||
      a.phrase.localeCompare(b.phrase),
  );
  return entries.slice(0, 20);
}

function buildBreakdown(
  records: EnrichedApplication[],
  keyFn: (r: EnrichedApplication) => string,
  fixedOrder?: readonly string[],
): DimensionBreakdownRow[] {
  const buckets = new Map<string, DimensionBreakdownRow>();
  if (fixedOrder) {
    for (const label of fixedOrder) {
      buckets.set(label, {
        label,
        total: 0,
        advanced: 0,
        rejected: 0,
        expired: 0,
        pending: 0,
        withdrawn: 0,
        advanceRate: 0,
        rejectionRate: 0,
      });
    }
  }

  for (const r of records) {
    const label = keyFn(r) || "Unknown";
    let row = buckets.get(label);
    if (!row) {
      row = {
        label,
        total: 0,
        advanced: 0,
        rejected: 0,
        expired: 0,
        pending: 0,
        withdrawn: 0,
        advanceRate: 0,
        rejectionRate: 0,
      };
      buckets.set(label, row);
    }
    row.total += 1;
    row[r.cohort] += 1;
  }

  const rows = [...buckets.values()].map((row) => ({
    ...row,
    advanceRate: row.total > 0 ? round(row.advanced / row.total, 4) : 0,
    rejectionRate: row.total > 0 ? round((row.rejected + row.expired) / row.total, 4) : 0,
  }));

  if (!fixedOrder) {
    rows.sort((a, b) => b.advanceRate - a.advanceRate || b.total - a.total || a.label.localeCompare(b.label));
  }
  return rows;
}

interface FeatureExtractor {
  feature: string;
  label: string;
  predicate: (r: EnrichedApplication) => boolean;
}

const LEARNED_FEATURES: readonly FeatureExtractor[] = [
  { feature: "has_quantified_metric", label: "Includes quantified metrics (RPS, ms, %, $M, team size)", predicate: (r) => r.signals.positiveByCategory["quantified-metric"] > 0 },
  { feature: "has_shipped_system", label: "Cites shipped production systems", predicate: (r) => r.signals.positiveByCategory["shipped-system"] > 0 },
  { feature: "high_jd_overlap", label: "High JD keyword overlap (>= 35%)", predicate: (r) => (r.signals.jdKeywordOverlapPct ?? 0) >= 35 },
  { feature: "warm_or_direct", label: "Warm intro or direct employer", predicate: (r) => r.signals.isWarmOrDirect },
  { feature: "comp_aligned", label: "Posted pay aligned with target band", predicate: (r) => r.signals.isCompAligned === true },
  { feature: "fresh_apply", label: "Applied within 48h of posting", predicate: (r) => r.signals.isFreshApply === true },
  { feature: "high_match_score", label: "High GigRadar match score (>= 0.70)", predicate: (r) => (r.matchScore ?? 0) >= 0.7 },
  { feature: "has_self_disqualifying", label: "Contains self-disqualifying phrase", predicate: (r) => r.signals.negativeByCategory["self-disqualifying"] > 0 },
  { feature: "has_ai_ism", label: "Contains AI-ism cliché", predicate: (r) => r.signals.negativeByCategory["ai-ism"] > 0 },
  { feature: "has_meta_leak", label: "Contains meta/template leak", predicate: (r) => r.signals.negativeByCategory["meta-leak"] > 0 },
  { feature: "has_knockout_answer", label: "Triggered knockout form answer", predicate: (r) => r.signals.hasKnockoutAnswer },
  { feature: "has_level_mismatch", label: "Executive profile on low-band IC role", predicate: (r) => r.signals.hasLevelMismatch },
  { feature: "staffing_agency", label: "Staffing / recruiting agency listing", predicate: (r) => r.signals.isStaffingAgency },
  { feature: "repeat_company_3plus", label: "3+ applications to same company", predicate: (r) => r.companyRepeatCount >= 3 },
];

function computeLearnedWeights(records: EnrichedApplication[]): LearnedFeatureWeight[] {
  const advanced = records.filter((r) => r.cohort === "advanced");
  const neg = records.filter((r) => r.cohort === "rejected" || r.cohort === "expired");
  const alpha = 1.0;

  const weights: LearnedFeatureWeight[] = LEARNED_FEATURES.map((f) => {
    const advHits = advanced.filter(f.predicate).length;
    const negHits = neg.filter(f.predicate).length;
    const sampleCount = records.filter(f.predicate).length;

    const pAdv = (advHits + alpha) / (advanced.length + 2 * alpha);
    const pNeg = (negHits + alpha) / (neg.length + 2 * alpha);
    const oddsAdv = pAdv / (1 - pAdv);
    const oddsNeg = pNeg / (1 - pNeg);
    const logOdds = advanced.length > 0 && neg.length > 0 ? round(Math.log(oddsAdv / oddsNeg), 4) : 0;
    const weight = round(Math.tanh(logOdds / 2), 4);
    const rawAdvRate = advanced.length > 0 ? round(advHits / advanced.length, 4) : 0;
    const rawNegRate = neg.length > 0 ? round(negHits / neg.length, 4) : 0;
    const lift = round(rawAdvRate - rawNegRate, 4);
    const direction: LearnedFeatureWeight["direction"] =
      weight > 0.05 ? "positive" : weight < -0.05 ? "negative" : "neutral";

    return {
      feature: f.feature,
      label: f.label,
      weight,
      logOdds,
      lift,
      advancedRate: rawAdvRate,
      rejectedExpiredRate: rawNegRate,
      sampleCount,
      direction,
    };
  });

  weights.sort((a, b) => Math.abs(b.weight) - Math.abs(a.weight) || b.sampleCount - a.sampleCount);
  return weights;
}

function buildRecommendations(
  summary: FitmentAnalyticsSummary,
  cohortComparison: Record<ComparedCohort, CohortMetrics>,
  topNegativePhrases: PhraseLiftEntry[],
  topPositivePhrases: PhraseLiftEntry[],
  breakdowns: FitmentAnalyticsReport["breakdowns"],
  answerMemoryAudit: AnswerMemoryAudit,
): FitmentRecommendation[] {
  const recs: FitmentRecommendation[] = [];

  if (summary.totalApplications === 0) {
    recs.push({
      priority: "low",
      category: "data",
      title: "Record applications to unlock fitment cohort analytics",
      evidence: "0 recorded applications in local SQLite store.",
      action: "Record submitted applications via `record_application` or `import_applications` to start measuring phrase lifts and conversion cohorts.",
    });
    return recs;
  }

  const metaLeaks = topNegativePhrases.filter((p) => p.category === "meta-leak");
  if (metaLeaks.length > 0) {
    recs.push({
      priority: "high",
      category: "meta-leak",
      title: "Eliminate meta/template leaks before submission",
      evidence: `${metaLeaks.reduce((s, p) => s + p.applicationCount, 0)} applications contained meta-leaks (${metaLeaks.slice(0, 3).map((p) => `"${p.phrase}"`).join(", ")}).`,
      action: "Add pre-submit linter checks to block placeholders, internal tool names, and AI meta-phrases.",
    });
  }

  const selfDisq = topNegativePhrases.filter((p) => p.category === "self-disqualifying");
  if (selfDisq.length > 0) {
    recs.push({
      priority: "high",
      category: "self-disqualifying",
      title: "Stop volunteering disqualifying phrasing in drafts and answers",
      evidence: `Found self-disqualifying phrases (${selfDisq.slice(0, 3).map((p) => `"${p.phrase}"`).join(", ")}) with up to ${Math.round(selfDisq[0]!.rejectedExpiredRate * 100)}% occurrence in rejected/expired vs ${Math.round(selfDisq[0]!.advancedRate * 100)}% in advanced.`,
      action: "Reframe unfamiliar tools around transferable production architectures instead of stating gaps unprompted.",
    });
  }

  const rejKnockout = cohortComparison.rejected.knockoutAnswerRate;
  const advKnockout = cohortComparison.advanced.knockoutAnswerRate;
  if (rejKnockout > advKnockout && rejKnockout >= 0.15) {
    recs.push({
      priority: "high",
      category: "knockout-answer",
      title: "Pre-filter roles that trigger hard knockout form answers",
      evidence: `Knockout answer rate is ${Math.round(rejKnockout * 100)}% in rejected applications vs ${Math.round(advKnockout * 100)}% in advanced.${answerMemoryAudit.knockoutTopics.length > 0 ? ` Saved answer-memory knockout topics: ${answerMemoryAudit.knockoutTopics.slice(0, 4).join(", ")}.` : ""}`,
      action: "Skip on-site/relocation/clearance/non-US-currency roles at gate time instead of spending apply budget.",
    });
  }

  const rejMismatch = cohortComparison.rejected.levelMismatchRate;
  if (rejMismatch >= 0.15) {
    recs.push({
      priority: "high",
      category: "level-mismatch",
      title: "Avoid applying with an executive/CTO framing to sub-$200k IC roles",
      evidence: `Level mismatch appeared in ${Math.round(rejMismatch * 100)}% of rejected applications vs ${Math.round(cohortComparison.advanced.levelMismatchRate * 100)}% of advanced.`,
      action: "Either skip low-band IC listings or route them to an IC/Staff resume variant without executive positioning.",
    });
  }

  const repeat3 = breakdowns.companyRepeatBucket.find((b) => b.label === "3+x");
  if (repeat3 && repeat3.total >= 2 && repeat3.advanceRate < summary.advanceRate) {
    recs.push({
      priority: "medium",
      category: "repeat-company",
      title: "Cap repeat cold applications to the same company",
      evidence: `3+x repeat company applications have a ${Math.round(repeat3.advanceRate * 100)}% advance rate across ${repeat3.total} applications.`,
      action: "Limit cold applies to 1-2 targeted roles per company and switch to warm outreach for subsequent roles.",
    });
  }

  if (cohortComparison.rejected.agencyRate > cohortComparison.advanced.agencyRate + 0.1) {
    recs.push({
      priority: "medium",
      category: "agency-vs-direct",
      title: "Shift apply budget from staffing agencies toward direct employers",
      evidence: `Agency share is ${Math.round(cohortComparison.rejected.agencyRate * 100)}% in rejected vs ${Math.round(cohortComparison.advanced.agencyRate * 100)}% in advanced.`,
      action: "Deprioritize third-party staffing agencies and focus on direct ATS, founder outreach, and RFP boards.",
    });
  }

  const aiIsms = topNegativePhrases.filter((p) => p.category === "ai-ism");
  if (aiIsms.length > 0 && aiIsms[0]!.lift > 0) {
    recs.push({
      priority: "medium",
      category: "ai-ism",
      title: "Strip AI clichés from cover letters and responses",
      evidence: `Top AI-ism "${aiIsms[0]!.phrase}" appeared in ${aiIsms[0]!.applicationCount} applications (+${Math.round(aiIsms[0]!.lift * 100)}% lift in rejected/expired).`,
      action: "Replace generic filler with concrete architecture facts and measured production outcomes.",
    });
  }

  const topPos = topPositivePhrases.find((p) => p.lift > 0);
  if (topPos) {
    recs.push({
      priority: "medium",
      category: "positive-signal",
      title: `Double down on high-lift positive signal: ${topPos.phrase}`,
      evidence: `"${topPos.phrase}" (${topPos.category}) occurred in ${Math.round(topPos.advancedRate * 100)}% of advanced vs ${Math.round(topPos.rejectedExpiredRate * 100)}% of rejected/expired (+${Math.round(topPos.lift * 100)}% lift).`,
      action: "Ensure every draft leads with concrete production delivery metrics and JD-aligned system outcomes.",
    });
  }

  const bestResume = breakdowns.resumeUsed.find((r) => r.label !== "Unknown" && r.total >= 2 && r.advanceRate > 0);
  if (bestResume) {
    recs.push({
      priority: "low",
      category: "resume",
      title: `Favor top-converting resume variant "${bestResume.label}"`,
      evidence: `${Math.round(bestResume.advanceRate * 100)}% advance rate (${bestResume.advanced}/${bestResume.total}).`,
      action: "Audit resume routing rules so matching roles default to your strongest-performing resume variant.",
    });
  }

  return recs;
}

/**
 * Compute the full FitmentAnalyticsReport from GigRadar's SQLite store.
 */
export function buildFitmentAnalytics(options: FitmentAnalyticsOptions = {}): FitmentAnalyticsReport {
  const { records, answerMemoryAudit } = loadEnrichedApplications(options);

  const cohorts: Record<OutcomeCohort, number> = {
    advanced: 0,
    rejected: 0,
    expired: 0,
    pending: 0,
    withdrawn: 0,
  };
  for (const r of records) cohorts[r.cohort] += 1;

  const totalApplications = records.length;
  const resolvedCount = cohorts.advanced + cohorts.rejected + cohorts.expired;
  const summary: FitmentAnalyticsSummary = {
    totalApplications,
    cohorts,
    resolvedCount,
    advanceRate: totalApplications > 0 ? round(cohorts.advanced / totalApplications, 4) : 0,
    resolvedAdvanceRate: resolvedCount > 0 ? round(cohorts.advanced / resolvedCount, 4) : 0,
    rejectionRate: totalApplications > 0 ? round((cohorts.rejected + cohorts.expired) / totalApplications, 4) : 0,
    explicitRejectRate: totalApplications > 0 ? round(cohorts.rejected / totalApplications, 4) : 0,
  };

  const cohortComparison: Record<ComparedCohort, CohortMetrics> = {
    advanced: computeCohortMetrics(records.filter((r) => r.cohort === "advanced")),
    rejected: computeCohortMetrics(records.filter((r) => r.cohort === "rejected")),
    expired: computeCohortMetrics(records.filter((r) => r.cohort === "expired")),
    pending: computeCohortMetrics(records.filter((r) => r.cohort === "pending")),
  };

  const topNegativePhrases = rankPhraseLifts(records, "negative");
  const topPositivePhrases = rankPhraseLifts(records, "positive");

  const breakdowns = {
    channel: buildBreakdown(records, (r) => r.channel),
    sourceId: buildBreakdown(records, (r) => r.sourceId),
    resumeUsed: buildBreakdown(records, (r) => r.resumeUsed),
    companyRepeatBucket: buildBreakdown(records, (r) => r.companyRepeatBucket, ["1x", "2x", "3+x"]),
    compBand: buildBreakdown(records, (r) => r.compBand),
    seniorityFit: buildBreakdown(records, (r) => r.seniorityFit),
  };

  const learnedWeights = computeLearnedWeights(records);
  const recommendations = buildRecommendations(
    summary,
    cohortComparison,
    topNegativePhrases,
    topPositivePhrases,
    breakdowns,
    answerMemoryAudit,
  );

  return {
    generatedAt: new Date().toISOString(),
    summary,
    cohortComparison,
    topNegativePhrases,
    topPositivePhrases,
    breakdowns,
    learnedWeights,
    recommendations,
    answerMemoryAudit,
  };
}

/**
 * Redacts common PII & secret patterns (emails, phone numbers, SSNs, tokens, personal URLs)
 * before emitting SFT or training text exports.
 */
export function redactPiiText(text: string): string {
  return text
    .replace(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, "[REDACTED_EMAIL]")
    .replace(/(?:\+?1[-.\s]?)?(?:\(\d{3}\)|\d{3})[-.\s]\d{3}[-.\s]\d{4}\b/g, "[REDACTED_PHONE]")
    .replace(/\b\d{3}-\d{2}-\d{4}\b/g, "[REDACTED_SSN]")
    .replace(/\b(?:sk|pk|ghp|gho|xoxb|xoxp|AKIA)[A-Za-z0-9_-]{12,}\b/g, "[REDACTED_SECRET]")
    .replace(/https?:\/\/(?:www\.)?(?:linkedin\.com\/in|github\.com)\/[^\s)\],]+/gi, "[REDACTED_PROFILE_URL]");
}

function anonymizeId(gigKey: string): string {
  return `app_${createHash("sha256").update(gigKey).digest("hex").slice(0, 12)}`;
}

function labelForCohort(cohort: OutcomeCohort): 1 | 0 | null {
  if (cohort === "advanced") return 1;
  if (cohort === "rejected" || cohort === "expired") return 0;
  return null;
}

/**
 * Export structured fitment training records (`jsonl-tabular`, `jsonl-sft`) or
 * distilled natural-language model-memory lessons (`memory-facts`).
 */
export function exportFitmentTrainingData(options: ExportFitmentOptions): FitmentExportResult {
  const redactPii = options.redactPii ?? true;
  const includePending = options.includePending ?? false;

  if (options.format === "memory-facts") {
    const report = buildFitmentAnalytics(options);
    const facts: MemoryFact[] = [];

    facts.push({
      id: "fitment-funnel-summary",
      category: "funnel",
      confidence: report.summary.resolvedCount >= 10 ? "high" : report.summary.resolvedCount >= 3 ? "medium" : "low",
      fact: `Across ${report.summary.totalApplications} applications (${report.summary.resolvedCount} resolved), advance rate is ${Math.round(report.summary.advanceRate * 100)}% (${report.summary.cohorts.advanced} advanced, ${report.summary.cohorts.rejected} rejected, ${report.summary.cohorts.expired} expired, ${report.summary.cohorts.pending} pending).`,
      evidence: `resolvedAdvanceRate=${Math.round(report.summary.resolvedAdvanceRate * 100)}%, explicitRejectRate=${Math.round(report.summary.explicitRejectRate * 100)}%`,
    });

    for (const w of report.learnedWeights.filter((x) => x.sampleCount > 0 && x.direction !== "neutral").slice(0, 8)) {
      const verb = w.direction === "positive" ? "correlates positively with advancing" : "correlates negatively with advancing";
      facts.push({
        id: `fitment-weight-${w.feature}`,
        category: "feature-weight",
        confidence: w.sampleCount >= 8 ? "high" : w.sampleCount >= 3 ? "medium" : "low",
        fact: `${w.label} ${verb} (weight=${w.weight}, lift=${w.lift >= 0 ? "+" : ""}${Math.round(w.lift * 100)}%).`,
        evidence: `advancedRate=${Math.round(w.advancedRate * 100)}%, rejectedExpiredRate=${Math.round(w.rejectedExpiredRate * 100)}%, n=${w.sampleCount}`,
      });
    }

    for (const p of report.topNegativePhrases.slice(0, 5)) {
      facts.push({
        id: `fitment-neg-${p.category}-${p.phrase.replace(/[^a-z0-9]+/gi, "-")}`,
        category: "negative-phrase",
        confidence: p.applicationCount >= 3 ? "high" : "medium",
        fact: `Avoid negative phrase/signal "${p.phrase}" (${p.category}): appeared in ${p.applicationCount} applications (${Math.round(p.rejectedExpiredRate * 100)}% rejected/expired vs ${Math.round(p.advancedRate * 100)}% advanced).`,
        evidence: `lift=${p.lift}, totalCount=${p.totalCount}`,
      });
    }

    for (const p of report.topPositivePhrases.slice(0, 5)) {
      facts.push({
        id: `fitment-pos-${p.category}-${p.phrase.replace(/[^a-z0-9]+/gi, "-")}`,
        category: "positive-phrase",
        confidence: p.applicationCount >= 3 ? "high" : "medium",
        fact: `Reinforce positive signal "${p.phrase}" (${p.category}): appeared in ${p.applicationCount} applications (${Math.round(p.advancedRate * 100)}% advanced vs ${Math.round(p.rejectedExpiredRate * 100)}% rejected/expired).`,
        evidence: `lift=${p.lift}, totalCount=${p.totalCount}`,
      });
    }

    for (const rec of report.recommendations.slice(0, 5)) {
      facts.push({
        id: `fitment-rec-${rec.category}`,
        category: "recommendation",
        confidence: rec.priority === "high" ? "high" : rec.priority === "medium" ? "medium" : "low",
        fact: `[${rec.priority.toUpperCase()}] ${rec.title}: ${rec.action}`,
        evidence: redactPii ? redactPiiText(rec.evidence) : rec.evidence,
      });
    }

    const sanitizedFacts = redactPii
      ? facts.map((f) => ({ ...f, fact: redactPiiText(f.fact), evidence: redactPiiText(f.evidence) }))
      : facts;
    const content = sanitizedFacts.map((f) => `- [${f.category} | ${f.confidence}] ${f.fact} (${f.evidence})`).join("\n");
    return {
      format: "memory-facts",
      redactPii,
      recordCount: sanitizedFacts.length,
      content,
      records: sanitizedFacts,
    };
  }

  const { records: enriched } = loadEnrichedApplications(options);
  const filtered = enriched.filter((r) => {
    const label = labelForCohort(r.cohort);
    return includePending ? true : label !== null;
  });

  if (options.format === "jsonl-tabular") {
    const tabular = filtered.map((r) => ({
      id: redactPii ? anonymizeId(r.gigKey) : r.gigKey,
      label: labelForCohort(r.cohort),
      cohort: r.cohort,
      stage: r.stage,
      features: {
        negativePhraseCount: r.signals.negativeCount,
        positivePhraseCount: r.signals.positiveCount,
        selfDisqualifyingCount: r.signals.negativeByCategory["self-disqualifying"],
        aiIsmCount: r.signals.negativeByCategory["ai-ism"],
        metaLeakCount: r.signals.negativeByCategory["meta-leak"],
        knockoutAnswerCount: r.signals.negativeByCategory["knockout-answer"],
        levelMismatch: r.signals.hasLevelMismatch ? 1 : 0,
        quantifiedMetricCount: r.signals.positiveByCategory["quantified-metric"],
        shippedSystemCount: r.signals.positiveByCategory["shipped-system"],
        jdKeywordOverlapPct: r.signals.jdKeywordOverlapPct,
        matchScore: r.matchScore,
        companyRepeatCount: r.companyRepeatCount,
        companyRepeatBucket: r.companyRepeatBucket,
        isStaffingAgency: r.signals.isStaffingAgency ? 1 : 0,
        isWarmOrDirect: r.signals.isWarmOrDirect ? 1 : 0,
        isCompAligned: r.signals.isCompAligned === null ? null : r.signals.isCompAligned ? 1 : 0,
        isFreshApply: r.signals.isFreshApply === null ? null : r.signals.isFreshApply ? 1 : 0,
        hoursSincePosted: r.signals.hoursSincePosted,
        channel: r.channel,
        sourceId: r.sourceId,
        compBand: r.compBand,
        seniorityFit: r.seniorityFit,
        resumeUsed: redactPii ? redactPiiText(r.resumeUsed) : r.resumeUsed,
      },
    }));
    const content = tabular.map((row) => JSON.stringify(row)).join("\n");
    return {
      format: "jsonl-tabular",
      redactPii,
      recordCount: tabular.length,
      content,
      records: tabular,
    };
  }

  // jsonl-sft
  const sftRecords = filtered.map((r) => {
    const label = labelForCohort(r.cohort);
    const title = redactPii ? redactPiiText(r.title) : r.title;
    const resume = redactPii ? redactPiiText(r.resumeUsed) : r.resumeUsed;
    const negList = r.signals.negativeMatches.map((m) => `${m.category}:${m.phrase}(x${m.count})`).join(", ") || "none";
    const posList = r.signals.positiveMatches.map((m) => `${m.category}:${m.phrase}(x${m.count})`).join(", ") || "none";
    const snippet = r.draftSnippet ? (redactPii ? redactPiiText(r.draftSnippet) : r.draftSnippet) : "(no draft text)";

    const userPrompt = [
      `Evaluate application fitment and predict advancement outcome.`,
      `Role: ${title}`,
      `Channel: ${r.channel} | Source: ${r.sourceId} | Employer type: ${r.signals.isStaffingAgency ? "staffing-agency" : "direct"}`,
      `Resume: ${resume} | Comp band: ${r.compBand} | Seniority fit: ${r.seniorityFit}`,
      `Company repeat applications: ${r.companyRepeatCount} (${r.companyRepeatBucket})`,
      `Match score: ${r.matchScore ?? "unknown"} | JD keyword overlap: ${r.signals.jdKeywordOverlapPct !== null ? `${r.signals.jdKeywordOverlapPct}%` : "unknown"} | Fresh apply (<=48h): ${r.signals.isFreshApply ?? "unknown"}`,
      `Positive signals (${r.signals.positiveCount}): ${posList}`,
      `Negative signals (${r.signals.negativeCount}): ${negList}`,
      `Application excerpt: ${snippet}`,
    ].join("\n");

    const outcomeVerdict =
      label === 1 ? "ADVANCE" : label === 0 ? "REJECT_OR_EXPIRE" : "PENDING";
    const assistantCompletion = JSON.stringify({
      outcome: outcomeVerdict,
      cohort: r.cohort,
      label,
      keyNegativeSignals: r.signals.negativeMatches.map((m) => m.phrase),
      keyPositiveSignals: r.signals.positiveMatches.map((m) => m.phrase),
      hasKnockoutAnswer: r.signals.hasKnockoutAnswer,
      hasLevelMismatch: r.signals.hasLevelMismatch,
    });

    return {
      messages: [
        {
          role: "system",
          content: "You are an application fitment evaluator. Given sanitized job metadata, resume variant, and extracted phrase signals, predict whether the application advances and identify the strongest fitment drivers.",
        },
        { role: "user", content: userPrompt },
        { role: "assistant", content: assistantCompletion },
      ],
      metadata: {
        id: redactPii ? anonymizeId(r.gigKey) : r.gigKey,
        label,
        cohort: r.cohort,
        compBand: r.compBand,
        seniorityFit: r.seniorityFit,
      },
    };
  });

  const content = sftRecords.map((row) => JSON.stringify(row)).join("\n");
  return {
    format: "jsonl-sft",
    redactPii,
    recordCount: sftRecords.length,
    content,
    records: sftRecords,
  };
}
