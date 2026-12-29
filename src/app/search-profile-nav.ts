// Server side of the header's search profile switcher (#660). Null on a
// single-profile install, so nothing changes there. A selection whose
// profile was removed elsewhere (over MCP) falls back to the owner's own.
import { getProfile, hasOtherProfiles, listProfiles } from "@/lib/profiles/registry";
import { activeProfileId, DEFAULT_PROFILE_ID, setProcessProfile } from "@/lib/store/profile-context";
import type { SearchProfileNav } from "./search-profile-switcher";

export function readSearchProfileNav(): SearchProfileNav | null {
  try {
    if (!getProfile(activeProfileId())) setProcessProfile(DEFAULT_PROFILE_ID);
    if (!hasOtherProfiles()) return null;
    return {
      activeId: activeProfileId(),
      profiles: listProfiles().map(({ id, label, status }) => ({ id, label, status })),
    };
  } catch {
    // Registry unreadable (no vault key yet): the owner's own search.
    return null;
  }
}
