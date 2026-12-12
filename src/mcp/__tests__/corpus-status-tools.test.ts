// get_corpus_status and get_knowledge_gaps over MCP (PANT-2018). Every
// name and path here is invented.
import { expect, it } from "vitest";
import { addCareerEvidence, upsertCareerNode } from "../../lib/store/career-graph.js";
import { recordCorpusSources } from "../../lib/store/corpus-sources.js";
import { callTool, parseJsonResult, useIsolatedGigradarHome } from "./mcp-test-helpers.js";

useIsolatedGigradarHome();

it("reports what was read and where the graph is thin", async () => {
  recordCorpusSources([
    { source: "/corpus/resume.md", kind: "document", status: "ingested", claims: 4 },
    { source: "/corpus/old.md", kind: "document", status: "partial", claims: 1, reason: "extract: usage limit reached" },
    { source: "/code/ledger", kind: "repo", status: "ingested", claims: 2 },
  ]);
  const thin = upsertCareerNode({ kind: "project", name: "Lantern Ledger" });
  addCareerEvidence({ nodeId: thin.id }, { sourceKind: "repo", source: "/code/ledger", passage: "An invented ledger." });
  upsertCareerNode({ kind: "client", name: "Bare Client" });

  const status = parseJsonResult(await callTool("get_corpus_status", { sources: true })) as {
    corpus: { total: number; byKind: Record<string, number>; problems: Array<{ source: string; reason: string }> };
    gaps: { nodes: number; byLevel: Record<string, number> };
    sources: unknown[];
    memory: { configured: string | null; active: string; external: unknown };
  };
  expect(status.corpus.total).toBe(3);
  expect(status.corpus.byKind).toEqual({ document: 2, repo: 1 });
  expect(status.corpus.problems).toEqual([expect.objectContaining({ source: "/corpus/old.md", reason: "extract: usage limit reached" })]);
  expect(status.gaps).toMatchObject({ nodes: 2, byLevel: { crawled_thin: 1, unknown: 1 } });
  expect(status.sources).toHaveLength(3);
  // No memory service configured: memory lives in the local store only.
  expect(status.memory).toMatchObject({ configured: null, active: "local", external: null });

  const gaps = parseJsonResult(await callTool("get_knowledge_gaps", { kinds: ["project"], topics: ["ledger", "Fortran"] })) as {
    nodes: Array<{ name: string; level: string; missingFacets: string[] }>;
    topics: Array<{ topic: string; level: string }>;
  };
  expect(gaps.nodes).toEqual([expect.objectContaining({ name: "Lantern Ledger", level: "crawled_thin", missingFacets: expect.arrayContaining(["architecture", "decisions"]) })]);
  expect(gaps.topics).toEqual([expect.objectContaining({ topic: "ledger", level: "crawled_thin" }), expect.objectContaining({ topic: "Fortran", level: "unknown" })]);

  const bad = await callTool("get_knowledge_gaps", { levels: ["shallow"] });
  expect(bad.isError).toBe(true);
});
