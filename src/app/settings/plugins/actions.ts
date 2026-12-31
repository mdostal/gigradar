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
import { forgetPartnerKey, keyProblem, keyVariable, readPartnerKey, savePartnerKey } from "@/lib/plugins/partner-key";
import { checkPlugin, pluginEnabled, realProbes } from "@/lib/plugins/manager";
import { moveSession, sessionPlacements } from "@/lib/plugins/portunus";

function refresh() {
  revalidatePath("/settings/plugins");
  revalidatePath("/settings");
  revalidatePath("/config");
}

function knownPlugin(id: string): boolean {
  return pluginManifest().plugins.some((p) => p.id === id);
}

type PluginEntry = { enabled?: boolean; url?: string; token?: string };
type PluginSettings = Record<string, PluginEntry>;

function currentPlugins(raw: Record<string, unknown>): PluginSettings {
  const value = raw.plugins;
  return typeof value === "object" && value !== null && !Array.isArray(value) ? { ...(value as PluginSettings) } : {};
}

/** Writes one plugin's entry, dropping keys left at their default so an untouched plugin leaves no trace in config. */
function savePluginEntry(raw: Record<string, unknown>, id: string, entry: PluginEntry): ActionResult<null> {
  const plugins = currentPlugins(raw);
  const next: PluginEntry = {};
  if (entry.enabled === false) next.enabled = false;
  if (entry.url) next.url = entry.url;
  if (entry.token) next.token = entry.token;
  if (Object.keys(next).length) plugins[id] = next;
  else delete plugins[id];
  const saved = saveConfig({ plugins });
  if (saved.ok) return actionOk(null);
  // Before first-run setup there is no config.json, and one without a profile is not valid.
  return actionErr(new Error(Object.keys(raw).length ? saved.error : "Finish setup first: save your profile on the Config page, then change this."));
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
    if (entry.probe.kind !== "http" && entry.probe.kind !== "mcp") return actionErr(new Error(`${entry.name} has no address to set.`));
    const raw = readRawConfig();
    const result = savePluginEntry(raw, id, { ...currentPlugins(raw)[id], url: url.trim() || undefined });
    if (result.ok) refresh();
    return result;
  } catch (e) {
    return actionErr(e);
  }
}

/**
 * Saves a partner's key and checks it (PANT-4914). The key is tried first, so
 * one the partner refuses never replaces a key that works. When the partner
 * is not open the key is kept and the answer says what is left to do.
 */
export async function connectPluginAction(id: string, key: string): Promise<ActionResult<{ connected: boolean; detail: string }>> {
  enterProfile(await renderedProfile());
  try {
    const entry = pluginManifest().plugins.find((p) => p.id === id);
    if (!entry) return actionErr(new Error(`Unknown plugin "${id}".`));
    if (entry.probe.kind !== "mcp") return actionErr(new Error(`${entry.name} does not use a key here.`));
    if (typeof key !== "string") return actionErr(new Error("Paste the key first."));
    const value = key.trim();
    const problem = keyProblem(value);
    if (problem) return actionErr(new Error(problem));
    const raw = readRawConfig();
    if (!pluginEnabled(id, raw)) return actionErr(new Error(`Switch ${entry.name} on first.`));
    let refused = false;
    const state = await checkPlugin(entry, raw, {
      probes: {
        ...realProbes,
        readKey: () => value,
        mcp: async (url, k, testCall) => {
          const answer = await realProbes.mcp!(url, k, testCall);
          refused = answer.outcome === "refused" || answer.outcome === "unconfirmed";
          return answer;
        },
      },
    });
    if (refused) return actionErr(new Error(`${entry.name} did not accept this key, so it was not saved. Copy it again and retry.`));
    const variable = keyVariable(currentPlugins(raw)[id]?.token, entry.probe.keyEnv);
    const stored = savePartnerKey(variable, value);
    if (!stored.ok) return actionErr(new Error("The key could not be saved. Check that GigRadar can write its settings folder."));
    // Before first-run setup the key alone is enough: the check then reads the manifest's own variable.
    if (Object.keys(raw).length > 0) {
      const saved = savePluginEntry(raw, id, { ...currentPlugins(raw)[id], token: `env:${variable}` });
      if (!saved.ok) return saved;
    }
    refresh();
    return actionOk({ connected: state.status === "connected", detail: state.detail });
  } catch (e) {
    return actionErr(e);
  }
}

/** Forgets a partner's key on this side. The partner's own list keeps GigRadar until it is removed there. */
export async function forgetPluginKeyAction(id: string): Promise<ActionResult<null>> {
  enterProfile(await renderedProfile());
  try {
    const entry = pluginManifest().plugins.find((p) => p.id === id);
    if (entry?.probe.kind !== "mcp") return actionErr(new Error("This plugin has no key to remove."));
    const raw = readRawConfig();
    const current = currentPlugins(raw)[id];
    const variable = keyVariable(current?.token, entry.probe.keyEnv);
    const cleared = forgetPartnerKey(variable);
    if (!cleared.ok) return actionErr(new Error("The key could not be removed. Check that GigRadar can write its settings folder."));
    if (current?.token) {
      const saved = savePluginEntry(raw, id, { ...current, token: undefined });
      if (!saved.ok) return saved;
    }
    refresh();
    const outside = [variable, entry.probe.keyEnv].find((name) => readPartnerKey(name));
    if (outside) {
      return actionErr(new Error(`The saved key is gone, but ${outside} is also set outside GigRadar. Remove it there too.`));
    }
    return actionOk(null);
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
