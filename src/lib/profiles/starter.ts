// A first needs group for a new search profile (#660), from the few fields
// the dashboard's add form asks for. The person's full needs (more groups,
// location, buckets) are edited afterwards in their own config, with that
// profile selected. Nothing here is copied from the owner's needs.
import type { EngagementType } from "../types.js";

export interface StarterNeeds {
  /** Hourly floor in the person's currency. */
  minRate: number;
  /** Hourly rate that counts as high; defaults to 1.5x the floor. */
  highRate?: number;
  types: EngagementType[];
  remoteOnly: boolean;
}

export function starterNeedsGroup(needs: StarterNeeds): Record<string, unknown> {
  if (!Number.isFinite(needs.minRate) || needs.minRate <= 0) throw new Error("the hourly floor must be a positive number");
  const highRate = needs.highRate ?? Math.round(needs.minRate * 1.5);
  if (!Number.isFinite(highRate) || highRate < needs.minRate) throw new Error("the high rate must be at least the hourly floor");
  if (needs.types.length === 0) throw new Error("pick at least one engagement type");
  return {
    id: "main",
    label: "Main search",
    needs: {
      engagementProfiles: [
        { id: "main", label: "Main", types: needs.types, minRate: needs.minRate, highRate, maxHours: 40, maxHoursAtHighRate: 40, rateUnit: "hour" },
      ],
      freshStageOnly: false,
      remoteOnly: needs.remoteOnly,
    },
  };
}
