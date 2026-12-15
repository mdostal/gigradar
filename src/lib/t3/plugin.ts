// GigRadar as a T3 Code plugin (PANT-2014). T3 has no plugin package format:
// what reaches every T3 agent (Claude, Codex, Grok Build, OpenCode, and ACP
// agents such as Kiro and Antigravity) is the `mcpServers` list in T3's
// `<t3-home>/userdata/settings.json` (T3 docs, "MCP servers"). This file
// turns `t3/gigradar-plugin.json` into that entry and merges it into the
// settings document without touching anything else in it.
//
// The entry pins two things for every agent:
// - XDG_DATA_HOME, as an absolute path: config, store and session files are
//   then the same for the dashboard, the CLI and every agent, whatever home
//   an agent runs under (Codex runs with a home of its own);
// - GIGRADAR_DISABLE_NOTIFICATIONS=1: no OS notification from the server;
//   T3 shows the thread's own notifications.
//
// Nothing secret goes in: the entry holds paths and a flag only.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { getDefaultDataDir } from "../store/path.js";

export interface T3PluginManifest {
  name: string;
  server: { command: string; args: string[]; env: Record<string, string> };
  apps: string[];
  engagementTools: string[];
  knowledgeGraphTools: string[];
  browserApplyTools: string[];
  skills: string[];
}

export interface T3ServerEntry {
  command: string;
  args: string[];
  env: Record<string, string>;
}

/** T3's names: a lowercase letter, then lowercase letters, digits, - and _, up to 48 characters; two are T3's own. */
const SERVER_NAME = /^[a-z][a-z0-9_-]{0,47}$/;
const RESERVED = new Set(["t3-code", "t3-code-direct"]);

export const T3_PLUGIN_MANIFEST = path.join("t3", "gigradar-plugin.json");

export function readT3PluginManifest(repoRoot: string): T3PluginManifest {
  const manifest = JSON.parse(fs.readFileSync(path.join(repoRoot, T3_PLUGIN_MANIFEST), "utf8")) as T3PluginManifest;
  if (!SERVER_NAME.test(manifest.name) || RESERVED.has(manifest.name)) throw new Error(`t3 plugin: "${manifest.name}" is not a name T3 accepts`);
  return manifest;
}

/** The default settings file: `~/.t3/userdata/settings.json` (T3 docs). Another T3 home is passed explicitly. */
export function defaultT3SettingsPath(home = os.homedir()): string {
  return path.join(home, ".t3", "userdata", "settings.json");
}

/** The XDG_DATA_HOME that keeps gigradar's data where it is now: the parent of today's data directory. */
export function currentDataHome(): string {
  return path.dirname(getDefaultDataDir());
}

/** The active XDG_CONFIG_HOME when set (e.g., when the vault key lives outside $HOME). */
export function currentConfigHome(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const raw = env.XDG_CONFIG_HOME?.trim();
  return raw ? path.resolve(raw) : undefined;
}

/** The manifest's server with @repo and @dataHome (and optional XDG_CONFIG_HOME) filled in. All paths must be absolute: an agent may start anywhere. */
export function t3ServerEntry(manifest: T3PluginManifest, paths: { repo: string; dataHome: string; configHome?: string }): T3ServerEntry {
  for (const [key, value] of Object.entries(paths)) {
    if (value === undefined) continue;
    if (!path.isAbsolute(value)) throw new Error(`t3 plugin: ${key} must be an absolute path (got "${value}")`);
  }
  const fill = (s: string) => s.replaceAll("@repo", paths.repo).replaceAll("@dataHome", paths.dataHome);
  const env = Object.fromEntries(Object.entries(manifest.server.env).map(([k, v]) => [k, fill(v)]));
  if (paths.configHome) env.XDG_CONFIG_HOME = paths.configHome;
  return {
    command: manifest.server.command,
    args: manifest.server.args.map(fill),
    env,
  };
}

export interface T3SettingsMerge {
  text: string;
  changed: boolean;
  /** The entry that was there before, if any. */
  previous: unknown;
}

/**
 * Puts `entry` under `mcpServers[name]` in a settings document (undefined
 * when the file does not exist yet). Every other setting and server is kept
 * as it is, and so are fields of the old entry this one does not set (such
 * as `enabled`). An unreadable document is refused, not replaced: T3 would
 * lose every setting in it.
 */
export function mergeT3Settings(existing: string | undefined, name: string, entry: T3ServerEntry): T3SettingsMerge {
  let doc: Record<string, unknown> = {};
  if (existing !== undefined && existing.trim() !== "") {
    try {
      doc = JSON.parse(existing) as Record<string, unknown>;
    } catch (e) {
      throw new Error(`t3 plugin: the T3 settings file is not valid JSON, so it was left alone (${e instanceof Error ? e.message : String(e)})`);
    }
    if (!doc || typeof doc !== "object" || Array.isArray(doc)) throw new Error("t3 plugin: the T3 settings file is not a JSON object, so it was left alone");
  }
  const servers = doc.mcpServers ?? {};
  if (typeof servers !== "object" || servers === null || Array.isArray(servers)) throw new Error("t3 plugin: mcpServers in the T3 settings file is not an object, so it was left alone");
  const previous = (servers as Record<string, unknown>)[name];
  const old = previous && typeof previous === "object" ? (previous as Record<string, unknown>) : {};
  const oldEnv = old.env && typeof old.env === "object" ? (old.env as Record<string, string>) : {};
  const next = { ...old, ...entry, env: { ...oldEnv, ...entry.env } };
  const merged = { ...doc, mcpServers: { ...(servers as Record<string, unknown>), [name]: next } };
  const text = `${JSON.stringify(merged, null, 2)}\n`;
  return { text, changed: JSON.stringify(previous) !== JSON.stringify(next) || existing === undefined, previous };
}
