"use server";

// Settings → Plugins (PANT-3931): the owner's on/off switch and address for
// each plugin, and moving a source's session to Portunus and back.
import { enterProfile } from "@/lib/store/profile-context";
import { renderedProfile } from "@/app/profile-binding";
import { revalidatePath } from "next/cache";
import { actionErr, actionOk, type ActionResult } from "@/lib/actions/result";
import { forgetPortunusAvailability, isPortunusAvailable } from "@/lib/auth/session-backend";
import { readRawConfig, saveConfig } from "@/lib/config/save";
import { pluginManifest } from "@/lib/plugins/manifest";
import { checkPlugin, pluginEnabled } from "@/lib/plugins/manager";
import { moveSession, sessionPlacements } from "@/lib/plugins/portunus";

function refresh() {
  revalidatePath("/settings/plugins");
  revalidatePath("/settings");
  revalidatePath("/config");
}

function knownPlugin(id: string): boolean {
  return pluginManifest().plugins.some((p) => p.id === id);
}

type PluginSettings = Record<string, { enabled?: boolean; url?: string }>;

function currentPlugins(raw: Record<string, unknown>): PluginSettings {
  const value = raw.plugins;
  return typeof value === "object" && value !== null && !Array.isArray(value) ? { ...(value as PluginSettings) } : {};
}

/** Writes one plugin's entry, dropping keys left at their default so an untouched plugin leaves no trace in config. */
function savePluginEntry(raw: Record<string, unknown>, id: string, entry: { enabled?: boolean; url?: string }): ActionResult<null> {
  const plugins = currentPlugins(raw);
  const next: { enabled?: boolean; url?: string } = {};
  if (entry.enabled === false) next.enabled = false;
  if (entry.url) next.url = entry.url;
  if (Object.keys(next).length) plugins[id] = next;
  else delete plugins[id];
  const saved = saveConfig({ plugins });
  return saved.ok ? actionOk(null) : actionErr(new Error(saved.error));
}

export async function setPluginEnabledAction(id: string, enabled: boolean): Promise<ActionResult<null>> {
  enterProfile(await renderedProfile());
  try {
    if (!knownPlugin(id)) return actionErr(new Error(`Unknown plugin "${id}".`));
    const raw = readRawConfig();
    if (!enabled && id === "plugin.portunus") {
      // A session found in the vault only by the keepalive blocks the switch only while Portunus can
      // still hand it back; when it cannot, the keepalive is not using it either, and refusing would trap the owner.
      const onPortunus = sessionPlacements(raw).filter((p) => p.backend === "portunus");
      const reachable = onPortunus.some((p) => p.implicit) && await isPortunusAvailable();
      const stranded = onPortunus.filter((p) => !p.implicit || reachable).map((p) => p.sourceId);
      if (stranded.length) {
        return actionErr(new Error(
          `Portunus still holds the session for ${stranded.join(", ")}. Move ${stranded.length === 1 ? "it" : "them"} back to the local vault first.`,
        ));
      }
    }
    const result = savePluginEntry(raw, id, { ...currentPlugins(raw)[id], enabled });
    if (result.ok) refresh();
    return result;
  } catch (e) {
    return actionErr(e);
  }
}

/** Sets where an HTTP plugin is reached; an empty address goes back to the env var or the default. */
export async function setPluginUrlAction(id: string, url: string): Promise<ActionResult<null>> {
  enterProfile(await renderedProfile());
  try {
    const entry = pluginManifest().plugins.find((p) => p.id === id);
    if (!entry) return actionErr(new Error(`Unknown plugin "${id}".`));
    if (entry.probe.kind !== "http") return actionErr(new Error(`${entry.name} has no address to set.`));
    const raw = readRawConfig();
    const result = savePluginEntry(raw, id, { ...currentPlugins(raw)[id], url: url.trim() || undefined });
    if (result.ok) refresh();
    return result;
  } catch (e) {
    return actionErr(e);
  }
}

export async function moveSessionAction(sourceId: string, to: "local" | "portunus"): Promise<ActionResult<string>> {
  enterProfile(await renderedProfile());
  try {
    if (to !== "local" && to !== "portunus") return actionErr(new Error("Choose the local vault or Portunus."));
    if (to === "portunus") {
      const raw = readRawConfig();
      if (!pluginEnabled("plugin.portunus", raw)) return actionErr(new Error("Switch the Portunus plugin on first."));
      // Same rule as the window: moving in needs Portunus connected inside its tested range.
      const entry = pluginManifest().plugins.find((p) => p.id === "plugin.portunus")!;
      const { status } = await checkPlugin(entry, raw);
      if (status === "not-installed") return actionErr(new Error("Portunus is not installed on this machine. Install it, then press Check again."));
      if (status === "version-mismatch") return actionErr(new Error("This Portunus version is outside the tested range. Install the pinned version (command on its card), then press Check again."));
      if (status !== "connected") return actionErr(new Error("Portunus is not answering. Check its card, then press Check again."));
    }
    const result = await moveSession(sourceId, to);
    if (!result.ok) return actionErr(new Error(result.error));
    refresh();
    return actionOk(result.message);
  } catch (e) {
    return actionErr(e);
  }
}

/** "Check again": forgets the cached `portunus --version` answer so the next render probes afresh. */
export async function recheckPluginsAction(): Promise<ActionResult<null>> {
  enterProfile(await renderedProfile());
  forgetPortunusAvailability();
  refresh();
  return actionOk(null);
}
