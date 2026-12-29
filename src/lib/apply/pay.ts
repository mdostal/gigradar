import { effectiveEngagementType, normalizeRate, postedPayCeiling } from "../matching/gate.js";
import type { Config, EngagementProfile, Gig, Rate } from "../types.js";

type PayConfig = Pick<Config, "applicationTerms" | "groups" | "sources">;
type RateUnit = EngagementProfile["rateUnit"];

export interface DraftPayTerms {
  hourlyAsk?: number;
  annualAsk?: number;
  availableWeeklyHours?: number;
}

function applicableProfiles(gig: Gig, config: Partial<PayConfig>): EngagementProfile[] {
  const type = effectiveEngagementType(gig);
  const groupIds = config.sources?.find((source) => source.id === gig.sourceId)?.groupIds;
  return (config.groups ?? [])
    .filter((group) => !groupIds || groupIds.includes(group.id))
    .flatMap((group) => group.needs.engagementProfiles)
    .filter((profile) => type ? profile.types.includes(type) : profile.rateUnit === "hour");
}

export function applicationPayUnit(gig: Gig): RateUnit {
  return effectiveEngagementType(gig) === "full-time" ? "year" : "hour";
}

export function configuredAsk(gig: Gig, config: Partial<PayConfig>, unit: RateUnit): number | undefined {
  const profile = applicableProfiles(gig, config).find((entry) => entry.rateUnit === unit && entry.askRate !== undefined);
  return profile?.askRate ?? (unit === "hour" ? config.applicationTerms?.hourlyAsk : config.applicationTerms?.annualAsk);
}

export function postedAsk(gig: Gig, unit: RateUnit): number | undefined {
  return gig.rate?.unit === unit ? postedPayCeiling(gig, unit) : undefined;
}

/** Used inside the queue transaction. The ordinal never leaves the claim. */
/** True when a private floor applies to the gig, so privatePayPriority() can tell 1 (clears it) from 0. */
export function hasPrivatePayFloor(gig: Gig, config: Partial<PayConfig>): boolean {
  return applicableProfiles(gig, config).some((profile) => profile.privateFloor !== undefined);
}

export function privatePayPriority(gig: Gig, config: Partial<PayConfig>): number {
  const profiles = applicableProfiles(gig, config);
  if (!profiles.some((profile) => profile.privateFloor !== undefined)) return 0;
  let hasUnblockedProfile = false;
  for (const profile of profiles) {
    if (profile.privateFloor === undefined) {
      const rate = normalizeRate(gig, profile.rateUnit);
      if (rate === null || rate >= profile.minRate) hasUnblockedProfile = true;
      continue;
    }
    const ceiling = postedPayCeiling(gig, profile.rateUnit);
    if (ceiling === undefined) hasUnblockedProfile = true;
    else if (ceiling >= profile.privateFloor) return 1;
  }
  return hasUnblockedProfile ? 0 : -1;
}

export class BelowPayFloorError extends Error {
  constructor() {
    super("Posted pay is below your configured pay floor.");
    this.name = "BelowPayFloorError";
  }
}

export function assertDraftPayEligible(gig: Gig, config: PayConfig): void {
  const unit = applicationPayUnit(gig);
  const hasPrivateFloor = applicableProfiles(gig, config).some((profile) => profile.privateFloor !== undefined);
  const ceiling = postedAsk(gig, unit);
  const legacyFloor = unit === "hour" ? config.applicationTerms?.hourlyFloor : config.applicationTerms?.annualFloor;
  if (hasPrivateFloor ? privatePayPriority(gig, config) < 0 : ceiling !== undefined && legacyFloor !== undefined && ceiling < legacyFloor) {
    throw new BelowPayFloorError();
  }
}

export function draftPayTerms(gig: Gig, config: PayConfig): DraftPayTerms | undefined {
  const hourlyAsk = configuredAsk(gig, config, "hour");
  const annualAsk = configuredAsk(gig, config, "year");
  if (!config.applicationTerms && hourlyAsk === undefined && annualAsk === undefined) return undefined;
  return { hourlyAsk, annualAsk, availableWeeklyHours: config.applicationTerms?.availableWeeklyHours };
}

export function bandPoint(rate: Rate | undefined, compareAt: "min" | "upper-mid" | "max"): number | undefined {
  if (rate?.min == null) return rate?.max;
  if (rate.max == null) return rate.min;
  if (compareAt === "min") return rate.min;
  if (compareAt === "max") return rate.max;
  return rate.min + 0.75 * (rate.max - rate.min);
}
