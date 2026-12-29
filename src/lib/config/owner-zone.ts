// The owner's time zone for the applications ledger (#501): the zone a
// date-only submission and the daily cap's local days are read in.
import { isValidTimeZone } from "../apply/zoned-time.js";
import { readRawConfig } from "./save.js";

/**
 * `profile.timezone` from the raw config, or "UTC" when the config has
 * none, names a zone that does not exist, or cannot be read. Never throws: recording an application is never
 * refused because the config is broken (CLAUDE.md), and only a date-only
 * day depends on the zone.
 */
export function ownerTimeZone(): string {
  try {
    const profile = readRawConfig().profile as { timezone?: unknown } | undefined;
    return typeof profile?.timezone === "string" && isValidTimeZone(profile.timezone.trim()) ? profile.timezone.trim() : "UTC";
  } catch {
    return "UTC";
  }
}
