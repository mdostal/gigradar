// Unknown pay (#657): the listing posts no figure. It is its own marker, apart
// from the match band (a gig with no rate is "in-band" there, since the gate
// lets an unposted rate pass) and apart from "check pay" (a posted figure that
// looks wrong). Unknown pay is not low pay: it may be higher, lower, or a
// full-time role that suits a fractional offer. Derived from the stored rate
// each time, so it clears the moment a rate is saved.
import type { Gig } from "../types.js";
import { effectiveEngagementType } from "./gate.js";

/** The gig fields the pay markers read. */
export type PayMarkerFields = Pick<Gig, "rate" | "contractToHire" | "employmentType" | "compAnomaly">;

/** True when the gig has no posted pay figure. */
export function isPayUnknown(gig: Pick<Gig, "rate">): boolean {
  return gig.rate?.min == null && gig.rate?.max == null;
}

/**
 * A full-time role with unknown pay: a candidate to pitch as fractional.
 * Only a flag for the owner; nothing is drafted or sent because of it.
 */
export function isFractionalPitchCandidate(gig: PayMarkerFields): boolean {
  return isPayUnknown(gig) && effectiveEngagementType(gig) === "full-time";
}

/** The pay markers list surfaces show beside a gig. Empty when pay is known. */
export function payMarkers(gig: PayMarkerFields): { payUnknown?: true; fractionalPitch?: true } {
  if (!isPayUnknown(gig)) return {};
  return { payUnknown: true, ...(isFractionalPitchCandidate(gig) && { fractionalPitch: true as const }) };
}
