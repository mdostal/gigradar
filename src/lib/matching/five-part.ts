// The five-part gig score (#658): compensation, the job, type of work,
// company and match, each 0-10 or unknown, combined into 0-100. Unknown
// parts are left out and the rest is scaled to 100, minus a small deduction
// per unknown part; with fewer than three known parts the total is capped,
// so a posting that says almost nothing ranks low without being rejected.
//
// Pure: who the score is for (the owner, or a person the owner refers out,
// #659) is decided by whoever fills in the parts.

export const SCORE_PARTS = ["compensation", "job", "workType", "company", "match"] as const;
export type ScorePartName = (typeof SCORE_PARTS)[number];

export interface ScorePart {
  /** 0-10, or null when unknown. */
  score: number | null;
  /** One line saying why. */
  reason: string;
  /** Where the score came from, e.g. "posted rate", "gig description", "employer note". */
  from: string;
}

export type ScoreParts = Record<ScorePartName, ScorePart>;
export type ScoreWeights = Record<ScorePartName, number>;

/** Roughly equal, compensation a little higher (#658). */
export const DEFAULT_SCORE_WEIGHTS: ScoreWeights = { compensation: 25, job: 20, workType: 20, company: 15, match: 20 };
/** Points taken off the total per unknown part. */
export const UNKNOWN_PART_DEDUCTION = 3;
/** Highest total when fewer than three parts are known. */
export const FEW_KNOWN_CAP = 40;

export interface FivePartScore {
  /** 0-100, rounded. */
  total: number;
  parts: ScoreParts;
  unknown: ScorePartName[];
  /** True when fewer than three parts were known and the total was capped. */
  capped: boolean;
}

export function unknownPart(reason: string, from: string): ScorePart {
  return { score: null, reason, from };
}

export function combineFiveParts(parts: ScoreParts, weights: ScoreWeights = DEFAULT_SCORE_WEIGHTS): FivePartScore {
  const known = SCORE_PARTS.filter((p) => parts[p].score !== null && weights[p] > 0);
  const unknown = SCORE_PARTS.filter((p) => parts[p].score === null);
  const weight = known.reduce((sum, p) => sum + weights[p], 0);
  const scaled = weight > 0 ? known.reduce((sum, p) => sum + clamp(parts[p].score!, 0, 10) * weights[p], 0) / weight * 10 : 0;
  let total = Math.max(0, scaled - unknown.length * UNKNOWN_PART_DEDUCTION);
  const capped = known.length < 3 && total > FEW_KNOWN_CAP;
  if (capped) total = FEW_KNOWN_CAP;
  return { total: Math.round(total), parts, unknown, capped };
}

function clamp(n: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, n));
}
