import { activeProfileId } from "@/lib/store/profile-context";
import { RenderedProfileSync } from "./rendered-profile-sync";

/**
 * Search profiles (#660): every page renders this, so the tab knows which
 * profile the page on screen shows and its server actions run for that
 * profile (rendered-profile-client.ts, profile-binding.ts). A page, unlike
 * the root layout, is rendered again on every navigation.
 */
export function RenderedProfileMarker() {
  return <RenderedProfileSync id={activeProfileId()} />;
}
