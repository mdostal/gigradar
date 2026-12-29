// Refer out (#659): the five-part score (#658) from a referred person's side.
// Pure: the gig and the person come in, nothing is read or written.
//
// Hard limits stay apart from the score, as for the owner: a gig outside the
// person's regions, or an on-site gig for someone who works remote only, is
// excluded with its reason, never scored low.
import { effectiveEngagementType, locationVerdict } from "../matching/gate.js";
import { annualPostedPay, effectiveAnnualPostedPay } from "../matching/posted-pay.js";
import {
  combineFiveParts,
  DEFAULT_SCORE_WEIGHTS,
  unknownPart,
  type FivePartScore,
  type ScorePart,
  type ScoreWeights,
} from "../matching/five-part.js";
import type { Gig } from "../types.js";
import type { ReferralPersonInput, ReferralWorkType } from "./schema.js";

export type ScorablePerson = Pick<ReferralPersonInput, "skills" | "workTypes" | "rate" | "locations" | "remoteOnly">;

export type PersonGigFit =
  | { excluded: false; score: FivePartScore; reasons: string[] }
  | { excluded: true; reason: string };

export interface PersonScoreOptions {
  weights?: ScoreWeights;
  /** What is known about the company, e.g. from research. Unknown by default. */
  company?: ScorePart;
}

/** One person's fit for one gig: the five-part score, or the hard limit that excludes them. */
export function scorePersonForGig(gig: Gig, person: ScorablePerson, opts: PersonScoreOptions = {}): PersonGigFit {
  if (person.locations?.length) {
    const verdict = locationVerdict(gig.location, person.locations);
    if (verdict.outcome === "fail") return { excluded: true, reason: `location: ${verdict.reason}` };
  }
  if (person.remoteOnly && gig.remote === false) return { excluded: true, reason: "on-site, and this person works remote only" };

  const score = combineFiveParts(
    {
      compensation: compensationPart(gig, person),
      job: jobPart(gig),
      workType: workTypePart(gig, person),
      company: opts.company ?? unknownPart("nothing on record about the company", "none"),
      match: matchPart(gig, person),
    },
    opts.weights ?? DEFAULT_SCORE_WEIGHTS,
  );
  const reasons = Object.entries(score.parts).map(([name, p]) => `${name}: ${p.score ?? "unknown"} (${p.reason})`);
  return { excluded: false, score, reasons };
}

function compensationPart(gig: Gig, person: ScorablePerson): ScorePart {
  const pay = effectiveAnnualPostedPay(gig);
  if (pay === null) return unknownPart("pay not posted", "posted rate");
  const floor = annualPostedPay(person.rate?.min !== undefined ? { min: person.rate.min, unit: person.rate.unit } : undefined);
  const ceiling = annualPostedPay(person.rate?.max !== undefined ? { max: person.rate.max, unit: person.rate.unit } : undefined);
  if (floor === undefined && ceiling === undefined) return unknownPart("no rate range on record for this person", "person");
  const low = floor ?? ceiling!;
  const high = ceiling ?? floor!;
  if (pay >= high) return { score: 10, reason: "posted pay meets the top of their range", from: "posted rate" };
  if (pay >= low) {
    const within = high > low ? (pay - low) / (high - low) : 1;
    return { score: Math.round(7 + 3 * within), reason: "posted pay is within their range", from: "posted rate" };
  }
  return { score: Math.max(0, Math.round((pay / low) * 10 - 4)), reason: "posted pay is below their range", from: "posted rate" };
}

function jobPart(gig: Gig): ScorePart {
  const length = gig.description?.trim().length ?? 0;
  if (length === 0) return unknownPart("no description yet", "gig description");
  if (length < 300) return { score: 4, reason: "short description", from: "gig description" };
  if (length < 1000) return { score: 6, reason: "description covers the basics", from: "gig description" };
  return { score: 8, reason: "full description", from: "gig description" };
}

function gigWorkType(gig: Gig): ReferralWorkType | undefined {
  if (/\binterim\b/i.test(gig.title)) return "interim";
  const type = effectiveEngagementType(gig);
  if (type === "contract-to-hire") return "contract";
  if (type) return type;
  if (gig.rate?.unit === "hour" || gig.rate?.unit === "month") return "contract";
  return undefined;
}

function workTypePart(gig: Gig, person: ScorablePerson): ScorePart {
  const type = gigWorkType(gig);
  if (!type) return unknownPart("type of work not stated", "gig");
  if (person.workTypes.includes(type)) return { score: 10, reason: `${type}, which they take`, from: "gig" };
  return { score: 2, reason: `${type}; they look for ${person.workTypes.join(", ")}`, from: "gig" };
}

function matchPart(gig: Gig, person: ScorablePerson): ScorePart {
  const text = `${gig.title}\n${gig.description ?? ""}`;
  const hits = person.skills.filter((skill) => mentions(text, skill));
  if (hits.length === 0 && !gig.description?.trim()) return unknownPart("no description to match skills against", "gig title");
  const needed = Math.min(person.skills.length, 5);
  const score = Math.min(10, Math.round((10 * hits.length) / needed));
  const reason = hits.length ? `mentions ${hits.join(", ")}` : "mentions none of their skills";
  return { score, reason, from: gig.description?.trim() ? "gig description" : "gig title" };
}

function mentions(text: string, term: string): boolean {
  const escaped = term.trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(^|[^\\p{L}\\p{N}])${escaped}($|[^\\p{L}\\p{N}])`, "iu").test(text);
}
