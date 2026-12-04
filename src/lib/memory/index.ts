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
import type { MemoryConfig } from "../types.js";
import {
  LOCAL_MEMORY_BACKEND_ID,
  getMemoryBackendPlugin,
  registerMemoryBackend,
  type MemoryBackend,
  type MemoryBackendPlugin,
  type MemoryHit,
  type MemoryQuery,
  type MemoryRecord,
} from "./backend.js";
import { localMemoryBackend } from "./local-backend.js";

export * from "./backend.js";
export { localMemoryBackend, registerLocalMemoryKind } from "./local-backend.js";
export type { LocalMemoryBackend, LocalMemoryKind, LocalMemoryKindOptions } from "./local-backend.js";

export const DEFAULT_MEMORY_TIMEOUT_MS = 5_000;
const ENV_REF_PREFIX = "env:";
const ISSUE_TITLE = "Memory backend unavailable, using the local store";

export interface MemoryOptions {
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
      const found = process.env[name] ?? readEnvVar(name);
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
  const cacheKey = JSON.stringify(config);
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
  const entry: Resolved = { backend: plugin.create(resolved), timeoutMs: config.timeoutMs ?? DEFAULT_MEMORY_TIMEOUT_MS, secrets };
  instances.set(cacheKey, entry);
  return entry;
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
async function onExternal<T>(what: string, opts: MemoryOptions, work: (backend: MemoryBackend) => Promise<T>): Promise<{ ok: true; id: string; value: T } | { ok: false; id: string } | undefined> {
  const config = opts.config === undefined ? configuredMemory() : opts.config;
  if (!config || config.backend === LOCAL_MEMORY_BACKEND_ID) return undefined;
  let secrets: string[] = [];
  try {
    const resolved = await resolveBackend(config);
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

/** Sends a copy of an already-saved record to the configured second backend. Never throws. */
export async function copyToMemory(record: MemoryRecord, opts: MemoryOptions = {}): Promise<MemoryWriteResult> {
  const result = await onExternal("save", opts, (backend) => backend.save(record));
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
  const write = onExternal("remove", opts, async (backend) => (backend.remove ? backend.remove(kind, key) : false)).catch(() => undefined);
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
export async function searchMemory(query: MemoryQuery, opts: MemoryOptions = {}): Promise<MemorySearchResult> {
  const result = await onExternal("search", opts, (backend) => backend.search(query));
  if (result?.ok) return { hits: result.value, backend: result.id, fellBack: false };
  return { hits: localMemoryBackend({ db: opts.db }).searchSync(query), backend: LOCAL_MEMORY_BACKEND_ID, fellBack: !!result };
}

/** The id of the configured second backend, or null. Reads config only; loads nothing. */
export function configuredMemoryBackendId(opts: Pick<MemoryOptions, "config"> = {}): string | null {
  const config = opts.config === undefined ? configuredMemory() : opts.config;
  return config && config.backend !== LOCAL_MEMORY_BACKEND_ID ? config.backend : null;
}

/** Test seam: forgets created backend instances and loaded plugin modules. */
export function resetMemoryForTests(): void {
  instances.clear();
  loadedPlugins.clear();
}
