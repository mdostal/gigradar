// Board care fixes (#661): every proposed change carries its exact text and
// a kind. Only a plain fact the owner already confirmed (in config) may be
// applied without asking, and only when the owner's policy says so; every
// other kind always waits for approval. A paid upgrade is never proposed
// to an owner who said free only.
import { createHash } from "node:crypto";

/** fact: a plain fact from the owner's config (location, availability, an end date, the current resume). */
export const FIX_KINDS = ["fact", "publish", "claim", "rate", "headline", "deletion", "message", "join", "terms"] as const;
export type FixKind = typeof FIX_KINDS[number];

/** Kinds that always wait for the owner, whatever the policy. */
export const ALWAYS_APPROVE: readonly FixKind[] = ["claim", "rate", "headline", "deletion", "message", "join", "terms"];

export interface FixPolicy {
  /** apply: confirmed facts may be applied straight away; approve (the default): they wait like everything else. */
  confirmedFacts: "apply" | "approve";
  /** The owner said free only: paid upgrades are never proposed. */
  freeOnly: boolean;
}

export interface ProposedFix {
  area: string;
  kind: FixKind;
  field?: string;
  /** The exact text to enter, or the exact action. */
  text: string;
  why: string;
  url?: string;
  /** True when `text` comes from a value the owner confirmed. */
  confirmed: boolean;
  /** True when the change needs a paid plan. */
  paid?: boolean;
}

export interface PlannedFix extends ProposedFix {
  id: string;
  accountId: string;
  /** apply: may be applied now under the owner's policy; approve: waits for the owner with this exact text. */
  mode: "apply" | "approve";
}

export function careFixPolicy(raw: unknown): FixPolicy {
  const c = typeof raw === "object" && raw !== null ? raw as Record<string, unknown> : {};
  const policy = typeof c.fixPolicy === "object" && c.fixPolicy !== null ? c.fixPolicy as Record<string, unknown> : {};
  return { confirmedFacts: policy.confirmedFacts === "apply" ? "apply" : "approve", freeOnly: c.freeOnly === true };
}

export function careItemId(parts: unknown[]): string {
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex").slice(0, 32);
}

export function fixMode(fix: Pick<ProposedFix, "kind" | "confirmed">, policy: FixPolicy): PlannedFix["mode"] {
  return fix.kind === "fact" && fix.confirmed && policy.confirmedFacts === "apply" ? "apply" : "approve";
}

/** Gives each fix its id and mode; a paid fix under free only is dropped and reported in `suppressed`. */
export function planFixes(accountId: string, fixes: readonly ProposedFix[], policy: FixPolicy) {
  const planned: PlannedFix[] = [];
  const suppressed: string[] = [];
  for (const fix of fixes) {
    if (fix.paid && policy.freeOnly) {
      suppressed.push(`${fix.area}: ${fix.text} (paid; free only)`);
      continue;
    }
    planned.push({ ...fix, id: careItemId(["fix", accountId, fix.area, fix.kind, fix.field ?? "", fix.text]), accountId, mode: fixMode(fix, policy) });
  }
  return { planned, suppressed };
}
