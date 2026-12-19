import type { ApplicationLedgerEntry, StageHistoryEntry, StoredGig } from "../store/index.js";
import { filterApplicationsByRange, type MetricsDateRange } from "./metrics-calc.js";

const REASONS: [string, RegExp][] = [
  ["Experience or qualifications", /\b(?:lack(?:ed|ing)?|insufficient|more|required|requirements?|stronger|seeking)\b.{0,50}\b(?:experience|qualification|skills?|expertise)\b|\b(?:experience|skills?|qualifications?)\b.{0,35}\b(?:mismatch|did not meet|fell short)\b/i],
  ["Compensation", /\b(?:salary|compensation|rate|pay)\b.{0,45}\b(?:too high|too low|mismatch|outside|above|below|budget|expectations)\b|\b(?:over|outside) (?:our |the )?budget\b/i],
  ["Location or work authorization", /\b(?:cannot sponsor|unable to sponsor|sponsorship is unavailable|work authorization required|must (?:live|reside|be based)|location mismatch)\b/i],
  ["Availability", /\b(?:availability mismatch|start date|schedule conflict|unable to start)\b/i],
  ["Role filled or closed", /\b(?:role|position|opening)\b.{0,45}\b(?:filled|closed|cancelled|canceled|on hold)\b/i],
  ["Another candidate selected", /\b(?:selected|chose|hired|proceed(?:ed|ing)? with|move forward with) (?:another|other|a different) candidate/i],
];

export function feedbackTexts(
  gigs: readonly StoredGig[],
  applications: readonly ApplicationLedgerEntry[],
  history: readonly StageHistoryEntry[],
  range: MetricsDateRange,
  now: number,
) {
  const cohort = filterApplicationsByRange(applications, range, now);
  const submissionDates = new Map(cohort.map((app) => [app.gigKey, Date.parse(app.submittedAt)]));
  const rejected = new Set(history.filter((row) => row.kind === "stage" && row.toStage === "rejected"
    && Date.parse(row.at) >= (submissionDates.get(row.gigKey) ?? Infinity) && Date.parse(row.at) <= now)
    .map((row) => row.gigKey));
  return gigs.flatMap((gig) => gig.outcomeReason === "rejected" && rejected.has(gig.key) && gig.outcomeNote?.trim()
    ? [gig.outcomeNote.trim()]
    : []);
}

export function countFeedbackReasons(texts: readonly string[]) {
  const counts = new Map<string, number>();
  for (const text of texts) {
    const matches = REASONS.filter(([, pattern]) => pattern.test(text)).map(([label]) => label);
    for (const reason of matches.length ? matches : ["No recognized reason"]) {
      counts.set(reason, (counts.get(reason) ?? 0) + 1);
    }
  }
  return [...counts].map(([reason, count]) => ({ reason, count }))
    .sort((a, b) => b.count - a.count || a.reason.localeCompare(b.reason));
}
