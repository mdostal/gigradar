// What-works analytics for assessment invites (PANT-1966): how many came in,
// by kind and by the verdict the owner's policy gives them. Pure: the rows
// come from listAssessmentHistory().
import { ASSESSMENT_KINDS } from "../assessments/kinds.js";
import type { AssessmentHistoryEntry } from "../store/assessments.js";
import { filterHistoryByRange, type MetricsDateRange } from "./metrics-calc.js";

type VerdictCounts = { take: number; decline: number; ask: number; total: number };
export type AssessmentKindKey = (typeof ASSESSMENT_KINDS)[number] | "unknown";

export interface AssessmentAnalytics {
  total: number;
  byVerdict: VerdictCounts;
  /** Every kind, "unknown" last, each split by verdict. */
  byKind: Array<{ kind: AssessmentKindKey } & VerdictCounts>;
  /** Invites sent before anyone had spoken with the applicant. */
  beforeConversation: number;
  /** Invites the owner declined (recorded or replied). */
  declined: number;
}

const empty = (): VerdictCounts => ({ take: 0, decline: 0, ask: 0, total: 0 });

export function computeAssessmentAnalytics(entries: readonly AssessmentHistoryEntry[], range: MetricsDateRange, nowMs: number): AssessmentAnalytics {
  const rows = filterHistoryByRange(entries.map((entry) => ({ ...entry, at: entry.observedAt })), range, nowMs)
    .filter((entry) => Date.parse(entry.at) <= nowMs);
  const byVerdict = empty();
  const byKind = new Map<AssessmentKindKey, VerdictCounts>([...ASSESSMENT_KINDS, "unknown" as const].map((kind) => [kind, empty()]));
  for (const row of rows) {
    const bucket = byKind.get(row.kind ?? "unknown")!;
    bucket[row.verdict] += 1;
    bucket.total += 1;
    byVerdict[row.verdict] += 1;
    byVerdict.total += 1;
  }
  return {
    total: rows.length,
    byVerdict,
    byKind: [...byKind].map(([kind, counts]) => ({ kind, ...counts })),
    beforeConversation: rows.filter((row) => row.beforeConversation === true).length,
    declined: rows.filter((row) => row.decision === "declined").length,
  };
}
