import { readRawConfig } from "@/lib/config/save";
import { SOURCE_ORIGINS } from "@/lib/sources/origins";

/**
 * Sources that can offer an inline "Capture login" on an issue: every
 * `SOURCE_ORIGINS` source, or a custom source declared
 * `settings.customAuth: "browser-session"`. Read from the raw (unresolved)
 * config, never `loadConfig()` (CLAUDE.md, Secret handling).
 */
export function captureEligibleSourceIds(): string[] {
  const raw = readRawConfig();
  const sources = Array.isArray(raw.sources) ? raw.sources : [];
  const ids: string[] = [];
  for (const s of sources) {
    if (typeof s !== "object" || s === null) continue;
    const entry = s as Record<string, unknown>;
    const id = typeof entry.id === "string" ? entry.id : undefined;
    if (!id) continue;
    const settings = typeof entry.settings === "object" && entry.settings !== null ? (entry.settings as Record<string, unknown>) : undefined;
    if (id in SOURCE_ORIGINS || settings?.customAuth === "browser-session") ids.push(id);
  }
  return ids;
}
