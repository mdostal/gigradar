import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { ingestProfileDocuments, type ProfileClaim, type ProfileDates } from "../tree.js";
import { searchProfile } from "../profile-store.js";

it("isolates bad sources, reconciles historical aliases, preserves competing dates and reuses extraction", async () => {
  const dir = await mkdtemp(join(tmpdir(), "gigradar-tree-test-"));
  const role = (passage: string, employer: string, end: string): ProfileClaim => ({
    kind: "role", name: "Systems Architect", employer, start: "2019", end, passage,
  });
  const docs = [
    { source: "old.txt", load: async () => "Systems Architect at Northwind Ltd, 2019–2021" },
    { source: "broken.pdf", load: async () => { throw new Error("Broken file"); } },
    { source: "new.txt", load: async () => "Systems Architect at Northwind, 2019–2022" },
  ];
  const extract = vi.fn(async (passage: string) => [
    passage.includes("Ltd") ? role(passage, "Northwind Ltd", "2021") : role(passage, "Northwind", "2022"),
  ]);
  try {
    const aliases = { "Northwind Ltd": "Northwind" };
    const first = await ingestProfileDocuments(docs, dir, extract, aliases);
    expect(first.failures).toEqual([{ source: "broken.pdf", stage: "read", reason: "Broken file" }]);
    expect(first.tree.employers.map((node) => node.name)).toEqual(["Northwind"]);
    expect(first.tree.employers[0]?.children[0]?.dates.map((date: ProfileDates) => date.end)).toEqual(["2021", "2022"]);
    expect(first.tree.employers[0]?.children[0]?.evidence.map((evidence) => evidence.source)).toEqual(["old.txt", "new.txt"]);
    expect(searchProfile(first, "Systems Architect")[0]?.node.name).toBe("Systems Architect");
    expect(extract).toHaveBeenCalledTimes(2);

    extract.mockClear();
    const second = await ingestProfileDocuments(docs, dir, extract, aliases);
    expect(second.cacheHits).toBe(2);
    expect(second.tree).toEqual(first.tree);
    expect(extract).not.toHaveBeenCalled();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it("rejects an extraction that cites a passage absent from its source", async () => {
  const dir = await mkdtemp(join(tmpdir(), "gigradar-tree-test-"));
  try {
    const result = await ingestProfileDocuments(
      [{ source: "resume.txt", load: async () => "Designed orreries." }], dir,
      async () => [{ kind: "skill", name: "Piloting", employer: null, start: null, end: null, passage: "Piloted helicopters." }],
    );
    expect(result.tree.other).toEqual([]);
    expect(result.failures).toEqual([{ source: "resume.txt", stage: "extract", reason: "Extraction returned an unsupported passage" }]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it("keeps a provider refusal's wording in the failure reason and masks credentials", async () => {
  const dir = await mkdtemp(join(tmpdir(), "gigradar-tree-test-"));
  try {
    const result = await ingestProfileDocuments(
      [{ source: "notes.md", load: async () => "Some career notes." }], dir,
      async () => { throw new Error("Claude usage limit reached (monthly cap) for key sk-ant-abcdefghijklmnop"); },
    );
    expect(result.failures).toEqual([{ source: "notes.md", stage: "extract", reason: "Claude usage limit reached (monthly cap) for key [redacted]" }]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
