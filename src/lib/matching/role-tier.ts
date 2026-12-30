import type { Gig, GroupConfig } from "../types.js";
import { dutyFit, isDutyFitOn, type ExperienceLookup } from "./duty-fit.js";
import { EMPTY_ROLE_AREA_CONFIG, tier, type TierResult } from "./tiering.js";

/**
 * A group's keyword-mode role tier (adjacent-role-fit, PANT-4309): the
 * duty-fit decision when the group has `dutyFit.enabled`, otherwise
 * tiering.ts's tier() exactly as before. Every place that derives a
 * group's keyword tier goes through here, so the dashboard, the gate, the
 * store's re-checks and the MCP tools never disagree.
 *
 * A group judged on duties needs the owner's record: calling this without
 * an `experience` lookup for such a group is a wiring bug, and it throws
 * rather than quietly falling back to the title.
 */
export function groupRoleTier(
  gig: Gig,
  group: Pick<GroupConfig, "id" | "roleArea" | "dutyFit">,
  experience?: ExperienceLookup,
): TierResult {
  if (!isDutyFitOn(group.dutyFit)) return tier(gig, group.roleArea ?? EMPTY_ROLE_AREA_CONFIG);
  if (!experience) {
    throw new Error(`gigradar matching: group "${group.id}" judges on duties (dutyFit.enabled) but no experience lookup was passed.`);
  }
  const duty = dutyFit(gig, group.roleArea, group.dutyFit, experience);
  return { tier: duty.tier, reasons: [duty.reason], duty };
}

/** True when any of these groups judges on duties, so the caller must build an experience lookup. */
export function needsExperience(groups: ReadonlyArray<Pick<GroupConfig, "dutyFit">> | undefined): boolean {
  return (groups ?? []).some((g) => isDutyFitOn(g.dutyFit));
}
