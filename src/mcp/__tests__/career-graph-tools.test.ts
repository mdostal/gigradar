// The Career Knowledge Graph over MCP (PANT-2011): build it from a repo and
// an answer, read and search it, check requirements, take a deep-dive
// answer and confirm a proposed cross-knowledge link. All names are invented.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { callTool, expectToolError, parseJsonResult, useIsolatedGigradarHome } from "./mcp-test-helpers.js";

useIsolatedGigradarHome();

let repo: string;
beforeEach(() => {
  repo = fs.mkdtempSync(path.join(os.tmpdir(), "gigradar-graph-mcp-repo-"));
  fs.writeFileSync(path.join(repo, "README.md"), "# Tessellate\n\nTessellate is a POS terminal app for corner shops.\n\nDemo: https://tessellate.fly.dev\n");
  fs.writeFileSync(path.join(repo, "go.mod"), "module example.test/tessellate\n\ngo 1.22\n\nrequire github.com/gin-gonic/gin v1.9.1\n");
  execFileSync("git", ["init", "-q", repo]);
});
afterEach(() => fs.rmSync(repo, { recursive: true, force: true }));

it("builds, reads, assesses and deepens the graph through the tools", async () => {
  await callTool("remember_answer", { topic: "gin-load", question: "Biggest Gin service?", answer: "A Gin API serving 3k requests a second" });
  const report = parseJsonResult(await callTool("ingest_career_graph", { repos: [repo] })) as {
    sources: { tree: boolean; repos: number; answers: number };
    unlinkedAnswers: string[];
    failures: unknown[];
  };
  expect(report.sources).toEqual({ tree: false, repos: 1, answers: 1 });
  expect(report.failures).toEqual([]);
  expect(report.unlinkedAnswers).toEqual([]);

  const graph = parseJsonResult(await callTool("get_career_graph", { kind: "project" })) as { nodes: Array<{ id: number; name: string; summary: string }> };
  expect(graph.nodes).toHaveLength(1);
  const project = graph.nodes[0]!;
  expect(project.summary).toBe("Tessellate is a POS terminal app for corner shops.");

  const detail = parseJsonResult(await callTool("get_career_graph", { nodeId: project.id })) as { edges: Array<{ relation: string; other: { name: string } }> };
  expect(detail.edges.map((e) => `${e.relation}:${e.other.name}`).sort()).toEqual(["deployed_as:https://tessellate.fly.dev", "uses_skill:Gin", "uses_skill:Go"]);

  const hits = parseJsonResult(await callTool("search_career_graph", { query: "gin" })) as Array<{ node: { name: string } }>;
  expect(hits[0]!.node.name).toBe("Gin");

  expect((parseJsonResult(await callTool("get_knowledge_assessment", { requirement: "Go" })) as { status: string }).status).toBe("direct");
  expect((parseJsonResult(await callTool("get_knowledge_assessment", { requirement: "Haskell" })) as { status: string }).status).toBe("unknown");

  const proposals = parseJsonResult(await callTool("propose_cross_knowledge", {})) as Array<{ fromNodeId: number; domain: string; rationale: string }>;
  const fin = proposals.find((p) => p.domain === "Financial services")!;
  expect(fin.fromNodeId).toBe(project.id);
  expect((parseJsonResult(await callTool("get_career_graph", {})) as { stats: { edges: unknown } }).stats).toBeDefined();

  const domain = parseJsonResult(
    await callTool("upsert_career_node", { kind: "domain", name: "Financial services", statement: "POS work is payments-adjacent" }),
  ) as { node: { id: number } };
  expectToolError(await callTool("link_career_nodes", { fromId: project.id, toId: domain.node.id, relation: "cross_knowledge", statement: "x" }));
  parseJsonResult(
    await callTool("link_career_nodes", {
      fromId: project.id,
      toId: domain.node.id,
      relation: "cross_knowledge",
      rationale: "card-present payment flows",
      statement: "My POS work covered card payments",
    }),
  );
  expect((parseJsonResult(await callTool("get_knowledge_assessment", { requirement: "financial services" })) as { status: string }).status).toBe("cross_knowledge");

  const questions = parseJsonResult(await callTool("get_deep_dive_questions", { nodeId: project.id, limit: 2 })) as Array<{ facet: string }>;
  expect(questions.map((q) => q.facet)).toEqual(["summary", "role"]);
  const answer = parseJsonResult(
    await callTool("record_deep_dive_answer", {
      nodeId: project.id,
      facet: "scale",
      answer: "40 shops, 12k sales a day",
      outcomes: ["Checkout time down 30%"],
    }),
  ) as { status: string; created: { outcomes: number } };
  expect(answer).toMatchObject({ status: "answered", created: { outcomes: 1 } });
  const after = parseJsonResult(await callTool("get_deep_dive_questions", { nodeId: project.id, limit: 20 })) as Array<{ facet: string }>;
  expect(after.map((q) => q.facet)).not.toContain("scale");

  const java = parseJsonResult(
    await callTool("upsert_career_node", { kind: "skill", name: "Java", versions: [{ version: "1.4", start: "2004" }, { version: "21", start: "2024" }], statement: "Java since 1.4" }),
  ) as { versions: Array<{ version: string }> };
  expect(java.versions.map((v) => v.version)).toEqual(["1.4", "21"]);
  expectToolError(await callTool("upsert_career_node", { kind: "project", name: "Other", versions: [{ version: "1" }], statement: "x" }));
});
