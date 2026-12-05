import { effectiveEngagementType, postedPayCeiling } from "../matching/gate.js";
import type { Config, EngagementProfile, Gig } from "../types.js";

type PayConfig = Pick<Config, "applicationTerms" | "groups" | "sources">;
type RateUnit = EngagementProfile["rateUnit"];

export interface DraftPayTerms {
  hourlyAsk?: number;
  annualAsk?: number;
  availableWeeklyHours?: number;
}

function applicableProfiles(gig: Gig, config: Partial<PayConfig>, unit: RateUnit): EngagementProfile[] {
  const type = effectiveEngagementType(gig);
  const groupIds = config.sources?.find((source) => source.id === gig.sourceId)?.groupIds;
  return (config.groups ?? [])
    .filter((group) => !groupIds || groupIds.includes(group.id))
    .flatMap((group) => group.needs.engagementProfiles)
    .filter((profile) => profile.rateUnit === unit && (type ? profile.types.includes(type) : unit === "hour"));
}

export function applicationPayUnit(gig: Gig): RateUnit {
  return effectiveEngagementType(gig) === "full-time" ? "year" : "hour";
}

export function configuredAsk(gig: Gig, config: Partial<PayConfig>, unit: RateUnit): number | undefined {
  const profile = applicableProfiles(gig, config, unit).find((entry) => entry.askRate !== undefined);
  return profile?.askRate ?? (unit === "hour" ? config.applicationTerms?.hourlyAsk : config.applicationTerms?.annualAsk);
}

export function postedAsk(gig: Gig, unit: RateUnit): number | undefined {
  return gig.rate?.unit === unit ? postedPayCeiling(gig, unit) : undefined;
}

/** Used inside the queue transaction. The ordinal never leaves the claim. */
export function privatePayPriority(gig: Gig, config: Partial<PayConfig>): number {
  const unit = applicationPayUnit(gig);
  const profiles = applicableProfiles(gig, config, unit);
  const ceiling = postedPayCeiling(gig, unit);
  if (ceiling === undefined || !profiles.some((profile) => profile.privateFloor !== undefined)) return 0;
  if (profiles.some((profile) => profile.privateFloor !== undefined && ceiling >= profile.privateFloor)) return 1;
  return profiles.some((profile) => profile.privateFloor === undefined && ceiling >= profile.minRate) ? 0 : -1;
}

export class BelowPayFloorError extends Error {
  constructor() {
    super("Posted pay is below your configured pay floor.");
    this.name = "BelowPayFloorError";
  }
}

export function assertDraftPayEligible(gig: Gig, config: PayConfig): void {
  const unit = applicationPayUnit(gig);
  const hasPrivateFloor = applicableProfiles(gig, config, unit).some((profile) => profile.privateFloor !== undefined);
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
