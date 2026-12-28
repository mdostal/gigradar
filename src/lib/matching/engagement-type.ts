// A gig's engagement type for matching, with the signal it came from. Unlike
// gate.ts's effectiveEngagementType(), which pay asks and private floors use,
// this may guess. A guess is never stored as the gig's `employmentType`.
import type { EngagementType, Gig, SourceConfig } from "../types.js";

export type TypeBasis = "contract-to-hire" | "stated" | "title" | "yearly-unit" | "source-default" | "hourly-unit" | "unknown";

const word = (pattern: string) => new RegExp(`(?<![\\p{L}\\p{N}_])(?:${pattern})(?![\\p{L}\\p{N}_])`, "iu");
const FRACTIONAL_TITLE = word("fractional|part[- ]time");
const CONTRACT_TITLE = word("interim");

/** The strongest signal wins, in the order of `TypeBasis`. */
export function inferEngagementType(
  gig: Gig,
  source?: Pick<SourceConfig, "assumeEngagementType">,
): { type?: EngagementType; basis: TypeBasis } {
  if (gig.contractToHire === true) return { type: "contract-to-hire", basis: "contract-to-hire" };
  if (gig.employmentType) return { type: gig.employmentType, basis: "stated" };
  if (FRACTIONAL_TITLE.test(gig.title)) return { type: "fractional", basis: "title" };
  if (CONTRACT_TITLE.test(gig.title)) return { type: "contract", basis: "title" };
  if (gig.rate?.unit === "year" && gig.compAnomaly?.status !== "flagged-unverified") return { type: "full-time", basis: "yearly-unit" };
  if (source?.assumeEngagementType) return { type: source.assumeEngagementType, basis: "source-default" };
  if (gig.rate?.unit === "hour") return { type: "contract", basis: "hourly-unit" };
  return { type: undefined, basis: "unknown" };
}
