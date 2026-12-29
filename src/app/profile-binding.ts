// Search profiles (#660): the dashboard's profile pick is one value for the
// whole server process, so an action from a tab rendered for one person
// could otherwise act on whoever was picked since, in another tab or while
// the action awaited. Every tab sends the profile its page was rendered for
// (each page renders a RenderedProfileMarker; rendered-profile-client.ts
// adds the header to the tab's own requests), and every server action
// starts with
//
//   enterProfile(await renderedProfile());
//
// which runs the rest of the action for that profile.
import { headers } from "next/headers";
import { getProfile } from "@/lib/profiles/registry";
import { activeProfileId, assertValidProfileId } from "@/lib/store/profile-context";

export const RENDERED_PROFILE_HEADER = "x-gigradar-profile";

/**
 * The profile the calling page was rendered for. Without the header (a
 * form posted before the page loaded its scripts, a call from a test) it
 * is the profile active now, so the action at least stays on one profile
 * from start to end. A tab still showing a removed profile is refused
 * rather than recreating that person's data directory.
 */
export async function renderedProfile(): Promise<string> {
  let sent: string | undefined;
  try {
    sent = (await headers()).get(RENDERED_PROFILE_HEADER)?.trim() || undefined;
  } catch {
    // Outside a request (tests, scripts): no tab to follow.
  }
  if (!sent) return activeProfileId();
  const id = assertValidProfileId(sent);
  if (!getProfile(id)) throw new Error(`This page shows search profile "${id}", which no longer exists. Reload the page.`);
  return id;
}
