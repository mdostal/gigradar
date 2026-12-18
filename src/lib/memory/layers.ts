import { randomUUID } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { getDefaultDataDir } from "../store/path.js";
import { memoryBackfillRecords } from "./backfill.js";
import {
  configuredMemory, copyToMemory, memoryTokens, searchMemory,
  type MemoryOptions, type MemoryRecord, type MemorySearchResult, type MemoryWriteResult,
} from "./index.js";

export const noteKinds = ["company-positioning", "pipeline-learnings", "scam-forensics"] as const;
type NoteKind = typeof noteKinds[number];
type Layer = NoteKind | "career";

export interface MemoryPluginAdapter {
  readonly id: "local-markdown-sqlite" | "mnemosyne";
  remember(kind: NoteKind, text: string, verified?: boolean): Promise<MemoryWriteResult>;
  recall(kind: Layer, text: string): Promise<MemorySearchResult>;
  schedulingRules(text: string): Promise<MemorySearchResult>;
}

export function layerMemory(opts: MemoryOptions & { dataDir?: string } = {}): MemoryPluginAdapter {
  const selected = opts.config === undefined ? configuredMemory() : opts.config;
  // Never offer layer notes to a legacy backend without scope enforcement.
  const config = selected?.backend === "mnemosyne" ? selected : null;
  const options = { ...opts, config };
  const root = path.join(opts.dataDir ?? getDefaultDataDir(), "memory");

  function records(kind: Layer | "calendar-rules"): MemoryRecord[] {
    if (kind === "career") return memoryBackfillRecords({ db: opts.db, sources: ["career"] });
    const dir = path.join(root, kind);
    try {
      return readdirSync(dir, { withFileTypes: true })
        .filter(file => file.isFile() && file.name.endsWith(".md"))
        .map(file => {
          const body = readFileSync(path.join(dir, file.name), "utf8");
          const key = file.name.slice(0, -3);
          return { kind, key, text: body.trim(), source: file.name, fields: {}, updatedAt: "" };
        });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
  }

  function find(kind: Layer | "calendar-rules", text: string) {
    const purpose = kind === "calendar-rules" ? "scheduling" as const : undefined;
    return searchMemory({ kind, text, purpose, limit: 10 }, options, () => {
      const terms = new Set(memoryTokens(text));
      return records(kind).map(({ key, text, source }) => {
        const words = new Set(memoryTokens(text));
        const score = [...terms].filter(term => words.has(term)).length;
        return { kind, key, text, source, score };
      }).filter(hit => hit.score > 0).sort((a, b) => b.score - a.score).slice(0, 10);
    });
  }

  return {
    id: config ? "mnemosyne" : "local-markdown-sqlite",
    async remember(kind, text, verified = false) {
      if (!noteKinds.includes(kind) || !text.trim()) throw new Error("A writable layer and note are required");
      if (kind === "scam-forensics" && verified !== true) throw new Error("Only verified incidents may be shared");
      const key = randomUUID();
      const dir = path.join(root, kind);
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      writeFileSync(path.join(dir, key + ".md"), text.trim() + "\n", { flag: "wx", mode: 0o600 });
      return copyToMemory({
        kind, key, text: text.trim(), source: "gigradar owner", updatedAt: new Date().toISOString(),
        fields: { verified: String(verified) },
      }, options);
    },
    async recall(kind, text) {
      if (kind !== "career" && !noteKinds.includes(kind)) throw new Error("Unknown or restricted layer");
      return find(kind, text);
    },
    schedulingRules: text => find("calendar-rules", text),
  };
}
