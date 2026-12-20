import { bandPoint } from "../apply/pay.js";
import type { Config, Gig } from "../types.js";
import { effectiveEngagementType, normalizeRate } from "./gate.js";

export type UnleveledCause = "no-levels" | "title-only" | "no-rate" | "not-comparable" | "unknown-type" | "below-floors" | "no-match";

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
  const known = effectiveEngagementType(gig);
  const type = known ?? source?.assumeEngagementType;
  const groups = gig.matchedGroupIds ?? source?.groupIds ?? config.groups.map((group) => group.id);
  const reasons: string[] = [];
  if (!known && type) reasons.push(`assumed ${type} (source default)`);
  let cause: UnleveledCause | undefined;
  for (const level of levels) {
    const label = words(level.label);
    const { engagement, rate } = level;
    if (engagement && (type ? !engagement.types.includes(type) : engagement.unknownType === "exclude")) {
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
        cause ??= "not-comparable";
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
    reasons.push(reason);
    if (title) reasons.push(`title matches ${words(title)}`);
    if (description) reasons.push(`description matches ${words(description)}`);
    return { levelId: level.id, reasons };
  }
  return { levelId: null, reasons, cause: cause ?? (type ? "no-match" : "unknown-type") };
}
