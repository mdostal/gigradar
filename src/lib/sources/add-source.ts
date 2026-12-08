// Adding a source to config.json and turning one on or off: the logic
// behind agent-chat's add_source tool and the MCP server's add_source /
// set_source_enabled (PANT-1558), so the two front doors build the same
// SourceConfig.
//
// Both read the FRESH raw config (never a resolved snapshot), so the id
// collision check and the write agree on the same document, and both save
// through saveConfig(): validated, raw secrets refused, nothing written on
// failure.
import { readRawConfig, saveConfig } from "../config/save.js";
import { registeredTrackerSourceIds } from "../trackers/register-all.js";
import { trackerIdPattern } from "../trackers/id.js";
import type { SourceConfig } from "../types.js";
import { SOURCE_PRESETS, sourceConfigFromPreset } from "./source-presets.js";

export type AddSourceInput =
  /** A preset from SOURCE_PRESETS; `url` / `hint` replace the preset's placeholder ones. */
  | { presetId: string; url?: string; hint?: string }
  /** A custom-llm source for any listings page. */
  | { presetId?: undefined; sourceId: string; url: string; hint?: string };

export interface AddSourceResult {
  source: SourceConfig;
  /** The preset's label, or the new id for a custom source. */
  label: string;
  /** The platform usually emails application updates, so connecting Gmail is worth offering. */
  suggestsGmailDigest: boolean;
  /** The id looks like a board with an applications page but no status tracker is registered for it. */
  suggestsTrackerScaffold: boolean;
}

function rawSourceList(): unknown[] {
  const raw = readRawConfig();
  return Array.isArray(raw.sources) ? [...(raw.sources as unknown[])] : [];
}

function idOf(source: unknown): string | undefined {
  const id = typeof source === "object" && source !== null ? (source as Record<string, unknown>).id : undefined;
  return typeof id === "string" ? id : undefined;
}

/** `wanted`, or `wanted-2`, `wanted-3`, … when it's taken. */
function freeId(wanted: string, taken: Set<string>): string {
  let id = wanted;
  for (let suffix = 2; taken.has(id); suffix += 1) id = `${wanted}-${suffix}`;
  return id;
}

/** Appends a new, enabled source and saves. Throws with saveConfig()'s message when the config won't validate. */
export function addSource(input: AddSourceInput): AddSourceResult {
  const sources = rawSourceList();
  const existingIds = sources.map(idOf).filter((id): id is string => id !== undefined);
  let source: SourceConfig;
  let label: string;
  let suggestsGmailDigest = false;

  if (input.presetId !== undefined) {
    const preset = SOURCE_PRESETS.find((p) => p.id === input.presetId);
    if (!preset) throw new Error(`add_source: unknown presetId "${input.presetId}" -- call list_source_presets first.`);
    source = sourceConfigFromPreset(preset, existingIds);
    if (input.url || input.hint) {
      source = { ...source, settings: { ...source.settings, ...(input.url && { url: input.url }), ...(input.hint && { hint: input.hint }) } };
    }
    suggestsGmailDigest = preset.suggestsGmailDigest ?? false;
    label = preset.label;
  } else {
    if (!input.sourceId || !input.url) throw new Error("add_source: either presetId, or sourceId + url, is required.");
    const id = freeId(input.sourceId, new Set(existingIds));
    source = { id, enabled: true, kind: "custom-llm", settings: { url: input.url, ...(input.hint && { hint: input.hint }) } };
    label = id;
  }

  sources.push(source);
  const result = saveConfig({ sources });
  if (!result.ok) throw new Error(result.error);
  return {
    source,
    label,
    suggestsGmailDigest,
    suggestsTrackerScaffold: trackerIdPattern.test(source.id) && !registeredTrackerSourceIds().includes(source.id),
  };
}

/** Turns one configured source on or off. Idempotent; the rest of the source is kept as it is. */
export function setSourceEnabled(sourceId: string, enabled: boolean): { id: string; enabled: boolean } {
  const sources = rawSourceList();
  const index = sources.findIndex((s) => idOf(s) === sourceId);
  if (index === -1) throw new Error(`set_source_enabled: no configured source "${sourceId}" -- call list_sources for the ids.`);
  sources[index] = { ...(sources[index] as Record<string, unknown>), enabled };
  const result = saveConfig({ sources });
  if (!result.ok) throw new Error(result.error);
  return { id: sourceId, enabled };
}
