// The name a person knows a board by, for notification text (PANT-4782).
import { platformForSource } from "../accounts/platforms.js";
import { platformLabel } from "../metrics/platform-label.js";

/** `fallback` when nothing but an internal id is known. */
export function boardName(id: string, fallback: string): string {
  const registered = platformForSource(id).label;
  // "Workday (one entry, a tenant per employer)" is Workday.
  const label = (registered !== id ? registered : platformLabel(id)).replace(/\s*\(.*\)$/, "");
  return label === id ? fallback : label;
}
