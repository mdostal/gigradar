// Memory adapter (#255): picks the configured backend and guards it.
//
// The local SQLite store is always the record of truth and is written by
// the caller before anything here runs. This module adds the optional
// second backend from `Config.memory`:
//
//   - mirrorToMemory()/saveToMemory() send it a copy of a record;
//   - searchMemory() asks it first and falls back to the local store;
//   - any failure (not registered, plugin won't load, unset env var, an
//     error, a timeout) is turned into one open issue and the local result.
//     Nothing here throws to its caller, so a backend that is down never
//     blocks an application or loses a record.
//
// With no `Config.memory`, or backend "local", nothing below does anything
// beyond the local store.
//
// Secrets: `settings` values may be "env:VAR_NAME" references. They are
// resolved here, handed only to the plugin's create(), and never logged.
// A backend error is scrubbed of every resolved value before it is stored
// in an issue.
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import type { DatabaseSync } from "node:sqlite";

import { readEnvVar } from "../config/env-store.js";
import { getConfigPath } from "../config/load.js";
import { readRawConfig } from "../config/save.js";
import { raiseIssue, type RaiseIssueInput } from "../notify/issues.js";
import { getDefaultDataDir } from "../store/path.js";
import { activeProfileId, isDefaultProfileActive } from "../store/profile-context.js";
import type { MemoryConfig } from "../types.js";
import {
  LOCAL_MEMORY_BACKEND_ID,
  getMemoryBackendPlugin,
  registerMemoryBackend,
  type MemoryBackend,
  type MemoryBackendPlugin,
  type MemoryBackendStatus,
  type MemoryHit,
  type MemoryQuery,
  type MemoryRecord,
} from "./backend.js";
import { alreadySynced, forgetSynced, markSynced, syncedCounts } from "./ledger.js";
import { localMemoryBackend } from "./local-backend.js";

export * from "./backend.js";
export { localMemoryBackend, registerLocalMemoryKind } from "./local-backend.js";
export type { LocalMemoryBackend, LocalMemoryKind, LocalMemoryKindOptions } from "./local-backend.js";

export const DEFAULT_MEMORY_TIMEOUT_MS = 5_000;
const ENV_REF_PREFIX = "env:";
const ISSUE_TITLE = "Memory backend unavailable, using the local store";

export interface MemoryOptions {
  /** Layer-specific callers must never send notes to an unscoped legacy plugin. */
  requireLayers?: boolean;
  db?: DatabaseSync;
  /** The `Config.memory` section to use. Default: read from the raw config.json. `null` means none. */
  config?: MemoryConfig | null;
  /** Issue sink, for tests. Default: raiseIssue(). */
  raise?: (input: RaiseIssueInput) => Promise<unknown> | unknown;
}

/** Reads `memory` from the raw (unresolved) config document. A missing or unreadable config means no second backend. */
function configuredMemory(): MemoryConfig | null {
  try {
    if (!fs.existsSync(getConfigPath())) return null;
    const section = readRawConfig().memory;
    if (!section || typeof section !== "object") return null;
    const { backend } = section as { backend?: unknown };
    return typeof backend === "string" && backend ? (section as MemoryConfig) : null;
  } catch {
    return null;
  }
}

interface Resolved {
  backend: MemoryBackend;
  timeoutMs: number;
  /** Resolved env values, to scrub from error text. */
  secrets: string[];
}

const instances = new Map<string, Resolved>();
const loadedPlugins = new Map<string, Promise<void>>();

function resolveSettings(settings: Record<string, unknown> | undefined, backendId: string): { resolved: Record<string, unknown>; secrets: string[] } {
  const resolved: Record<string, unknown> = {};
  const secrets: string[] = [];
  for (const [key, value] of Object.entries(settings ?? {})) {
    if (typeof value === "string" && value.startsWith(ENV_REF_PREFIX)) {
      const name = value.slice(ENV_REF_PREFIX.length);
      // Another search profile (#660) resolves only from its own .env, never the process env.
      const found = (isDefaultProfileActive() ? process.env[name] : undefined) ?? readEnvVar(name);
      if (found === undefined) {
        throw new Error(`memory backend "${backendId}": setting "${key}" references env var "${name}", but it is not set`);
      }
      resolved[key] = found;
      secrets.push(found);
    } else {
      resolved[key] = value;
    }
  }
  return { resolved, secrets };
}

/** Imports a plugin module once and registers the backend(s) it exports (`memoryBackend`, `memoryBackends` or a default export). */
async function loadPlugin(spec: string): Promise<void> {
  const file = path.isAbsolute(spec) ? spec : path.resolve(path.dirname(getConfigPath()), spec);
  let pending = loadedPlugins.get(file);
  if (!pending) {
    pending = (async () => {
      const mod = (await import(/* webpackIgnore: true */ pathToFileURL(file).href)) as {
        memoryBackend?: MemoryBackendPlugin;
        memoryBackends?: MemoryBackendPlugin[];
        default?: MemoryBackendPlugin | MemoryBackendPlugin[];
      };
      const exported = [mod.memoryBackend, ...(mod.memoryBackends ?? []), ...(Array.isArray(mod.default) ? mod.default : [mod.default])];
      const plugins = exported.filter((p): p is MemoryBackendPlugin => !!p && typeof p.id === "string" && typeof p.create === "function");
      if (plugins.length === 0) throw new Error("the plugin module exports no memory backend (expected `memoryBackend`, `memoryBackends` or a default export)");
      for (const plugin of plugins) if (!getMemoryBackendPlugin(plugin.id)) registerMemoryBackend(plugin);
    })();
    loadedPlugins.set(file, pending);
    pending.catch(() => loadedPlugins.delete(file));
  }
  await pending;
}

async function resolveBackend(config: MemoryConfig): Promise<Resolved> {
  // Per search profile (#660): each resolves its own keys and keeps its own data dir.
  const cacheKey = JSON.stringify([activeProfileId(), config]);
  const cached = instances.get(cacheKey);
  if (cached) return cached;
  if (!getMemoryBackendPlugin(config.backend) && config.plugin) await loadPlugin(config.plugin);
  const plugin = getMemoryBackendPlugin(config.backend);
  if (!plugin) {
    throw new Error(
      `memory backend "${config.backend}" is not registered` + (config.plugin ? " by the configured plugin" : "; set memory.plugin to the module that provides it"),
    );
  }
  const { resolved, secrets } = resolveSettings(config.settings, config.backend);
  const entry: Resolved = { backend: plugin.create(resolved, { dataDir: getDefaultDataDir() }), timeoutMs: config.timeoutMs ?? DEFAULT_MEMORY_TIMEOUT_MS, secrets };
  instances.set(cacheKey, entry);
  return entry;
}

/** Drops the backends a removed search profile resolved, with their keys (#660). */
export function forgetProfileMemoryBackends(profileId: string): void {
  for (const key of [...instances.keys()]) if ((JSON.parse(key) as unknown[])[0] === profileId) instances.delete(key);
}

function scrub(message: string, secrets: string[]): string {
  let out = message;
  for (const secret of secrets) if (secret) out = out.split(secret).join("[redacted]");
  return out.slice(0, 500);
}

function withTimeout<T>(work: Promise<T>, ms: number, what: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${what} timed out after ${ms} ms`)), ms);
    work.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error instanceof Error ? error : new Error(String(error)));
      },
    );
  });
}

async function reportFailure(config: MemoryConfig, what: string, error: unknown, secrets: string[], opts: MemoryOptions): Promise<void> {
  const detail = scrub(error instanceof Error ? error.message : String(error), secrets);
  const input: RaiseIssueInput = {
    severity: "warning",
    source: `memory:${config.backend}`,
    title: ISSUE_TITLE,
    message: `${what} failed on memory backend "${config.backend}": ${detail}. The local store was used and nothing was lost.`,
    context: { backend: config.backend, operation: what },
  };
  try {
    await (opts.raise ? opts.raise(input) : raiseIssue(input, { db: opts.db }));
  } catch {
    // Reporting is best effort: a failure to raise the issue must not become the caller's failure.
  }
}

/**
 * Runs `work` against the configured second backend. Returns `undefined`
 * when none is configured, and `{ok: false}` (after raising an issue) when
 * it is configured but could not be used.
 */
async function onExternal<T>(what: string, opts: MemoryOptions, work: (backend: MemoryBackend) => Promise<T>, kind?: string): Promise<{ ok: true; id: string; value: T } | { ok: false; id: string } | undefined> {
  const config = opts.config === undefined ? configuredMemory() : opts.config;
  if (!config || config.backend === LOCAL_MEMORY_BACKEND_ID) return undefined;
  let secrets: string[] = [];
  try {
    const resolved = await resolveBackend(config);
    if (opts.requireLayers && !resolved.backend.accepts) return undefined;
    if (resolved.backend.accepts && !resolved.backend.accepts(kind)) return undefined;
    secrets = resolved.secrets;
    const value = await withTimeout(work(resolved.backend), resolved.timeoutMs, what);
    return { ok: true, id: config.backend, value };
  } catch (error) {
    await reportFailure(config, what, error, secrets, opts);
    return { ok: false, id: config.backend };
  }
}

export interface MemoryWriteResult {
  /** The second backend the record was offered to, or null when none is configured. */
  backend: string | null;
  /** True when that backend failed and only the local store has the record. */
  fellBack: boolean;
}

const pendingWrites = new Set<Promise<unknown>>();

function resolveConfig(opts: Pick<MemoryOptions, "config">): MemoryConfig | null {
  const config = opts.config === undefined ? configuredMemory() : opts.config;
  return config && config.backend !== LOCAL_MEMORY_BACKEND_ID ? config : null;
}

/** Ledger bookkeeping is best effort: a failure to record a copy must not become the caller's failure. */
function bestEffort(work: () => void): void {
  try {
    work();
  } catch {
    // ignore
  }
}

/** Sends a copy of an already-saved record to the configured second backend. Never throws. */
export async function copyToMemory(record: MemoryRecord, opts: MemoryOptions = {}): Promise<MemoryWriteResult> {
  const config = resolveConfig(opts);
  if (!config) return { backend: null, fellBack: false };
  const result = await onExternal("save", { ...opts, config }, (backend) => backend.save(record), record.kind);
  if (result?.ok) bestEffort(() => markSynced(config, record, { db: opts.db }));
  return { backend: result?.id ?? null, fellBack: result ? !result.ok : false };
}

/**
 * copyToMemory() for synchronous callers: starts the copy and returns at
 * once, so saving never waits on a network call. flushMemoryWrites() waits
 * for the copies in flight.
 */
export function mirrorToMemory(record: MemoryRecord, opts: MemoryOptions = {}): void {
  const write = copyToMemory(record, opts).catch(() => undefined);
  pendingWrites.add(write);
  void write.finally(() => pendingWrites.delete(write));
}

/** Same as mirrorToMemory(), for a removal. Backends that cannot remove are skipped. */
export function mirrorRemovalToMemory(kind: string, key: string, opts: MemoryOptions = {}): void {
  const config = resolveConfig(opts);
  if (config) bestEffort(() => forgetSynced(config, kind, key, opts.db));
  const write = onExternal("remove", opts, async (backend) => (backend.remove ? backend.remove(kind, key) : false), kind).catch(() => undefined);
  pendingWrites.add(write);
  void write.finally(() => pendingWrites.delete(write));
}

/** Resolves once every mirrored write started so far has settled. */
export async function flushMemoryWrites(): Promise<void> {
  while (pendingWrites.size > 0) await Promise.allSettled([...pendingWrites]);
}

/** Saves a record locally, then copies it to the configured second backend. A local failure throws; a backend failure does not. */
export async function saveToMemory(record: MemoryRecord, opts: MemoryOptions = {}): Promise<MemoryWriteResult> {
  localMemoryBackend({ db: opts.db }).saveSync(record);
  return copyToMemory(record, opts);
}

export interface MemorySearchResult {
  hits: MemoryHit[];
  /** Which backend answered: the configured one, or "local". */
  backend: string;
  /** True when a second backend is configured but failed, so `hits` are local. */
  fellBack: boolean;
}

/** Searches the configured second backend, or the local store when there is none or it fails. Never throws for a backend failure. */
export async function searchMemory(query: MemoryQuery, opts: MemoryOptions = {}, local = () => localMemoryBackend({ db: opts.db }).searchSync(query)): Promise<MemorySearchResult> {
  const result = await onExternal("search", opts, (backend) => backend.search(query), query.kind);
  if (result?.ok) return { hits: result.value, backend: result.id, fellBack: false };
  return { hits: local(), backend: LOCAL_MEMORY_BACKEND_ID, fellBack: !!result };
}

/** The id of the configured second backend, or null. Reads config only; loads nothing. */
export function configuredMemoryBackendId(opts: Pick<MemoryOptions, "config"> = {}): string | null {
  const config = opts.config === undefined ? configuredMemory() : opts.config;
  return config && config.backend !== LOCAL_MEMORY_BACKEND_ID ? config.backend : null;
}

export interface MemorySyncOptions extends MemoryOptions {
  /** Send every record again, even those the ledger says the backend already has. */
  force?: boolean;
  /** Count what would be sent; send nothing. */
  dryRun?: boolean;
}

export interface MemorySyncResult {
  /** The second backend synced to, or null when none is configured (then nothing is sent). */
  backend: string | null;
  /** Records offered. */
  total: number;
  /** Records sent and acknowledged (or, on a dry run, that would be sent). */
  sent: number;
  /** Records skipped because the backend already has them unchanged. */
  unchanged: number;
  /** True when the backend failed: the sync stopped there; re-running it resumes. */
  stopped: boolean;
  /** Sent (or to send) per record kind. */
  byKind: Record<string, number>;
}

/**
 * Copies records the local store already holds to the configured second
 * backend, once: records the ledger shows as sent with the same content are
 * skipped, so running it again sends nothing new. Stops at the first failure
 * (one issue is raised, as for any copy) rather than failing every record
 * against a stopped service. Never throws for a backend failure.
 */
export async function syncRecordsToMemory(records: Iterable<MemoryRecord>, opts: MemorySyncOptions = {}): Promise<MemorySyncResult> {
  const config = resolveConfig(opts);
  const out: MemorySyncResult = { backend: config?.backend ?? null, total: 0, sent: 0, unchanged: 0, stopped: false, byKind: {} };
  for (const record of records) {
    out.total += 1;
    if (!config || out.stopped) continue;
    if (!opts.force && alreadySynced(config, record, opts.db)) {
      out.unchanged += 1;
      continue;
    }
    if (opts.dryRun) {
      const eligible = await onExternal("preview", { ...opts, config }, async () => true, record.kind);
      if (!eligible) continue;
      if (!eligible.ok) {
        out.stopped = true;
        continue;
      }
    } else {
      const result = await copyToMemory(record, { ...opts, config });
      if (!result.backend) continue;
      if (result.fellBack) {
        out.stopped = true;
        continue;
      }
    }
    out.sent += 1;
    out.byKind[record.kind] = (out.byKind[record.kind] ?? 0) + 1;
  }
  return out;
}

export interface MemoryStatus {
  /** The configured second backend, or null when only the local store is used. */
  configured: string | null;
  /** Which backend answers searches right now: the configured one, or "local". */
  active: string;
  /** What the configured backend reports about itself; null when none is configured. */
  external: MemoryBackendStatus | null;
  /** Records the ledger shows as copied to this backend instance, by kind. */
  synced: Record<string, number>;
}

const UNREPORTED: Omit<MemoryBackendStatus, "reachable" | "detail"> = { endpoint: null, home: null, vectorMode: null, collectionPrefix: null, authRequired: null };

/**
 * Where memory is written and recalled from, for status and diagnostics.
 * Asks the backend's status() when it has one; never throws and raises no
 * issue. Never shows a resolved setting: plugins report endpoints without
 * credentials, and any error text is scrubbed.
 */
export async function memoryStatus(opts: Pick<MemoryOptions, "config" | "db"> = {}): Promise<MemoryStatus> {
  const config = resolveConfig(opts);
  if (!config) return { configured: null, active: LOCAL_MEMORY_BACKEND_ID, external: null, synced: {} };
  let synced: Record<string, number> = {};
  bestEffort(() => {
    synced = syncedCounts(config, opts.db);
  });
  let secrets: string[] = [];
  let external: MemoryBackendStatus;
  try {
    const resolved = await resolveBackend(config);
    secrets = resolved.secrets;
    const backend = resolved.backend;
    if (backend.status) {
      external = await withTimeout(backend.status(), resolved.timeoutMs, "status");
      if (external.detail) external = { ...external, detail: scrub(external.detail, secrets) };
    } else {
      // No status(): a search that answers is the best evidence it is up.
      await withTimeout(backend.search({ kind: "status", text: "status", limit: 1 }), resolved.timeoutMs, "status");
      external = { ...UNREPORTED, reachable: true, detail: null };
    }
  } catch (error) {
    external = { ...UNREPORTED, reachable: false, detail: scrub(error instanceof Error ? error.message : String(error), secrets) };
  }
  return { configured: config.backend, active: external.reachable ? config.backend : LOCAL_MEMORY_BACKEND_ID, external, synced };
}

/** Test seam: forgets created backend instances and loaded plugin modules. */
export function resetMemoryForTests(): void {
  instances.clear();
  loadedPlugins.clear();
}
