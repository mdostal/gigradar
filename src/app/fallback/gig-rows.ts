import type { StoredGig } from "@/lib/store";
import type { HowToApplyAction, ScamAlertSummary } from "@/lib/types";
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
  /** PANT-3982: how to apply for a local opening, each action only with its evidence. */
  howToApply?: HowToApplyAction[];
}

/** One short chip per how-to-apply action, with the detail in its tooltip. */
export function howToApplyChips(actions: readonly HowToApplyAction[] | undefined): { label: string; title: string }[] {
  return (actions ?? []).map((a) => {
    if (a.kind === "apply-online") return { label: "Apply online", title: a.url };
    if (a.kind === "contact") {
      return { label: a.channel === "email" ? "Email" : "Call", title: `${a.role ?? "the employer"}: ${a.value} (published on ${a.publishedOn})` };
    }
    const offPeak = a.offPeak ? `; quieter time (estimate): ${a.offPeak.window}, ${a.offPeak.basis}` : "";
    return { label: "Walk in", title: `${a.address}; ask for ${a.askFor}; ${a.why}${offPeak}` };
  });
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
        ...(g.howToApply?.length ? { howToApply: g.howToApply } : {}),
      };
    }),
    total: open.length,
  };
}
