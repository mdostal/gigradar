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

it("takes and exposes the v2 fields: valid time, tier, freshness, transfers_to with a bridge (PANT-2178)", async () => {
  const concept = parseJsonResult(
    await callTool("upsert_career_node", {
      kind: "concept",
      name: "Idempotent message handling",
      validFrom: "2019-03",
      fluencyTier: "proficient",
      lastPracticedAt: "2026-01",
      evidenceRefs: ["design-doc:queue-retries"],
      statement: "I designed retry-safe consumers for the order queue",
    }),
  ) as { node: { id: number; confirmationState: string; validFrom: string; fluencyTier: string; evidenceRefs: string[] } };
  expect(concept.node).toMatchObject({ confirmationState: "owner_confirmed", validFrom: "2019-03", fluencyTier: "proficient", evidenceRefs: ["design-doc:queue-retries"] });
  const course = parseJsonResult(await callTool("upsert_career_node", { kind: "coursework", name: "Distributed Systems", validFrom: "2012", validTo: "2012-12", statement: "Took it in my final year" })) as { node: { id: number } };
  const domain = parseJsonResult(await callTool("upsert_career_node", { kind: "domain", name: "Payments", statement: "Payments need exactly-once effects" })) as { node: { id: number } };

  parseJsonResult(await callTool("link_career_nodes", { fromId: concept.node.id, toId: course.node.id, relation: "learned_in", statement: "First met it there" }));
  expect(expectToolError(await callTool("link_career_nodes", { fromId: concept.node.id, toId: domain.node.id, relation: "transfers_to", statement: "x" }))).toMatch(/needs a rationale/);
  const edge = parseJsonResult(
    await callTool("link_career_nodes", {
      fromId: concept.node.id,
      toId: domain.node.id,
      relation: "transfers_to",
      rationale: "Duplicate charges are the same problem as duplicate messages",
      bridgeRef: "esco:skill/example-transaction-processing",
      statement: "That is why I can do payments",
    }),
  ) as { relation: string; bridgeRef: string; confirmationState: string };
  expect(edge).toMatchObject({ relation: "transfers_to", bridgeRef: "esco:skill/example-transaction-processing", confirmationState: "owner_confirmed" });
  expect(expectToolError(await callTool("upsert_career_node", { kind: "skill", name: "Erlang", validFrom: "a while ago", statement: "x" }))).toBeTruthy();

  const list = parseJsonResult(await callTool("get_career_graph", { kind: "concept" })) as { nodes: Array<Record<string, unknown>> };
  expect(list.nodes).toEqual([
    expect.objectContaining({ name: "Idempotent message handling", validFrom: "2019-03", fluencyTier: "proficient", lastPracticedAt: "2026-01", confirmationState: "owner_confirmed", invalidatedAt: null, freshnessScore: expect.any(Number) }),
  ]);
  const in2012 = parseJsonResult(await callTool("get_career_graph", { validAt: "2012-06" })) as { nodes: Array<{ name: string }> };
  expect(in2012.nodes.map((node) => node.name)).toEqual(expect.arrayContaining(["Distributed Systems", "Payments"]));
  expect(in2012.nodes.map((node) => node.name)).not.toContain("Idempotent message handling");
  const detail = parseJsonResult(await callTool("get_career_graph", { nodeId: concept.node.id })) as { freshness: { basis: string; stabilityDays: number } };
  expect(detail.freshness).toMatchObject({ basis: "last_practiced_at", stabilityDays: 1095 });

  // A transfers_to edge answers the assessment as a transfer, never as direct experience.
  const assessment = parseJsonResult(await callTool("get_knowledge_assessment", { requirement: "Payments" })) as { status: string; crossKnowledge: Array<{ rationale: string }> };
  expect(assessment.crossKnowledge.map((c) => c.rationale)).toEqual(["Duplicate charges are the same problem as duplicate messages"]);
});
