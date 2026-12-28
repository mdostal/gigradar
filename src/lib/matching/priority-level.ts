import { bandPoint } from "../apply/pay.js";
import type { Config, Gig } from "../types.js";
import { inferEngagementType } from "./engagement-type.js";
import { effectiveEngagementType, normalizeRate } from "./gate.js";

export type UnleveledCause = "no-levels" | "title-only" | "no-rate" | "not-comparable" | "hours-unknown" | "unknown-type" | "below-floors" | "no-match";

export interface PriorityAssignment {
  levelId: string | null;
  reasons: string[];
  cause?: UnleveledCause;
}

// Labels and keyword hits are owner text, which can itself contain figures.
function words(text: string): string {
  return text.replace(/\p{N}+/gu, "…");
}

function keywordHit(text: string, terms?: string[]): string | undefined {
  return terms?.find((term) => {
    const literal = term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return new RegExp(`(?<![\\p{L}\\p{N}_])${literal}(?![\\p{L}\\p{N}_])`, "iu").test(text);
  });
}

export function assignPriorityLevel(
  gig: Gig,
  config: Pick<Config, "apply" | "sources" | "groups">,
): PriorityAssignment {
  if (gig?.assessment === "title-only") {
    return { levelId: null, reasons: ["title-only import: not enough to place"], cause: "title-only" };
  }
  const levels = config.apply?.priorityLevels;
  if (!levels?.length) return { levelId: null, reasons: [], cause: "no-levels" };
  if (typeof gig?.title !== "string" || !gig.title.trim() ||
      (gig.description != null && typeof gig.description !== "string") ||
      (gig.matchedGroupIds != null && !Array.isArray(gig.matchedGroupIds)) ||
      [gig.rate?.min, gig.rate?.max, gig.weeklyHours].some((n) => n != null && !Number.isFinite(n))) {
    return { levelId: null, reasons: ["invalid gig"], cause: "no-match" };
  }

  const source = config.sources.find((entry) => entry.id === gig.sourceId);
  const { type, basis } = inferEngagementType(gig, source);
  const groups = gig.matchedGroupIds ?? source?.groupIds ?? config.groups.map((group) => group.id);
  const reasons: string[] = [];
  if (basis === "source-default") reasons.push(`assumed ${type} (source default)`);
  // A guess only widens: a level that took the gig without it still does.
  const guessed = basis === "title" || basis === "hourly-unit";
  const guessReason = `type inferred from ${basis === "title" ? "title" : "pay unit"}: ${type}`;
  const payType = effectiveEngagementType(gig);
  const typeWithoutGuess = payType ?? source?.assumeEngagementType;
  const reasonWithoutGuess = payType ? `type inferred from pay unit: ${payType}` : typeWithoutGuess && `assumed ${typeWithoutGuess} (source default)`;
  // Monthly pay compares with nothing until the weekly hours are known.
  const incomparable = gig.rate?.unit === "month" && !gig.weeklyHours ? "hours-unknown" : "not-comparable";
  let cause: UnleveledCause | undefined;
  // With a guess more levels are tried, so a failure on pay that compares says more than another unit.
  let otherUnit: UnleveledCause | undefined;
  let skippedForType = false;
  for (const level of levels) {
    const label = words(level.label);
    const { engagement, rate } = level;
    const accepts = (known: typeof type) => !engagement || (known ? engagement.types.includes(known) : engagement.unknownType === "include");
    const fitsGuess = guessed && accepts(type);
    if (!fitsGuess && !accepts(guessed ? typeWithoutGuess : type)) {
      if (!type) skippedForType = true;
      reasons.push(`engagement type does not match ${label}`);
      continue;
    }
    if (level.groupIds?.length && !level.groupIds.some((id) => groups.includes(id))) {
      reasons.push(`group does not match ${label}`);
      continue;
    }
    const title = keywordHit(gig.title, level.titleKeywords);
    const description = keywordHit(gig.description ?? "", level.descriptionKeywords);
    if ((level.titleKeywords?.length && !title) || (level.descriptionKeywords?.length && !description)) {
      reasons.push(`keywords do not match ${label}`);
      continue;
    }

    const point = rate?.compareAt ?? "upper-mid";
    const value = bandPoint(gig.rate, point);
    let reason = `matches ${label}`;
    if (value == null || gig.compAnomaly?.status === "flagged-unverified") {
      if (level.unbanded !== "include") {
        cause ??= "no-rate";
        reasons.push(`no verified rate for ${label}`);
        continue;
      }
      reason = `${label} includes unbanded roles`;
    } else if (rate && gig.rate) {
      // Select the point before normalization so monthly rounding happens once.
      const comparable = normalizeRate({ ...gig, rate: { unit: gig.rate.unit, min: value } }, rate.unit);
      if (comparable == null) {
        if (guessed) otherUnit ??= incomparable;
        else cause ??= incomparable;
        reasons.push(`rate not comparable for ${label}`);
        continue;
      }
      if (comparable < rate.atLeast) {
        cause ??= "below-floors";
        reasons.push(`below ${label}'s floor`);
        continue;
      }
      reason = `clears ${label} at the ${point} of the posted band`;
    }
    if (guessed && engagement) reasons.push(fitsGuess ? guessReason : reasonWithoutGuess ?? `${label} accepts unknown types`);
    reasons.push(reason);
    if (title) reasons.push(`title matches ${words(title)}`);
    if (description) reasons.push(`description matches ${words(description)}`);
    return { levelId: level.id, reasons };
  }
  if (skippedForType) cause = incomparable === "hours-unknown" ? incomparable : "unknown-type";
  if (guessed) reasons.unshift(guessReason);
  return { levelId: null, reasons, cause: cause ?? otherUnit ?? (type ? "no-match" : "unknown-type") };
}
