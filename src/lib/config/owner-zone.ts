// The owner's time zone for the applications ledger (#501): the zone a
// date-only submission and the daily cap's local days are read in.
import { readRawConfig } from "./save.js";

/**
 * `profile.timezone` from the raw config, or "UTC" when the config has
 * none or cannot be read. Never throws: recording an application is never
 * refused because the config is broken (CLAUDE.md), and only a date-only
 * day depends on the zone.
 */
export function ownerTimeZone(): string {
  try {
    const profile = readRawConfig().profile as { timezone?: unknown } | undefined;
    return typeof profile?.timezone === "string" && profile.timezone.trim() ? profile.timezone : "UTC";
  } catch {
    return "UTC";
  }
}
