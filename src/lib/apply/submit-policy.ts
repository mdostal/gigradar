// The owner's submit policy (Config.submitPolicy): which SubmitMode applies
// to a given gig. Pure functions over config and the gig; no store, no
// network. evaluateAutoFire() (autofire.ts) is the only decision engine and
// calls resolveSubmitMode() first.
//
// The mode is the owner's setting. Nothing in the core pins it: `manual`,
// `on-approval`, `graduated` and `auto` are all supported, with a default
// and per source/tier/group overrides.
import type { Config, Gig, SubmitMode, SubmitPolicyConfig, SubmitPolicyOverride, Tier } from "../types.js";

/**
 * What an omitted `Config.submitPolicy` means in an existing config: the
 * `autoFire` rules decide, as before this setting existed. Owners who set
 * up gigradar before the policy keep what they had.
 */
export const LEGACY_DEFAULT_SUBMIT_MODE: SubmitMode = "graduated";

/**
 * The mode a new install starts in (PANT-5048): gigradar sends nothing
 * until the owner picks another mode. The first save of a config writes it
 * as `submitPolicy.default` (saveConfig()), so later reads see it as set.
 */
export const FRESH_INSTALL_SUBMIT_MODE: SubmitMode = "manual";

/**
 * The default mode a raw (unresolved) config document names: its own
 * `submitPolicy.default`, else `manual` when there is no config yet (an
 * empty document, as readRawConfig() returns before the first save), else
 * LEGACY_DEFAULT_SUBMIT_MODE.
 */
export function rawDefaultSubmitMode(raw: Record<string, unknown>): string {
  const policy = typeof raw.submitPolicy === "object" && raw.submitPolicy !== null
    ? (raw.submitPolicy as Record<string, unknown>)
    : {};
  if (typeof policy.default === "string") return policy.default;
  return Object.keys(raw).length === 0 ? FRESH_INSTALL_SUBMIT_MODE : LEGACY_DEFAULT_SUBMIT_MODE;
}

export const DEFAULT_AUTO_TIERS: readonly Tier[] = ["green"];

/**
 * The daily cap `on-approval` and `auto` use when neither the policy nor the
 * matching override sets one. Owner decision (PANT-1879): 3, the same as an
 * autoFire rule's default `dailyCap`; conservative while submissions go out
 * in the owner's name.
 */
export const DEFAULT_SUBMIT_DAILY_CAP = 3;

/** The daily cap for a gig under `on-approval`/`auto`: the matching override's, else the policy's, else DEFAULT_SUBMIT_DAILY_CAP. */
export function resolveSubmitDailyCap(policy: SubmitPolicyConfig | undefined, override?: SubmitPolicyOverride): number {
  return override?.dailyCap ?? policy?.dailyCap ?? DEFAULT_SUBMIT_DAILY_CAP;
}

/**
 * The policy's default mode and daily cap, as the dashboard names them.
 * Reads the raw (unresolved, possibly malformed) config document.
 */
export function submitPolicySummary(raw: Record<string, unknown>): { mode: string; dailyCap: number } {
  const policy = typeof raw.submitPolicy === "object" && raw.submitPolicy !== null
    ? (raw.submitPolicy as Record<string, unknown>)
    : {};
  return {
    mode: rawDefaultSubmitMode(raw),
    dailyCap: typeof policy.dailyCap === "number" ? policy.dailyCap : DEFAULT_SUBMIT_DAILY_CAP,
  };
}

export interface ResolvedSubmitMode {
  mode: SubmitMode;
  /** Where the mode came from, for the decision's reasons. */
  from: "override" | "default" | "unset";
  override?: SubmitPolicyOverride;
}

/** One (tier, band) the gig has: per matched group, or the flat tier/band for a gig with no group data. */
export function gigTierEntries(gig: Gig): { groupId: string | undefined; tier: Tier | undefined; band: Gig["matchBand"] }[] {
  const tiers = gig.matchedGroupTiers;
  if (tiers && Object.keys(tiers).length > 0) {
    return Object.entries(tiers).map(([groupId, tier]) => ({ groupId, tier, band: gig.matchedGroupBands?.[groupId] }));
  }
  return [{ groupId: undefined, tier: gig.tier, band: gig.matchBand }];
}

function overrideMatches(o: SubmitPolicyOverride, gig: Gig): boolean {
  if (o.sourceId !== undefined && o.sourceId !== gig.sourceId) return false;
  if (o.groupId === undefined && o.tier === undefined) return true;
  return gigTierEntries(gig).some((e) => (o.groupId === undefined || e.groupId === o.groupId) && (o.tier === undefined || e.tier === o.tier));
}

/**
 * The mode for `gig`: the first matching override, else the policy's
 * default, else `graduated` when no policy is set (a config saved before
 * the policy existed; a new install's first save writes `manual`).
 */
export function resolveSubmitMode(gig: Gig, config: Pick<Config, "submitPolicy">): ResolvedSubmitMode {
  const policy = config.submitPolicy;
  if (!policy) return { mode: LEGACY_DEFAULT_SUBMIT_MODE, from: "unset" };
  const override = (policy.overrides ?? []).find((o) => overrideMatches(o, gig));
  if (override) return { mode: override.mode, from: "override", override };
  return { mode: policy.default, from: "default" };
}

/**
 * `auto` mode's fit check: some group (the same one) has an allowed tier
 * and, unless turned off, an in-band rate. When the mode came from an
 * override scoped to a group or tier, only the (group, tier) entries that
 * override matched count: an `auto` override for group A must not fire on
 * the gig's fit in group B, whose mode is something else.
 *
 * A tier-scoped override narrows, it never widens: the tier must ALSO be in
 * `autoTiers` (owner decision, PANT-1879). An `auto` override for `yellow`
 * with `autoTiers: ["green"]` fires on nothing.
 */
export function passesAutoFit(gig: Gig, policy: SubmitPolicyConfig | undefined, override?: SubmitPolicyOverride): boolean {
  const tiers = policy?.autoTiers ?? DEFAULT_AUTO_TIERS;
  const requireInBand = policy?.requireInBand ?? true;
  return gigTierEntries(gig)
    .filter((e) => (override?.groupId === undefined || e.groupId === override.groupId) && (override?.tier === undefined || e.tier === override.tier))
    .some((e) => e.tier !== undefined && tiers.includes(e.tier) && (!requireInBand || e.band === "in-band"));
}
