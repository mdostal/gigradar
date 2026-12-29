// Search profiles (#660): the dashboard's profile pick is one value for the
// whole server process, so an action from a tab rendered for one person
// could otherwise act on whoever was picked since, in another tab or while
// the action awaited. Every tab sends the profile its page was rendered for
// (search-profile-switcher.tsx adds the header to its own requests), and
// every server action starts with
//
//   enterProfile(await renderedProfile());
//
// which runs the rest of the action for that profile.
import { headers } from "next/headers";
import { activeProfileId, assertValidProfileId } from "@/lib/store/profile-context";

export const RENDERED_PROFILE_HEADER = "x-gigradar-profile";

/**
 * The profile the calling page was rendered for. Without the header (a
 * single-profile install, a form posted before the page loaded its
 * scripts, a call from a test) it is the profile active now, so the action
 * at least stays on one profile from start to end.
 */
export async function renderedProfile(): Promise<string> {
  let sent: string | undefined;
  try {
    sent = (await headers()).get(RENDERED_PROFILE_HEADER)?.trim() || undefined;
  } catch {
    // Outside a request (tests, scripts): no tab to follow.
  }
  return sent ? assertValidProfileId(sent) : activeProfileId();
}
