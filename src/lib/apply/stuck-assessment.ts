import { extractAssessment } from "../assessments/briefing.js";
import { assessmentVerdict } from "../assessments/policy.js";
import { blockerReport } from "../store/stuck-work.js";
import type { StoredGig } from "../store/types.js";
import type { Config } from "../types.js";
import type { StuckItem } from "./stuck.js";

/** The card and the agent must see the same decision for a reported assessment. */
export function stuckAssessment(item: StuckItem, gig: StoredGig, config: Partial<Config>) {
  const detail = String(blockerReport(item)?.detail ?? "").slice(0, 500);
  const details = extractAssessment(detail, { relativeTo: Date.parse(item.since) })
    ?? extractAssessment("Assessment required")!;
  return assessmentVerdict(details, config.assessmentPolicy, gig, {
    observedAt: item.since, timezone: config.profile?.timezone,
  });
}
