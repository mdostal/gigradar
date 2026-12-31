/**
 * The plugin manager behind Settings → Plugins (PANT-3931): for every slot
 * in `plugins.manifest.json`, is it installed, at which version, is that
 * version inside the tested range, and does its service answer.
 *
 * Probes are injected so tests never spawn or fetch. The real ones are
 * bounded (a CLI 5 s, a health URL 2 s) and never throw: a hung or broken
 * plugin is a status, never the reason a page fails to render. A plugin the
 * owner switched off is not probed at all, so GigRadar on its own does
 * exactly what it did before plugins existed.
 */
import { spawn } from "node:child_process";
import { peekRawConfig } from "../config/save.js";
import { pinCommand, pluginManifest, type PluginManifestEntry } from "./manifest.js";
import { checkConnection, readConnection, type Connection, type ConnectionCheck } from "./connect.js";
import { directUrl, localNameOf, programPresent, runningApp, runningAppById, type LocalApp } from "./local-app.js";
import { listMcpTools, safeForKey, type McpAnswer } from "./mcp-probe.js";
import { keyVariable, readPartnerKey } from "./partner-key.js";
import { findVersion, satisfies } from "./semver.js";

export type PluginStatus = "not-installed" | "installed" | "needs-key" | "connected" | "version-mismatch" | "error" | "disabled";

export interface CliAnswer {
  /** False when the command is missing, timed out or exited non-zero. */
  ok: boolean;
  output: string;
}

export interface HttpAnswer {
  /** False when nothing answered (refused, timed out). */
  reached: boolean;
  status?: number;
  body?: unknown;
}

export interface PluginProbes {
  cli(command: string, args: string[]): Promise<CliAnswer>;
  http(url: string): Promise<HttpAnswer>;
  /** The partner probes (PANT-4914). Optional so a test that has no partner need not fake them. */
  mcp?(url: string, key: string, testCall?: string): Promise<McpAnswer>;
  running?(localName: string): LocalApp | null;
  present?(programs: string[]): boolean;
  readKey?(variable: string): string | undefined;
  runningById?(id: string): Promise<LocalApp | null>;
  readConnection?(variable: string): Connection | null;
  connection?(app: LocalApp, connection: Connection): Promise<ConnectionCheck>;
}

export interface PluginState {
  id: string;
  name: string;
  role: string;
  origin: "official" | "community";
  priority?: string;
  homepage?: string;
  enabled: boolean;
  status: PluginStatus;
  /** The version found on this machine, or null when none was read. */
  installed: string | null;
  pinned: string | null;
  compatible: string | null;
  /** The address probed, without credentials. */
  endpoint: string | null;
  /** One plain sentence on what the status means for this plugin. */
  detail: string;
  /** The install command for the pinned version, when it has one. */
  pinCommand: string | null;
  setup: string[];
  /** For a partner reached with a key: where to get it, and whether one is saved. Never the key. */
  key: { help: string; saved: boolean } | null;
  /** One-click connect: whether the partner takes a request right now, and whether a connection is held. Null when GigRadar has no such way in. */
  connect: { offered: boolean; held: boolean; where: string } | null;
  /** A service on the web: nothing is installed, so it has no version to compare. */
  hosted: boolean;
  /** Where to create an account with a hosted partner. */
  signUp: string | null;
  /** The partner did not take the saved key, so a new one is the next step. */
  keyRefused?: boolean;
}

const CLI_TIMEOUT_MS = 5000;
const HTTP_TIMEOUT_MS = 2000;

/** `<command> <args>` with stdout and stderr captured (some tools print their version on stderr). */
function runCli(command: string, args: string[]): Promise<CliAnswer> {
  return new Promise((resolve) => {
    let output = "";
    let settled = false;
    const child = spawn(command, args, { stdio: ["ignore", "pipe", "pipe"] });
    const settle = (answer: CliAnswer) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(answer);
    };
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      settle({ ok: false, output: "" });
    }, CLI_TIMEOUT_MS);
    const keep = (chunk: Buffer) => {
      if (output.length < 4096) output += chunk.toString("utf8");
    };
    child.stdout?.on("data", keep);
    child.stderr?.on("data", keep);
    child.on("error", () => settle({ ok: false, output: "" }));
    child.on("close", (code) => settle({ ok: code === 0, output }));
  });
}

async function getHealth(url: string): Promise<HttpAnswer> {
  try {
    const response = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(HTTP_TIMEOUT_MS) });
    const text = (await response.text()).slice(0, 65_536);
    let body: unknown = text;
    try {
      body = JSON.parse(text);
    } catch {
      // A plain-text health answer is fine.
    }
    return { reached: true, status: response.status, body };
  } catch {
    return { reached: false };
  }
}

export const realProbes: PluginProbes = {
  cli: runCli, http: getHealth, mcp: listMcpTools, running: runningApp, present: programPresent, readKey: readPartnerKey,
  runningById: runningAppById, readConnection, connection: checkConnection,
};

function record(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

/** The owner's switch for `id` in a raw config document. Absent means on. */
export function pluginEnabled(id: string, raw: Record<string, unknown>): boolean {
  return record(record(raw.plugins)[id]).enabled !== false;
}

/** Whether the owner left the Portunus plugin on (an unreadable config counts as on, as before plugins existed). */
export function portunusSwitchedOn(readConfig: () => Record<string, unknown> = peekRawConfig): boolean {
  try {
    return pluginEnabled("plugin.portunus", readConfig());
  } catch {
    return true;
  }
}

/** Drops user:password, the query and the fragment (either can hold a token) from an address before it is shown or logged. */
function withoutCredentials(url: string): string {
  try {
    const u = new URL(url);
    u.username = "";
    u.password = "";
    u.search = "";
    u.hash = "";
    return u.toString().replace(/\/$/, "");
  } catch {
    return "(not a valid address)";
  }
}

/**
 * Where a plugin is reached: the owner's `plugins[id].url`, else the
 * manifest's env var, else its default. A name (`http://cardea.localhost`)
 * becomes the running app's address. A set name no running app holds is used
 * as it is, since the owner may serve it another way; a default one gives
 * null, so nothing is sent to whatever else answers on that port.
 */
export function pluginBaseUrl(entry: PluginManifestEntry, raw: Record<string, unknown>,
  env: Record<string, string | undefined>, running?: PluginProbes["running"]): string | null {
  if (entry.probe.kind !== "http" && entry.probe.kind !== "mcp") return null;
  const configured = record(record(raw.plugins)[entry.id]).url;
  if (typeof configured === "string" && configured.trim()) return directUrl(configured.trim(), running) ?? configured.trim();
  const fromEnv = entry.probe.urlEnv ? env[entry.probe.urlEnv]?.trim() : undefined;
  if (fromEnv && /^https?:\/\//.test(fromEnv)) return directUrl(fromEnv, running) ?? fromEnv;
  return entry.probe.defaultUrl ? directUrl(entry.probe.defaultUrl, running) : null;
}

function joinUrl(base: string, path: string): string {
  const trimmed = base.replace(/\/+$/, "");
  // A partner shows its full address, path included, so that may be what was pasted.
  return trimmed.endsWith(path) ? trimmed : `${trimmed}${path}`;
}

/** Where a hosted partner is and its saved key, for the code that uses it, or null when it is switched off or has no key. The page and the feature read the same two. */
export function partnerAccess(id: string, readConfig: () => Record<string, unknown> = peekRawConfig): { url: string; key: string } | null {
  const entry = pluginManifest().plugins.find((p) => p.id === id);
  if (entry?.probe.kind !== "mcp") return null;
  let raw: Record<string, unknown> = {};
  try {
    raw = readConfig();
  } catch {
    // No config yet: the default address and variable apply.
  }
  if (!pluginEnabled(id, raw)) return null;
  const url = pluginBaseUrl(entry, raw, process.env);
  const key = readPartnerKey(keyVariable(record(record(raw.plugins)[id]).token, entry.probe.keyEnv));
  return url && key ? { url: joinUrl(url, entry.probe.path), key } : null;
}

function base(entry: PluginManifestEntry, enabled: boolean): PluginState {
  return {
    id: entry.id,
    name: entry.name,
    role: entry.role,
    origin: entry.origin,
    priority: entry.priority,
    homepage: entry.homepage,
    enabled,
    status: "not-installed",
    installed: null,
    pinned: entry.pinned ?? null,
    compatible: entry.compatible ?? null,
    endpoint: null,
    detail: "",
    pinCommand: pinCommand(entry),
    setup: entry.setup,
    key: null,
    connect: null,
    hosted: entry.probe.kind === "mcp" && !entry.probe.localName,
    signUp: entry.probe.kind === "mcp" ? entry.probe.signUp ?? null : null,
  };
}

function mismatch(state: PluginState, version: string): PluginState {
  return {
    ...state,
    status: "version-mismatch",
    detail: `Version ${version} is outside the tested range ${state.compatible}. Install ${state.pinned} ${/^https:/.test(state.pinCommand ?? "") ? "from the page" : "with the command"} below.`,
  };
}

const notOpen = (name: string) => `${name} is installed but not open. Open it, then press Check again.`;

/** A partner the owner said yes in. "Connected" means it still knows the key and lets GigRadar read something. */
async function checkConnected(entry: PluginManifestEntry, connect: { where: string; asks: Array<{ scope: string }> }, held: Connection, probes: PluginProbes, start: PluginState): Promise<PluginState> {
  const { name } = entry;
  const app = await (probes.runningById ?? runningAppById)(held.app.id);
  const state: PluginState = { ...start, connect: { offered: Boolean(app?.connect), held: true, where: connect.where } };
  if (!app) return { ...state, status: "installed", detail: notOpen(name) };
  const version = app.version ? findVersion(app.version) : null;
  const found = { ...state, endpoint: withoutCredentials(app.url), installed: version };
  if (version && entry.compatible && !satisfies(version, entry.compatible)) return mismatch(found, version);
  if (!app.connect) return { ...found, status: "error", detail: `This ${name} takes no connections. Update it, then press Check again.` };
  const answer = await (probes.connection ?? checkConnection)(app, held);
  if (answer.outcome === "unreachable") return { ...found, status: "error", detail: `${name} does not answer. Check that it is open, then press Check again.` };
  if (answer.outcome === "ended") return { ...found, status: "needs-key", connect: { offered: true, held: false, where: connect.where }, detail: `The connection was ended in ${name}. Press Connect to ask again.` };
  if (answer.outcome === "paused") return { ...found, status: "error", detail: `The connection is paused in ${name}. Switch it on there, then press Check again.` };
  if (answer.outcome === "failed") return { ...found, status: "error", detail: `${name} gave an answer GigRadar does not understand${answer.status ? ` (HTTP ${answer.status})` : ""}. Update both, then press Check again.` };
  if (!connect.asks.some((ask) => answer.scopes.includes(ask.scope))) {
    return { ...found, status: "error", detail: `${name} lets GigRadar read nothing it can use. Disconnect, connect again, and allow it there.` };
  }
  return { ...found, status: "connected", detail: `${name} knows GigRadar and lets it read what you allowed.` };
}

/**
 * A partner reached over MCP with a key (PANT-4914). "Connected" means it
 * accepted the key and listed its tools; an open port alone is not enough.
 */
async function checkPartner(entry: PluginManifestEntry, probe: Extract<PluginManifestEntry["probe"], { kind: "mcp" }>,
  raw: Record<string, unknown>, env: Record<string, string | undefined>, probes: PluginProbes, start: PluginState): Promise<PluginState> {
  const { name } = entry;
  // An address the owner set can be another computer, where only a pasted key works.
  const held = probe.connect && !pluginBaseUrl(entry, raw, env, probes.running) ? (probes.readConnection ?? readConnection)(probe.connect.env) : null;
  if (probe.connect && held) return await checkConnected(entry, probe.connect, held, probes, { ...start, key: { help: probe.keyHelp, saved: false } });
  const key = (probes.readKey ?? readPartnerKey)(keyVariable(record(record(raw.plugins)[entry.id]).token, probe.keyEnv));
  const set = pluginBaseUrl(entry, raw, env, probes.running);
  const app = !set && probe.localName ? (probes.running ?? runningApp)(probe.localName) : null;
  const state: PluginState = {
    ...start,
    key: { help: probe.keyHelp, saved: key !== undefined },
    connect: probe.connect ? { offered: Boolean(app?.connect), held: false, where: probe.connect.where } : null,
  };
  const url = set ?? app?.url;
  if (!url) {
    return (probes.present ?? programPresent)(probe.programs ?? [])
      ? { ...state, status: "installed", detail: notOpen(name) }
      : { ...state, detail: `${name} is not open on this computer. Install it, or open it if you have it, then press Check again.` };
  }
  const endpoint = withoutCredentials(url);
  const listed = app?.version ? findVersion(app.version) : null;
  const found = { ...state, endpoint, installed: listed };
  const unheld = localNameOf(url);
  if (unheld) return { ...found, status: "error", detail: `No open app on this computer has the name ${unheld}. Open ${name}, or change the address, then press Check again.` };
  if (!safeForKey(url)) {
    return { ...found, status: "error", detail: `GigRadar does not send a key to ${endpoint}: use an https address, or one on this computer.` };
  }
  if (listed && entry.compatible && !satisfies(listed, entry.compatible)) return mismatch(found, listed);
  if (!key) return { ...found, status: "needs-key", detail: state.connect?.offered ? `${name} is open. Press Connect, then say yes in ${name}.` : `${name} still needs a key. Paste it below and press Connect.` };

  const answer = await (probes.mcp ?? listMcpTools)(joinUrl(url, probe.path), key, probe.testCall);
  if (answer.outcome === "unreachable") return { ...found, status: "error", detail: `${name} does not answer at ${endpoint}. Check that it is open, then press Check again.` };
  if (answer.outcome === "refused") return { ...found, status: "error", keyRefused: true, detail: `${name} did not accept the saved key. Get a new one and paste it below.` };
  if (answer.outcome === "unconfirmed") {
    return { ...found, status: "error", keyRefused: true, detail: `${name} answers, but did not confirm the saved key. Try again, or make a new key there and paste it below.` };
  }
  if (answer.outcome === "failed") {
    return { ...found, status: "error", detail: `${endpoint} answered, but not as ${name} should${answer.status ? ` (HTTP ${answer.status})` : ""}. Check the address, then press Check again.` };
  }
  const version = (answer.version ? findVersion(answer.version) : null) ?? listed;
  const known = { ...found, installed: version };
  if (version && entry.compatible && !satisfies(version, entry.compatible)) return mismatch(known, version);
  if (answer.tools.length === 0) {
    return { ...known, status: "error", detail: `${name} accepted the key but lets GigRadar use nothing yet. Allow it there, then press Check again.` };
  }
  const missing = (probe.tools ?? []).filter((tool) => !answer.tools.includes(tool));
  if (missing.length > 0) {
    return { ...known, status: "error", detail: `${name} accepted the key, but does not offer everything GigRadar uses (missing: ${missing.join(", ")}). Check what the key may do in ${name}, or update GigRadar.` };
  }
  return { ...known, status: "connected", detail: `${name} accepted the key and offers GigRadar ${answer.tools.length} ${answer.tools.length === 1 ? "tool" : "tools"}.` };
}

/** One plugin's state. Never throws. */
export async function checkPlugin(entry: PluginManifestEntry, raw: Record<string, unknown>,
  opts: { env?: Record<string, string | undefined>; probes?: PluginProbes } = {}): Promise<PluginState> {
  const enabled = pluginEnabled(entry.id, raw);
  const state = base(entry, enabled);
  if (!enabled) {
    return {
      ...state,
      status: "disabled",
      detail: entry.id === "plugin.portunus"
        ? "Switched off. GigRadar does not use it for sign-in sessions and does not check it."
        : "Switched off: GigRadar does not check it. A feature that uses it still follows its own setting.",
    };
  }
  const probes = opts.probes ?? realProbes;
  const env = opts.env ?? process.env;
  const probe = entry.probe;
  try {
    if (probe.kind === "planned") {
      return { ...state, detail: "No adapter for this slot yet." };
    }
    if (probe.kind === "builtin") {
      return { ...state, status: "installed", detail: "The adapter ships with GigRadar; nothing to install." };
    }
    if (probe.kind === "mcp") return await checkPartner(entry, probe, raw, env, probes, state);
    if (probe.kind === "cli") {
      const answer = await probes.cli(probe.command, probe.args);
      if (!answer.ok) {
        return { ...state, detail: `\`${probe.command}\` was not found on this machine, or did not answer.` };
      }
      const version = findVersion(answer.output);
      if (!version) {
        return { ...state, status: "error", detail: `\`${probe.command} ${probe.args.join(" ")}\` did not print a version.` };
      }
      const found = { ...state, installed: version };
      if (!satisfies(version, entry.compatible!)) return mismatch(found, version);
      return { ...found, status: "connected", detail: `Version ${version} answers and is inside the tested range.` };
    }

    // http: the service answering is "connected"; its CLI alone is "installed".
    const url = pluginBaseUrl(entry, raw, env, probes.running);
    const endpoint = url ? withoutCredentials(url) : null;
    const unlisted = `If it is running, this version does not tell GigRadar where it is: save its address under "Address to check".`;
    const [health, cli] = await Promise.all([
      url ? probes.http(joinUrl(url, probe.path)) : Promise.resolve<HttpAnswer>({ reached: false }),
      probe.versionCli ? probes.cli(probe.versionCli.command, probe.versionCli.args) : Promise.resolve<CliAnswer>({ ok: false, output: "" }),
    ]);
    const fromHealth = health.reached ? record(health.body).version : undefined;
    const version = (typeof fromHealth === "string" ? findVersion(fromHealth) : null)
      ?? (cli.ok ? findVersion(cli.output) : null);
    const found = { ...state, endpoint, installed: version };
    if (health.reached && (health.status ?? 500) >= 400) {
      return { ...found, status: "error", detail: `${endpoint}${probe.path} answered HTTP ${health.status}.` };
    }
    if (health.reached && probe.service && record(health.body).service !== probe.service) {
      return { ...found, installed: null, status: "error", detail: `A program answers at ${endpoint}, but it is not ${entry.name}. Check the address.` };
    }
    if (version && !satisfies(version, entry.compatible!)) return mismatch(found, version);
    if (health.reached) {
      return {
        ...found,
        status: "connected",
        detail: version
          ? `Answers at ${endpoint} with version ${version}, inside the tested range.`
          : `Answers at ${endpoint}. It did not report a version, so the range is not checked.`,
      };
    }
    if (cli.ok) {
      return {
        ...found,
        status: "installed",
        detail: endpoint ? `Installed, but nothing answers at ${endpoint}. Start it, or set its address.` : `${entry.name} is installed, but GigRadar did not find it running. Start it, then press Check again. ${unlisted}`,
      };
    }
    return { ...found, detail: endpoint ? `Nothing answers at ${endpoint}.` : `GigRadar did not find ${entry.name} running on this computer. Install it, or start it if you have it, then press Check again. ${unlisted}` };
  } catch (e) {
    return { ...state, status: "error", detail: `The check failed: ${e instanceof Error ? e.message : String(e)}` };
  }
}

export interface PluginsOverview {
  plugins: PluginState[];
  checkedAt: string;
}

/** Every manifest slot's state, checked in parallel. */
export async function checkPlugins(opts: {
  readConfig?: () => Record<string, unknown>;
  env?: Record<string, string | undefined>;
  probes?: PluginProbes;
} = {}): Promise<PluginsOverview> {
  let raw: Record<string, unknown> = {};
  try {
    raw = (opts.readConfig ?? peekRawConfig)();
  } catch {
    // No readable config yet: every plugin counts as on, as on a fresh install.
  }
  const plugins = await Promise.all(pluginManifest().plugins.map((entry) => checkPlugin(entry, raw, opts)));
  return { plugins, checkedAt: new Date().toISOString() };
}

/** The lines the dashboard writes at start for each plugin that needs attention: a version outside its range, or a failed check. */
export function startupWarnings(overview: PluginsOverview): string[] {
  return overview.plugins
    .filter((p) => p.status === "version-mismatch" || p.status === "error")
    .map((p) => p.status === "version-mismatch"
      ? `gigradar plugins: ${p.name} ${p.installed} is outside the tested range ${p.compatible}.${p.pinCommand ? ` Pin it with: ${p.pinCommand}` : ""}`
      : `gigradar plugins: ${p.name}: ${p.detail}`);
}

/** Runs the check once and writes each warning. Never throws. */
export async function checkPluginsOnStartup(log: (line: string) => void = console.warn,
  opts: Parameters<typeof checkPlugins>[0] = {}): Promise<string[]> {
  try {
    const warnings = startupWarnings(await checkPlugins(opts));
    for (const line of warnings) log(line);
    return warnings;
  } catch (e) {
    const line = `gigradar plugins: the startup check failed: ${e instanceof Error ? e.message : String(e)}`;
    log(line);
    return [line];
  }
}
