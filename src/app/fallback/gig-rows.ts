import type { StoredGig } from "@/lib/store";
import type { ScamAlertSummary } from "@/lib/types";
import { evaluateScamAlertGate, getCounterpartyVerificationForGig } from "@/lib/forensics/counterparty-vet";

/** How many gigs the fallback page lists. The full list, with filters, is `list_gigs` over MCP. */
export const FALLBACK_GIG_LIMIT = 50;

export interface FallbackGigRow {
  compAnomaly?: StoredGig["compAnomaly"];
  scamAlert?: ScamAlertSummary;
  key: string;
  title: string;
  company?: string;
  url: string;
  sourceId: string;
  status: StoredGig["status"];
  tier: "green" | "yellow";
}

/**
 * The fallback page's read-only gig list: open green and yellow gigs
 * (not archived, not ignored), green first, newest first within a tier
 * (the order `listGigs()` returns), capped at
 * `FALLBACK_GIG_LIMIT`. `total` is the count before the cap.
 */
export function fallbackGigRows(gigs: readonly StoredGig[], limit = FALLBACK_GIG_LIMIT): { rows: FallbackGigRow[]; total: number } {
  const open = gigs.filter(
    (g): g is StoredGig & { tier: "green" | "yellow" } =>
      (g.tier === "green" || g.tier === "yellow") && g.status !== "archived" && g.status !== "ignored",
  );
  // Array.prototype.sort is stable, so the incoming order holds within a tier.
  open.sort((a, b) => (a.tier === b.tier ? 0 : a.tier === "green" ? -1 : 1));
  return {
    rows: open.slice(0, limit).map((g) => {
      let scamAlert: ScamAlertSummary | undefined;
      try {
        scamAlert = evaluateScamAlertGate(getCounterpartyVerificationForGig(g)).warning ?? undefined;
      } catch {
        scamAlert = undefined;
      }
      return {
        ...(g.compAnomaly ? { compAnomaly: g.compAnomaly } : {}),
        ...(scamAlert ? { scamAlert } : {}),
        key: g.key,
        title: g.title,
        company: g.company,
        url: g.url,
        sourceId: g.sourceId,
        status: g.status,
        tier: g.tier,
      };
    }),
    total: open.length,
  };
}
