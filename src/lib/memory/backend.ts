// Memory adapter (#255): the contract a memory backend implements, and the
// registry a backend plugin registers into. Mirrors the Source and
// SubmitAdapter registries: the core defines the shape and knows no
// backend by name except the built-in local one.
//
// A backend stores and finds `MemoryRecord`s. The built-in backend
// (local-backend.ts) keeps them in the owner's SQLite database and is
// always used. A second backend, chosen in `Config.memory` and supplied by a
// plugin, receives a copy of every write and is asked first on recall
// (index.ts). When it fails, gigradar carries on with the local store.

/** One remembered thing. `kind` + `key` identify it; saving the same pair again replaces it. */
export interface MemoryRecord {
  /** What sort of record this is, e.g. "answer". Backends treat it as an opaque namespace. */
  kind: string;
  /** Stable within a kind, e.g. an answer's topic. */
  key: string;
  /** The whole record as readable text. This is what a note-style backend stores. */
  text: string;
  /** The words a search may match on. Defaults to `text`. An answer sets this to its question, so an answer never matches a query only because its own text shares a word with it. */
  match?: string;
  /** The record's structured values, for backends that can keep them. */
  fields: Record<string, string | null>;
  /** Where the record came from, e.g. "owner, 2026-01-05". */
  source: string | null;
  /** ISO timestamp of the save. */
  updatedAt: string;
}

export interface MemoryQuery {
  purpose?: "scheduling";
  /** A question or a few keywords. */
  text: string;
  /** Only records of this kind. */
  kind?: string;
  /** At most this many hits. */
  limit?: number;
}

/** One search result, best first. `key` is null when the backend could not tell which record its text belongs to. */
export interface MemoryHit {
  kind: string | null;
  key: string | null;
  text: string;
  score: number;
  source: string | null;
  /** The full record, from backends that keep one. */
  record?: MemoryRecord;
}

export interface MemoryBackend {
  /** The id `Config.memory.backend` selects. */
  readonly id: string;
  /** Opt into isolated layers. Enforce purpose and scope in save/search.
   * Unsupported kinds stay local, including unscoped queries. */
  accepts?(kind: string | undefined): boolean;
  /** Stores a record. Throws on failure; never reports a write that did not happen. */
  save(record: MemoryRecord): Promise<void>;
  /** Records matching the query, best first. No match is an empty list, not an error. */
  search(query: MemoryQuery): Promise<MemoryHit[]>;
  /** Removes a record, for backends that can. Returns whether one existed. */
  remove?(kind: string, key: string): Promise<boolean>;
  /** Where the backend writes and whether it answers, for backends that can tell. Never throws; never shows a credential. */
  status?(): Promise<MemoryBackendStatus>;
}

/** What a backend reports about itself (memoryStatus(), get_corpus_status). */
export interface MemoryBackendStatus {
  /** Whether the backend answered its health check just now. */
  reachable: boolean;
  /** Scheme, host and port it talks to, without credentials or path. Null when it has none or does not know yet. */
  endpoint: string | null;
  /** The directory holding the backend's state, when it has one gigradar knows. */
  home: string | null;
  /** "vector" when semantic recall works, "degraded" when only a fallback search does, null when unknown. */
  vectorMode: string | null;
  /** The backend's collection namespace, when it has one. */
  collectionPrefix: string | null;
  /** Whether the backend asks for a token, when known. */
  authRequired: boolean | null;
  /** Why it is not reachable. Never carries a credential. */
  detail: string | null;
}

/** What the core hands a plugin's create() besides its settings. */
export interface MemoryBackendContext {
  /** gigradar's data directory (where config.json and the database live). */
  dataDir?: string;
}

/**
 * What a plugin registers. `create` receives the `settings` object from
 * `Config.memory`, with top-level "env:VAR_NAME" strings already resolved,
 * and a context naming gigradar's data directory.
 * Those values may be secrets: a backend must not log them or put them in
 * an error message.
 */
export interface MemoryBackendPlugin {
  id: string;
  create(settings: Readonly<Record<string, unknown>>, context?: MemoryBackendContext): MemoryBackend;
}

/** The built-in backend's id. Selecting it (or selecting nothing) means no second backend. */
export const LOCAL_MEMORY_BACKEND_ID = "local";

const registry = new Map<string, MemoryBackendPlugin>();

export function registerMemoryBackend(plugin: MemoryBackendPlugin): void {
  if (!plugin || typeof plugin.id !== "string" || !plugin.id || typeof plugin.create !== "function") {
    throw new Error("memory backend plugin must have an id and a create(settings) function");
  }
  if (plugin.id === LOCAL_MEMORY_BACKEND_ID) throw new Error(`memory backend id "${LOCAL_MEMORY_BACKEND_ID}" is reserved for the built-in store`);
  if (registry.has(plugin.id)) throw new Error(`duplicate memory backend id: ${plugin.id}`);
  registry.set(plugin.id, plugin);
}

export function getMemoryBackendPlugin(id: string): MemoryBackendPlugin | undefined {
  return registry.get(id);
}

export function listMemoryBackendPlugins(): MemoryBackendPlugin[] {
  return [...registry.values()];
}

/** Test seam: removes one registered plugin. */
export function unregisterMemoryBackend(id: string): void {
  registry.delete(id);
}

/** Lower-cased word tokens, shared by the lexical backends. */
export function memoryTokens(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^\p{L}\p{N}+#.]+/u)
    .map((t) => t.replace(/^\.+|\.+$/g, ""))
    .filter((t) => t.length > 1);
}
