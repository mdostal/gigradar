// Accounts registry (PANT-1941): "you added a source or tracker for a
// platform you have no account entry for -- create one?" Pure, client-safe.

import type { AccountConfig } from "../types.js";
import { platformForSource, platformForTracker } from "./platforms.js";

export interface AccountOffer {
  platform: string;
  label: string;
  /** The configured source ids and active tracker ids that reach this platform. */
  sourceIds: string[];
  trackerIds: string[];
  /** A starting entry the owner can save as is or edit first. */
  suggested: AccountConfig;
}

/** True when some account covers the platform, or links one of the ids. */
function covered(accounts: readonly AccountConfig[], platform: string, sourceIds: readonly string[], trackerIds: readonly string[]): boolean {
  return accounts.some((a) =>
    a.platform === platform
    || (a.sourceIds ?? []).some((id) => sourceIds.includes(id))
    || (a.trackerIds ?? []).some((id) => trackerIds.includes(id)));
}

function freeId(base: string, taken: ReadonlySet<string>): string {
  const slug = base.toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "") || "account";
  if (!taken.has(slug)) return slug;
  for (let n = 2; ; n += 1) if (!taken.has(`${slug}-${n}`)) return `${slug}-${n}`;
}

/**
 * One offer per platform that an enabled source or an active tracker reads
 * but no account covers. `activeTrackers` maps tracker id -> its source id.
 */
export function missingAccountOffers(
  accounts: readonly AccountConfig[],
  sources: readonly { id: string; enabled: boolean }[],
  activeTrackers: ReadonlyMap<string, string>,
): AccountOffer[] {
  const byPlatform = new Map<string, { label: string; sourceIds: string[]; trackerIds: string[] }>();
  const entry = (id: string, label: string) => {
    const found = byPlatform.get(id) ?? { label, sourceIds: [], trackerIds: [] };
    byPlatform.set(id, found);
    return found;
  };
  for (const s of sources) {
    if (!s.enabled) continue;
    const p = platformForSource(s.id);
    entry(p.id, p.label).sourceIds.push(s.id);
  }
  for (const [trackerId, sourceId] of activeTrackers) {
    if (!sources.some((s) => s.id === sourceId && s.enabled)) continue;
    const p = platformForTracker(trackerId, sourceId);
    entry(p.id, p.label).trackerIds.push(trackerId);
  }
  const taken = new Set(accounts.map((a) => a.id));
  const offers: AccountOffer[] = [];
  for (const [platform, { label, sourceIds, trackerIds }] of byPlatform) {
    if (covered(accounts, platform, sourceIds, trackerIds)) continue;
    const id = freeId(platform, taken);
    taken.add(id);
    offers.push({ platform, label, sourceIds, trackerIds, suggested: { id, platform, label } });
  }
  return offers;
}
