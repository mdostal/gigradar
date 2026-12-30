// Read-only views over the RAW (unresolved) config document
// (readRawConfig()), relocated from src/app/dashboard-data.ts (PANT-1556) so
// the MCP server (src/mcp, which never imports from src/app) resolves
// groups, gate inputs and rank-bucket labels exactly the way the dashboard
// does. None of these fields can hold an `env:` secret reference.
import { DEFAULT_HIDE_OUT_OF_BAND_BY_DEFAULT } from "../matching/match-band.js";
import type { DutyFitConfig, Needs, Profile, RoleAreaConfig } from "../types.js";
import { DutyFitConfigSchema, NeedsSchema, ProfileSchema, RoleAreaConfigSchema } from "./schema.js";

/**
 * gate-reasons-in-dashboard story. Exactly the inputs matching/gate.ts's
 * explainGate() needs for one group -- the group's own Needs/RoleAreaConfig
 * plus the root Profile -- read from the RAW (unresolved) config document,
 * so no secret can ever be in it (Needs/Profile/RoleAreaConfig have no
 * `env:` fields). Sent to the client once per page, not once per gig;
 * DashboardClient runs explainGate() itself, lazily, only for the rows it
 * actually explains (the ⚠ tooltip, the open detail panel).
 */
export interface GateConfigSnapshot {
  groupId: string;
  groupLabel: string;
  needs: Needs;
  profile: Profile;
  roleArea?: RoleAreaConfig;
  /** adjacent-role-fit (PANT-4309): set when the group judges on duties, so the explanation uses the same decision as the stored tier. */
  dutyFit?: DutyFitConfig;
}

/**
 * gate-reasons-in-dashboard story. Same group-lookup convention as
 * extractEngagementProfiles() above (`groupId` omitted = first/primary
 * group). Schema-validated and tolerant: any missing/malformed piece yields
 * `null`, never a throw. An invalid `roleArea` is treated as absent, the
 * same do-nothing default gate()/tier() already give an omitted one.
 */
export function extractGateConfig(rawConfig: Record<string, unknown>, groupId?: string): GateConfigSnapshot | null {
  const groups = rawConfig.groups;
  if (!Array.isArray(groups)) return null;
  const group = groupId ? groups.find((g) => typeof g === "object" && g !== null && (g as Record<string, unknown>).id === groupId) : groups[0];
  if (typeof group !== "object" || group === null) return null;
  const g = group as Record<string, unknown>;
  if (typeof g.id !== "string" || typeof g.label !== "string") return null;
  const needs = NeedsSchema.safeParse(g.needs);
  const profile = ProfileSchema.safeParse(rawConfig.profile);
  if (!needs.success || !profile.success) return null;
  const roleArea = g.roleArea === undefined ? undefined : RoleAreaConfigSchema.safeParse(g.roleArea);
  const dutyFit = g.dutyFit === undefined ? undefined : DutyFitConfigSchema.safeParse(g.dutyFit);
  return {
    groupId: g.id,
    groupLabel: g.label,
    needs: needs.data,
    profile: profile.data,
    ...(roleArea?.success ? { roleArea: roleArea.data } : {}),
    ...(dutyFit?.success ? { dutyFit: dutyFit.data } : {}),
  };
}

/**
 * rank-buckets epic. The relevant group's own configured bucket LABELS,
 * tolerantly extracted from the RAW config document the same way
 * extractEngagementProfileSummaries() above already does — a missing/
 * malformed `rankBuckets` array (not configured at all, the common case)
 * yields `[]`, never throws. `groupId` omitted reads the FIRST/primary
 * group, same unscoped-route convention every other extractor here uses.
 * Drives the Rank Bucket filter's option list — never a hardcoded enum,
 * since bucket labels are entirely owner-named.
 */
export function extractRankBucketLabels(rawConfig: Record<string, unknown>, groupId?: string): string[] {
  const groups = rawConfig.groups;
  if (!Array.isArray(groups)) return [];
  const group = groupId ? groups.find((g) => typeof g === "object" && g !== null && (g as Record<string, unknown>).id === groupId) : groups[0];
  if (typeof group !== "object" || group === null) return [];
  const rankBuckets = (group as Record<string, unknown>).rankBuckets;
  if (!Array.isArray(rankBuckets)) return [];
  const result: string[] = [];
  for (const b of rankBuckets) {
    if (typeof b !== "object" || b === null) continue;
    const label = (b as Record<string, unknown>).label;
    if (typeof label === "string") result.push(label);
  }
  return result;
}

/**
 * rank-buckets epic, grill-pass fix. The real, config-order primary
 * group's own id -- `groups[0].id`, same anchoring convention every other
 * extractor in this file already uses for unscoped routes. Resolved HERE,
 * server-side, from the real config document, rather than guessed
 * client-side per-gig from `Object.keys(gig.matchedRankBuckets)[0]` (the
 * bug this replaces: that guess breaks when the primary group has no
 * rankBuckets configured but a secondary one does, and JS object key
 * enumeration order for integer-like keys doesn't reliably reflect
 * insertion order anyway). `undefined` when there's no configured group at
 * all (first-run, no config yet).
 */
export function resolvePrimaryGroupId(rawConfig: Record<string, unknown>): string | undefined {
  const groups = rawConfig.groups;
  if (!Array.isArray(groups)) return undefined;
  const group = groups[0];
  if (typeof group !== "object" || group === null) return undefined;
  const id = (group as Record<string, unknown>).id;
  return typeof id === "string" ? id : undefined;
}

/**
 * Resolves `groupId` (a `/[group]/` route param) against
 * `config.groups[].id` — never a slug re-derived from `label` (which the
 * owner can freely rename; see `GroupConfig.id`'s own doc comment in
 * types.ts). Returns `undefined` for an id with no matching configured
 * group (a stale bookmark after the group was renamed/removed, or a
 * genuinely wrong URL) — `[group]/page.tsx` treats that as a real 404,
 * not a silently-empty dashboard.
 */
export function resolveGroupLabel(rawConfig: Record<string, unknown>, groupId: string): string | undefined {
  const groups = rawConfig.groups;
  if (!Array.isArray(groups)) return undefined;
  const group = groups.find((g) => typeof g === "object" && g !== null && (g as Record<string, unknown>).id === groupId);
  if (typeof group !== "object" || group === null) return undefined;
  const label = (group as Record<string, unknown>).label;
  return typeof label === "string" ? label : undefined;
}

/**
 * rate-band-match-quality epic, band-filter-everywhere story. The real,
 * owner-tunable `GroupConfig.matchQuality.hideOutOfBandByDefault` for the
 * relevant group, tolerantly extracted from the RAW (unresolved) config
 * document the same way `extractEngagementProfileSummaries()`/
 * `resolveGroupLabel()` above already do — a missing/malformed field
 * falls back to `DEFAULT_HIDE_OUT_OF_BAND_BY_DEFAULT` (matching.match-band.ts's
 * own default) rather than throwing. `groupId` omitted reads the FIRST/
 * primary group, same single-group convention `extractEngagementProfileSummaries()`
 * already uses for the unscoped `/gigs`/`/today` routes.
 */
export function resolveHideOutOfBandDefault(rawConfig: Record<string, unknown>, groupId?: string): boolean {
  const groups = rawConfig.groups;
  if (!Array.isArray(groups)) return DEFAULT_HIDE_OUT_OF_BAND_BY_DEFAULT;
  const group = groupId ? groups.find((g) => typeof g === "object" && g !== null && (g as Record<string, unknown>).id === groupId) : groups[0];
  if (typeof group !== "object" || group === null) return DEFAULT_HIDE_OUT_OF_BAND_BY_DEFAULT;
  const matchQuality = (group as Record<string, unknown>).matchQuality;
  if (typeof matchQuality !== "object" || matchQuality === null) return DEFAULT_HIDE_OUT_OF_BAND_BY_DEFAULT;
  const hide = (matchQuality as Record<string, unknown>).hideOutOfBandByDefault;
  return typeof hide === "boolean" ? hide : DEFAULT_HIDE_OUT_OF_BAND_BY_DEFAULT;
}

/** Allowlist display fields. Never spread a rule (it may contain a private floor). */
export function displayLevels(raw: Record<string, unknown>) {
  const levels = (raw.apply as { priorityLevels?: unknown } | undefined)?.priorityLevels;
  if (!Array.isArray(levels)) return [];
  return levels.filter(l => typeof l?.id === "string" && typeof l.label === "string")
    .map(({ id, label }: { id: string; label: string }, index) => ({ id, label, index }));
}
