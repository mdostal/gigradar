// The built-in memory backend: the owner's SQLite database. It is the
// default and it is always written, whatever else is configured, so a
// record is never lost to a backend that is down.
//
// The backend itself holds no SQL. Each kind of record is kept by the store
// module that already owns its table (an answer in applicant_answers, via
// answer-memory.ts); that module registers a `LocalMemoryKind` here. The
// sync methods exist because node:sqlite is synchronous and the callers on
// the form-filling path are too.
import type { DatabaseSync } from "node:sqlite";

import { LOCAL_MEMORY_BACKEND_ID, type MemoryBackend, type MemoryHit, type MemoryQuery, type MemoryRecord } from "./backend.js";

export interface LocalMemoryKindOptions {
  db?: DatabaseSync;
}

/** How one kind of record is stored locally. */
export interface LocalMemoryKind {
  kind: string;
  save(record: MemoryRecord, opts: LocalMemoryKindOptions): void;
  search(query: MemoryQuery, opts: LocalMemoryKindOptions): MemoryHit[];
  remove(key: string, opts: LocalMemoryKindOptions): boolean;
}

const kinds = new Map<string, LocalMemoryKind>();

/** Registers (or replaces) the local store for one kind. Called at module load by the module that owns the table. */
export function registerLocalMemoryKind(kind: LocalMemoryKind): void {
  kinds.set(kind.kind, kind);
}

function kindFor(kind: string): LocalMemoryKind {
  const found = kinds.get(kind);
  if (!found) throw new Error(`local memory: no store is registered for kind "${kind}"`);
  return found;
}

export interface LocalMemoryBackend extends MemoryBackend {
  saveSync(record: MemoryRecord): void;
  searchSync(query: MemoryQuery): MemoryHit[];
  removeSync(kind: string, key: string): boolean;
}

/** The local backend over `opts.db` (default: the shared connection). */
export function localMemoryBackend(opts: LocalMemoryKindOptions = {}): LocalMemoryBackend {
  const saveSync = (record: MemoryRecord): void => kindFor(record.kind).save(record, opts);
  const searchSync = (query: MemoryQuery): MemoryHit[] => {
    const searched = query.kind ? [kindFor(query.kind)] : [...kinds.values()];
    const hits = searched.flatMap((k) => k.search(query, opts)).sort((a, b) => b.score - a.score);
    return query.limit === undefined ? hits : hits.slice(0, Math.max(0, query.limit));
  };
  const removeSync = (kind: string, key: string): boolean => kindFor(kind).remove(key, opts);
  return {
    id: LOCAL_MEMORY_BACKEND_ID,
    saveSync,
    searchSync,
    removeSync,
    save: async (record) => saveSync(record),
    search: async (query) => searchSync(query),
    remove: async (kind, key) => removeSync(kind, key),
  };
}
