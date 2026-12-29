// The owner's In person settings (#727) from the raw config. Never throws:
// a broken config shows the tab without its place filters.
import { readRawConfig } from "../config/save.js";
import type { InPersonSettings } from "./view.js";

const strings = (value: unknown) => Array.isArray(value) ? value.filter((v): v is string => typeof v === "string" && !!v.trim()) : undefined;

export function readInPersonSettings(raw?: Record<string, unknown>): InPersonSettings {
  try {
    const config = raw ?? readRawConfig();
    const place = distanceSettings(config);
    const section = config.inPerson as Record<string, unknown> | undefined;
    if (!section || typeof section !== "object") return place;
    const own = typeof section.radiusMiles === "number" && section.radiusMiles > 0 ? { radiusMiles: section.radiusMiles, radiusSource: "in-person" as const } : {};
    return {
      ...place,
      ...own,
      ...(typeof section.area === "string" && section.area.trim() ? { area: section.area } : {}),
      ...(strings(section.travelCities) ? { travelCities: strings(section.travelCities) } : {}),
      ...(strings(section.topics) ? { topics: strings(section.topics) } : {}),
      ...(typeof section.eventsPerMonth === "number" ? { eventsPerMonth: section.eventsPerMonth } : {}),
    };
  } catch {
    return {};
  }
}

const record = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;

/**
 * The home base (`profile.homeBase`) and the widest radius the owner's groups
 * set (`groups[].needs.radiusMiles`): an event any of their searches would
 * accept as local comes up. `inPerson.radiusMiles` overrides the radius.
 */
function distanceSettings(config: Record<string, unknown>): Pick<InPersonSettings, "home" | "radiusMiles" | "radiusSource"> {
  const home = record(record(config.profile)?.homeBase);
  const lat = home?.lat;
  const lng = home?.lng;
  const radii = (Array.isArray(config.groups) ? config.groups : [])
    .map((group) => record(record(group)?.needs)?.radiusMiles)
    .filter((miles): miles is number => typeof miles === "number" && miles > 0);
  return {
    ...(typeof lat === "number" && typeof lng === "number" && Math.abs(lat) <= 90 && Math.abs(lng) <= 180
      ? { home: { city: typeof home?.city === "string" && home.city.trim() ? home.city : "home", lat, lng } } : {}),
    ...(radii.length ? { radiusMiles: Math.max(...radii), radiusSource: "groups" as const } : {}),
  };
}

/** A comma or newline separated list as trimmed, de-duplicated entries. */
export function splitList(text: string): string[] {
  return [...new Set(text.split(/[,\n]/).map((part) => part.trim()).filter(Boolean))];
}
