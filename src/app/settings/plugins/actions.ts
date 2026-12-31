"use server";

// Settings → Plugins (PANT-3931): the owner's on/off switch and address for
// each plugin, and moving a source's session to Portunus and back.
import { enterProfile } from "@/lib/store/profile-context";
import { renderedProfile } from "@/app/profile-binding";
import { revalidatePath } from "next/cache";
import { actionErr, actionOk, type ActionResult } from "@/lib/actions/result";
import { forgetPortunusAvailability, isPortunusAvailable } from "@/lib/auth/session-backend";
import { ConfigObjectSchema } from "@/lib/config/schema";
import { readRawConfig, saveConfig } from "@/lib/config/save";
import { pluginManifest } from "@/lib/plugins/manifest";
import { forgetPartnerKey, keyProblem, keyVariable, readPartnerKey, savePartnerKey } from "@/lib/plugins/partner-key";
import { ASK_MINUTES, askPartner, collectAnswer, dropAsk, endConnection, forgetConnection, keepAsk, openAsk, readConnection, saveConnection, type OpenAsk } from "@/lib/plugins/connect";
import { runningApp, runningAppById } from "@/lib/plugins/local-app";
import { ownApp } from "@/lib/local-address";
import { checkPlugin, pluginBaseUrl, pluginEnabled, realProbes } from "@/lib/plugins/manager";
import { moveSession, sessionPlacements } from "@/lib/plugins/portunus";

function refresh() {
  revalidatePath("/settings/plugins");
  revalidatePath("/settings/works-well");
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
  return actionErr(new Error(Object.keys(raw).length ? saved.error : "Finish setup first: in Settings, choose what you are looking for and press Save config. Then change this."));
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

/** Looks for a partner at an address and keeps the address only when the partner is there (PANT-4914). */
export async function connectAddressAction(id: string, url: string): Promise<ActionResult<{ connected: boolean }>> {
  enterProfile(await renderedProfile());
  try {
    const entry = pluginManifest().plugins.find((p) => p.id === id);
    if (!entry) return actionErr(new Error(`Unknown plugin "${id}".`));
    if (entry.probe.kind !== "http") return actionErr(new Error(`${entry.name} is not connected by its address.`));
    const address = typeof url === "string" ? url.trim() : "";
    const raw = readRawConfig();
    if (!pluginEnabled(id, raw)) return actionErr(new Error(`Switch ${entry.name} on first.`));
    const own = { ...currentPlugins(raw)[id], url: address };
    const problem = address ? ConfigObjectSchema.shape.plugins.safeParse({ [id]: own }).error?.issues[0]?.message : "Enter an address first.";
    if (problem) return actionErr(new Error(problem));
    const state = await checkPlugin(entry, { ...raw, plugins: { ...currentPlugins(raw), [id]: own } });
    // Another version is still the right program; the page then says what is wrong with it.
    if (state.status !== "connected" && state.status !== "version-mismatch") {
      return actionErr(new Error(state.status === "error" ? state.detail : `${entry.name} does not answer at ${address}. Start it, or enter the address it shows when it starts.`));
    }
    const saved = savePluginEntry(raw, id, own);
    if (!saved.ok) return saved;
    refresh();
    return actionOk({ connected: state.status === "connected" });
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
        // This key is what is being tried, not a connection made with one click.
        readConnection: () => null,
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
    if (entry.probe.connect) await endHeldConnection(entry.probe.connect.env);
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

function forgetPastedKey(id: string, keyEnv: string): { variable: string; result: ActionResult<null> } {
  const raw = readRawConfig();
  const current = currentPlugins(raw)[id];
  const variable = keyVariable(current?.token, keyEnv);
  const cleared = forgetPartnerKey(variable);
  if (!cleared.ok) return { variable, result: actionErr(new Error("The key could not be removed. Check that GigRadar can write its settings folder.")) };
  return { variable, result: current?.token ? savePluginEntry(raw, id, { ...current, token: undefined }) : actionOk(null) };
}

/** Forgets a partner's key on this side. The partner's own list keeps GigRadar until it is removed there. */
export async function forgetPluginKeyAction(id: string): Promise<ActionResult<null>> {
  enterProfile(await renderedProfile());
  try {
    const entry = pluginManifest().plugins.find((p) => p.id === id);
    if (entry?.probe.kind !== "mcp") return actionErr(new Error("This plugin has no key to remove."));
    const { variable, result } = forgetPastedKey(id, entry.probe.keyEnv);
    if (!result.ok) return result;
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

/** Ends a held connection on both sides. False when the partner could not be told. */
async function endHeldConnection(variable: string): Promise<boolean> {
  const held = readConnection(variable);
  if (!held) return true;
  const app = await runningAppById(held.app.id);
  const told = app !== null && await endConnection(app, held);
  const cleared = forgetConnection(variable);
  if (!cleared.ok) throw new Error("The connection could not be removed. Check that GigRadar can write its settings folder.");
  return told;
}

/** Asks a partner on this computer to connect (PANT-4914). The owner answers in the partner's own window. */
export async function askPluginAction(id: string): Promise<ActionResult<null>> {
  enterProfile(await renderedProfile());
  try {
    const entry = pluginManifest().plugins.find((p) => p.id === id);
    if (entry?.probe.kind !== "mcp" || !entry.probe.connect || !entry.probe.localName) {
      return actionErr(new Error("GigRadar cannot connect to this plugin with one click."));
    }
    const { name } = entry;
    const raw = readRawConfig();
    if (!pluginEnabled(id, raw)) return actionErr(new Error(`Switch ${name} on first.`));
    if (pluginBaseUrl(entry, raw, process.env)) {
      return actionErr(new Error(`An address is set for ${name}, so it needs a key. Paste one below, or clear the address first.`));
    }
    const app = runningApp(entry.probe.localName);
    if (!app?.id || !app.name) return actionErr(new Error(`${name} is not open. Open it, then press Connect.`));
    if (!app.connect) return actionErr(new Error(`This ${name} takes no connections. Update it, or paste a key below.`));
    const own = ownApp();
    if (!own) return actionErr(new Error(`GigRadar has no name on this computer right now, so ${name} would not recognise it. Restart GigRadar, or paste a key below.`));
    const answer = await askPartner(app, own, entry.probe.connect.asks);
    if (answer.outcome !== "asked") {
      return actionErr(new Error({
        unreachable: `${name} does not answer. Check that it is open, then press Connect.`,
        busy: `${name} is busy. Wait a minute, then press Connect.`,
        paused: `The connection is paused in ${name}. Switch it on there.`,
        "unknown-app": `${name} did not recognise GigRadar. Restart GigRadar, or paste a key below.`,
        failed: `${name} could not take the request. Update ${name}, or paste a key below.`,
      }[answer.outcome]));
    }
    keepAsk(id, {
      app: { id: app.id, name: app.name }, as: own.id, askId: answer.askId, pollToken: answer.pollToken,
      until: Date.now() + ASK_MINUTES * 60_000,
    });
    return actionOk(null);
  } catch (e) {
    return actionErr(e);
  }
}

type AskProgress = { waiting: boolean };

/** Looks whether the owner has answered, and keeps the key when it was a yes. */
export async function collectPluginAction(id: string): Promise<ActionResult<AskProgress>> {
  enterProfile(await renderedProfile());
  try {
    const entry = pluginManifest().plugins.find((p) => p.id === id);
    if (entry?.probe.kind !== "mcp" || !entry.probe.connect) return actionErr(new Error("GigRadar cannot connect to this plugin with one click."));
    const ask = openAsk(id);
    if (!ask) {
      // Another window of this page may have collected the answer.
      return readConnection(entry.probe.connect.env) ? actionOk({ waiting: false }) : actionErr(new Error("The request ran out. Press Connect to ask again."));
    }
    const fetching = (ask.fetching as Promise<ActionResult<AskProgress>> | undefined) ?? collect(id, entry.name, entry.probe.connect.env, entry.probe.keyEnv, ask);
    ask.fetching = fetching;
    try {
      return await fetching;
    } finally {
      ask.fetching = undefined;
    }
  } catch (e) {
    return actionErr(e);
  }
}

async function collect(id: string, name: string, variable: string, keyEnv: string, ask: OpenAsk): Promise<ActionResult<AskProgress>> {
  const app = await runningAppById(ask.app.id);
  if (!app) return actionOk({ waiting: true });
  const answer = await collectAnswer(app, ask.as, ask.askId, ask.pollToken);
  if (answer.outcome === "waiting") return actionOk({ waiting: true });
  dropAsk(id, ask);
  if (answer.outcome === "denied") return actionErr(new Error(`${name} said no. Nothing was connected.`));
  if (answer.outcome === "gone") return actionErr(new Error("The request ran out. Press Connect to ask again."));
  if (answer.outcome === "failed") return actionErr(new Error(`${name} gave an answer GigRadar does not understand. Update both, then press Connect.`));
  const connection = { key: answer.key, app: ask.app, as: ask.as };
  if (!saveConnection(variable, connection).ok) {
    await endConnection(app, connection);
    return actionErr(new Error("The connection could not be saved. Check that GigRadar can write its settings folder, then press Connect."));
  }
  // The connection takes the place of a key pasted before, so ending it leaves nothing behind.
  const pasted = forgetPastedKey(id, keyEnv).result;
  refresh();
  return pasted.ok ? actionOk({ waiting: false }) : pasted;
}

/** Stops waiting for an answer. The question in the partner runs out by itself. */
export async function stopAskingAction(id: string): Promise<ActionResult<null>> {
  enterProfile(await renderedProfile());
  dropAsk(id);
  return actionOk(null);
}

/** Ends a one-click connection here and, when it is open, in the partner. */
export async function disconnectPluginAction(id: string): Promise<ActionResult<{ ended: boolean }>> {
  enterProfile(await renderedProfile());
  try {
    const entry = pluginManifest().plugins.find((p) => p.id === id);
    if (entry?.probe.kind !== "mcp" || !entry.probe.connect) return actionErr(new Error("This plugin has no connection to end."));
    const ended = await endHeldConnection(entry.probe.connect.env);
    refresh();
    return actionOk({ ended });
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
