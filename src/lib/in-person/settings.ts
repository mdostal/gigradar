// The owner's In person settings (#727) from the raw config. Never throws:
// a broken config shows the tab without its place filters.
import { readRawConfig } from "../config/save.js";
import type { InPersonSettings } from "./view.js";

const strings = (value: unknown) => Array.isArray(value) ? value.filter((v): v is string => typeof v === "string" && !!v.trim()) : undefined;

export function readInPersonSettings(raw?: Record<string, unknown>): InPersonSettings {
  try {
    const section = (raw ?? readRawConfig()).inPerson as Record<string, unknown> | undefined;
    if (!section || typeof section !== "object") return {};
    return {
      ...(typeof section.area === "string" && section.area.trim() ? { area: section.area } : {}),
      ...(strings(section.travelCities) ? { travelCities: strings(section.travelCities) } : {}),
      ...(strings(section.topics) ? { topics: strings(section.topics) } : {}),
      ...(typeof section.eventsPerMonth === "number" ? { eventsPerMonth: section.eventsPerMonth } : {}),
    };
  } catch {
    return {};
  }
}

/** A comma or newline separated list as trimmed, de-duplicated entries. */
export function splitList(text: string): string[] {
  return [...new Set(text.split(/[,\n]/).map((part) => part.trim()).filter(Boolean))];
}
