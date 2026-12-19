// Small gig display helpers shared by the pages that survive PANT-1559
// (the interview workspace); they used to live in dashboard-client.tsx.
import type { GigStatus, OutcomeReason, StoredGig } from "@/lib/store";

export const STATUS_LABEL: Record<GigStatus, string> = {
  new: "New",
  applied: "Applied",
  interview: "Interview",
  archived: "Archived",
  ignored: "Ignored",
};

/** Short labels that sit next to STATUS_LABEL's "Archived" (e.g. "Archived (Rejected)"). */
export const OUTCOME_LABEL: Record<OutcomeReason, string> = {
  rejected: "Rejected",
  "client-pulled": "Pulled by client",
  "scope-removed": "Role removed",
  "archived-inactive": "Archived for inactivity",
  filled: "Position filled",
  withdrawn: "Withdrawn/closed",
  expired_unapplied: "Missed — closed before we applied",
};

/** Tier color reads the same in every theme: inline custom-property references, not per-theme classes. */
export const TIER_BADGE_STYLE: Record<string, { color: string; background: string }> = {
  green: { color: "var(--tier-green)", background: "color-mix(in srgb, var(--tier-green) 16%, transparent)" },
  yellow: { color: "var(--tier-yellow)", background: "color-mix(in srgb, var(--tier-yellow) 16%, transparent)" },
  red: { color: "var(--tier-red)", background: "color-mix(in srgb, var(--tier-red) 16%, transparent)" },
};
export const TIER_BADGE_FALLBACK_STYLE = { color: "var(--text-secondary, #64748b)", background: "var(--surface-bg-raised, #f1f5f9)" };

export function formatRate(rate: StoredGig["rate"]): string {
  if (!rate) return "—";
  const { min, max, unit } = rate;
  if (min != null && max != null) return `$${min}–$${max}/${unit}`;
  if (min != null) return `$${min}+/${unit}`;
  if (max != null) return `up to $${max}/${unit}`;
  return `/${unit}`;
}

export function formatDate(iso: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleDateString();
}
