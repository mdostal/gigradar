// Search profiles (#660): a gig found for one person may fit another
// person's search better. This scores a stored gig against every other
// active profile's needs with the same assessment the scan uses
// (assessGig(); the five-part score of #658 replaces it when that lands)
// and returns only each profile's id, label and verdict. Nothing from
// another profile's config, answers or store leaves its context.
import { assessGig } from "../apply/assess.js";
import { previewConfig } from "../config/save.js";
import { getGig } from "../store/gigs.js";
import { activeProfileId, runInProfile } from "../store/profile-context.js";
import type { Config, Gig, Tier } from "../types.js";
import { listProfiles } from "./registry.js";

export interface ProfileMatchSuggestion {
  profileId: string;
  label: string;
  pass: boolean;
  score: number;
  tier: Tier;
  /** True when the gig scores higher for this profile than for the one it was found for. */
  fitsBetter: boolean;
}

export interface ProfileMatchReport {
  gigKey: string;
  /** The profile the gig is stored in, and its own verdict. */
  current: { profileId: string; pass: boolean; score: number; tier: Tier };
  /** Other active profiles the gig passes for, best score first. */
  suggestions: ProfileMatchSuggestion[];
}

/** The posting only: none of the current profile's notes, status or drafts travel with it. */
function postingOf(gig: Gig): Gig {
  const { sourceId, externalId, title, company, url, rate, weeklyHours, remote, location, contractToHire, employmentType, postedAt, closesAt, description } = gig;
  return { sourceId, externalId, title, company, url, rate, weeklyHours, remote, location, contractToHire, employmentType, postedAt, closesAt, description };
}

/** A profile's validated config, never resolving its env: references. */
function profileConfig(): Config {
  const read = previewConfig({});
  if (!read.ok) throw new Error(read.error);
  return read.data;
}

function verdict(gig: Gig): { pass: boolean; score: number; tier: Tier } {
  const assessed = assessGig(gig, profileConfig(), { deferPriority: true });
  return { pass: assessed.matchedGroupIds.length > 0, score: assessed.score, tier: assessed.tier };
}

/** Scores the active profile's gig `gigKey` for every other active profile. */
export function suggestProfileMatches(gigKey: string): ProfileMatchReport {
  const stored = getGig(gigKey);
  if (!stored) throw new Error(`no such gig: ${gigKey}`);
  const posting = postingOf(stored);
  const currentId = activeProfileId();
  const current = { profileId: currentId, ...verdict(posting) };

  const suggestions: ProfileMatchSuggestion[] = [];
  for (const profile of listProfiles()) {
    if (profile.id === currentId || profile.status !== "active") continue;
    let other: { pass: boolean; score: number; tier: Tier };
    try {
      other = runInProfile(profile.id, () => verdict(structuredClone(posting)));
    } catch {
      continue; // a profile whose config does not validate yet has nothing to suggest
    }
    if (!other.pass) continue;
    suggestions.push({ profileId: profile.id, label: profile.label, ...other, fitsBetter: other.score > current.score || !current.pass });
  }
  suggestions.sort((a, b) => b.score - a.score);
  return { gigKey, current, suggestions };
}
