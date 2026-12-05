// An in-memory MemoryBackend for tests: the fake the contract suite runs
// against, and a stand-in for an external backend in router tests. It can
// be told to fail or to hang, to exercise the fallback.
import { memoryTokens, type MemoryBackend, type MemoryHit, type MemoryQuery, type MemoryRecord } from "../backend.js";

export interface InMemoryBackend extends MemoryBackend {
  /** Every record held, in insertion order. */
  records(): MemoryRecord[];
  /** Calls received, for assertions. */
  calls: { save: number; search: number; remove: number };
  /** Make every call throw this error (or pass undefined to stop). */
  failWith(error: Error | undefined): void;
  /** Make every call never settle. */
  hang(on: boolean): void;
}

export function createInMemoryBackend(id = "in-memory"): InMemoryBackend {
  const store = new Map<string, MemoryRecord>();
  let failure: Error | undefined;
  let hanging = false;
  const calls = { save: 0, search: 0, remove: 0 };
  const gate = async (): Promise<void> => {
    if (hanging) await new Promise<never>(() => {});
    if (failure) throw failure;
  };
  return {
    id,
    calls,
    records: () => [...store.values()],
    failWith: (error) => {
      failure = error;
    },
    hang: (on) => {
      hanging = on;
    },
    async save(record) {
      calls.save += 1;
      await gate();
      store.set(`${record.kind}\u0000${record.key}`, { ...record, fields: { ...record.fields } });
    },
    async search(query: MemoryQuery): Promise<MemoryHit[]> {
      calls.search += 1;
      await gate();
      const wanted = memoryTokens(query.text);
      const hits = [...store.values()]
        .filter((r) => !query.kind || r.kind === query.kind)
        .map((r) => {
          const have = new Set(memoryTokens(r.match ?? r.text));
          return { r, score: wanted.filter((t) => have.has(t)).length };
        })
        .filter((x) => x.score > 0)
        .sort((a, b) => b.score - a.score || a.r.key.localeCompare(b.r.key))
        .map(({ r, score }): MemoryHit => ({ kind: r.kind, key: r.key, text: r.text, score, source: r.source, record: r }));
      return query.limit === undefined ? hits : hits.slice(0, Math.max(0, query.limit));
    },
    async remove(kind, key) {
      calls.remove += 1;
      await gate();
      return store.delete(`${kind}\u0000${key}`);
    },
  };
}
