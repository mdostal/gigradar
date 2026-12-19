// The MemoryBackend contract as a reusable vitest suite. Every backend,
// built in or plugin, runs it: `describeMemoryBackendContract("name", ...)`
// from its own test file. Records use invented data.
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { MemoryBackend, MemoryRecord } from "../backend.js";

export interface MemoryContractOptions {
  /** Builds a fresh, empty backend for one test. */
  create(): Promise<MemoryBackend> | MemoryBackend;
  /** Releases whatever `create` opened. */
  dispose?(): Promise<void> | void;
  /** The kind the backend under test stores. Default "answer". */
  kind?: string;
  /** A second kind the backend stores, to prove the kind filter. Omit when it stores only one. */
  otherKind?: string;
  /** False for an append-only backend that cannot replace or remove a record. Default true. */
  replaces?: boolean;
}

export function contractRecord(kind: string, key: string, question: string, answer: string, at = "2026-01-05T10:00:00.000Z"): MemoryRecord {
  return {
    kind,
    key,
    text: `${question}\n${answer}`,
    match: `${key.replace(/-/g, " ")} ${question}`,
    fields: { topic: key, question, answer, category: null },
    source: "contract test",
    updatedAt: at,
  };
}

export function describeMemoryBackendContract(name: string, options: MemoryContractOptions): void {
  const kind = options.kind ?? "answer";
  const replaces = options.replaces ?? true;

  describe(`MemoryBackend contract: ${name}`, () => {
    let backend: MemoryBackend;

    beforeEach(async () => {
      backend = await options.create();
    });
    afterEach(async () => {
      await options.dispose?.();
    });

    it("has an id", () => {
      expect(backend.id).toEqual(expect.any(String));
      expect(backend.id.length).toBeGreaterThan(0);
    });

    it("finds a saved record by words from its question, with its key, kind and text", async () => {
      await backend.save(contractRecord(kind, "notice-period", "What is your notice period?", "Four weeks"));
      await backend.save(contractRecord(kind, "favourite-editor", "Which editor do you prefer?", "Any"));

      const hits = await backend.search({ text: "How long is your notice period?", kind });
      expect(hits.length).toBeGreaterThan(0);
      expect(hits[0]).toMatchObject({ kind, key: "notice-period" });
      expect(hits[0]!.text).toContain("Four weeks");
      expect(hits[0]!.score).toBeGreaterThan(0);
      expect(hits.map((h) => h.key)).not.toContain("favourite-editor");
    });

    it("returns an empty list when nothing matches", async () => {
      await backend.save(contractRecord(kind, "notice-period", "What is your notice period?", "Four weeks"));
      expect(await backend.search({ text: "zebra crossing umbrella", kind })).toEqual([]);
    });

    it("returns an empty list from an empty backend", async () => {
      expect(await backend.search({ text: "notice period", kind })).toEqual([]);
    });

    it("respects the limit", async () => {
      await backend.save(contractRecord(kind, "remote-setup", "Describe your remote work setup", "A quiet office"));
      await backend.save(contractRecord(kind, "remote-years", "How many years of remote work?", "Six"));
      await backend.save(contractRecord(kind, "remote-timezone", "Which timezone do you do remote work from?", "UTC+1"));

      expect((await backend.search({ text: "remote work", kind })).length).toBe(3);
      expect((await backend.search({ text: "remote work", kind, limit: 2 })).length).toBe(2);
    });

    if (options.otherKind) {
      const otherKind = options.otherKind;
      it("keeps kinds apart", async () => {
        await backend.save(contractRecord(kind, "notice-period", "What is your notice period?", "Four weeks"));
        await backend.save(contractRecord(otherKind, "notice-board", "Where is the notice board?", "By the door"));

        expect((await backend.search({ text: "notice", kind })).map((h) => h.key)).toEqual(["notice-period"]);
        expect((await backend.search({ text: "notice", kind: otherKind })).map((h) => h.key)).toEqual(["notice-board"]);
      });
    }

    if (replaces) {
      it("replaces a record saved again under the same kind and key", async () => {
        await backend.save(contractRecord(kind, "notice-period", "What is your notice period?", "Four weeks"));
        await backend.save(contractRecord(kind, "notice-period", "What is your notice period?", "Two weeks", "2026-02-01T10:00:00.000Z"));

        const hits = await backend.search({ text: "notice period", kind });
        expect(hits.map((h) => h.key)).toEqual(["notice-period"]);
        expect(hits[0]!.text).toContain("Two weeks");
        expect(hits[0]!.text).not.toContain("Four weeks");
      });

      it("removes a record and reports whether one existed", async () => {
        expect(backend.remove).toEqual(expect.any(Function));
        await backend.save(contractRecord(kind, "notice-period", "What is your notice period?", "Four weeks"));

        expect(await backend.remove!(kind, "notice-period")).toBe(true);
        expect(await backend.remove!(kind, "notice-period")).toBe(false);
        expect(await backend.search({ text: "notice period", kind })).toEqual([]);
      });
    }
  });
}
