// MCP tools over the Career Knowledge Graph (PANT-2011): read it, search
// it, ask whether it backs a requirement, build it from the owner's
// sources, add what the owner states, and run the deep-dive interview.
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

import { computeKnowledgeGaps, KNOWLEDGE_LEVELS } from "../../lib/career-graph/gaps.js";
import { ingestCareerGraph } from "../../lib/career-graph/ingest.js";
import { nextDeepDiveQuestions, recordDeepDiveAnswer } from "../../lib/career-graph/interview.js";
import { assessKnowledge, proposeCrossKnowledge, searchCareerGraph } from "../../lib/career-graph/query.js";
import { withTransaction, getDb } from "../../lib/store/db.js";
import {
  CAREER_EDGE_RELATIONS,
  CAREER_FACETS,
  CAREER_NODE_KINDS,
  addCareerEvidence,
  careerGraphStats,
  getCareerNodeDetail,
  linkCareerNodes,
  listCareerNodes,
  upsertCareerNode,
  upsertSkillVersion,
} from "../../lib/store/career-graph.js";
import { corpusSourceSummary, listCorpusSources } from "../../lib/store/corpus-sources.js";
import { READ_ONLY, WRITE_IDEMPOTENT, WRITE_OPEN_WORLD, runTool } from "../tool-kit.js";

const kind = z.enum(CAREER_NODE_KINDS);
const PATHS = (description: string) => z.array(z.string().trim().min(1)).max(100).optional().describe(description);
const sourceField = z.string().trim().min(1).optional().describe('Where the statement came from, e.g. "owner, 2026-12-07". Defaults to "owner via MCP".');

export function registerCareerGraphTools(server: McpServer) {
  server.registerTool(
    "get_career_graph",
    {
      title: "Get career knowledge graph",
      description:
        "Without `nodeId`: node and edge counts and the list of nodes (optionally one `kind`). With `nodeId`: that node with its evidence passages, deep-dive facets, skill versions and every edge with the node on the other end. The graph only holds what a source stated or the owner confirmed; a missing fact is unknown, never a no.",
      inputSchema: { nodeId: z.number().int().positive().optional(), kind: kind.optional() },
      annotations: READ_ONLY,
    },
    ({ nodeId, kind: filter }) =>
      runTool(() => {
        if (nodeId !== undefined) {
          const detail = getCareerNodeDetail(nodeId);
          if (!detail) throw new Error(`No career node with id ${nodeId}`);
          return detail;
        }
        return { stats: careerGraphStats(), nodes: listCareerNodes({ kind: filter }).map(({ id, kind, name, summary }) => ({ id, kind, name, summary })) };
      }),
  );
  server.registerTool(
    "search_career_graph",
    {
      title: "Search career knowledge graph",
      description: "Nodes whose name, summary, deep-dive answers or evidence passages match the query, best first, with the matching passages.",
      inputSchema: { query: z.string().trim().min(1), limit: z.number().int().min(1).max(50).optional() },
      annotations: READ_ONLY,
    },
    ({ query, limit }) => runTool(() => searchCareerGraph(query, { limit })),
  );
  server.registerTool(
    "get_knowledge_assessment",
    {
      title: "Check a requirement against the career graph",
      description:
        "Whether the graph backs one requirement (a skill, domain or platform): `direct` with evidence, `cross_knowledge` with the owner's transfer rationale, or `unknown`. `unknown` means the graph holds nothing on it: ask the owner, never state it as a gap.",
      inputSchema: { requirement: z.string().trim().min(1) },
      annotations: READ_ONLY,
    },
    ({ requirement }) => runTool(() => assessKnowledge(requirement)),
  );
  server.registerTool(
    "propose_cross_knowledge",
    {
      title: "Propose transferable-experience links",
      description:
        "Scans projects, employers and clients for industry signals (payments, HIPAA, SOC 2, recipes...) and proposes cross_knowledge links to the domain each points to, with the passage that triggered it. Writes nothing: confirm one with the owner, then save it with link_career_nodes (relation cross_knowledge, the owner's rationale).",
      inputSchema: { nodeId: z.number().int().positive().optional() },
      annotations: READ_ONLY,
    },
    ({ nodeId }) => runTool(() => proposeCrossKnowledge({ nodeId })),
  );
  server.registerTool(
    "get_deep_dive_questions",
    {
      title: "Get the next deep-dive questions",
      description:
        "The next unanswered deep-dive questions, project by project (then employers, clients): summary, role, architecture, stack, scale, decisions, outcomes, links, domain, dates. Each comes with what the graph already knows about the node. Answer with record_deep_dive_answer.",
      inputSchema: { nodeId: z.number().int().positive().optional(), limit: z.number().int().min(1).max(50).optional() },
      annotations: READ_ONLY,
    },
    ({ nodeId, limit }) => runTool(() => nextDeepDiveQuestions({ nodeId, limit })),
  );
  server.registerTool(
    "ingest_career_graph",
    {
      title: "Build the career graph from your sources",
      description:
        "Crawls every source given into the career graph, then refreshes the knowledge gap map. `corpus` folders are read recursively (.md .txt .pdf .docx .html .json .yaml, LinkedIn CSVs; a `ground-truth-rules/` folder holds owner overrides, saved once and never overwritten by a re-crawl; a root `MANIFEST.json` lists public sites, sitemaps, feeds and URLs). Claims with a fixed shape (LinkedIn CSVs, resume skills and dated roles) are extracted without a model; the model only enriches prose. `reposRoots` are searched for git repos; each repo adds its README, docs and decision records, manifests and git timeline. Then the imported career tree and your confirmed answers. Incremental: unchanged documents are cache hits; re-running with the same sources changes nothing. Failures carry their reason (a provider usage cap, a bad credential, an unreadable file).",
      inputSchema: {
        corpus: PATHS("Corpus folders or files (absolute paths)."),
        sites: PATHS("Public site URLs to crawl."),
        feeds: PATHS("RSS or Atom feed URLs whose articles join the corpus."),
        linkedin: PATHS("LinkedIn export folders (absolute paths)."),
        repos: PATHS("Absolute paths of local git repositories."),
        reposRoots: PATHS("Folders searched (3 levels deep) for git repositories, each imported."),
        authorEmails: PATHS("Your git author emails, to count your own commits. Matched, never stored."),
        tree: z.boolean().optional().describe("Import the career tree (default true)."),
        answers: z.boolean().optional().describe("Attach confirmed answers (default true)."),
      },
      // Reads the network (sites, feeds) and may call the extraction model; the end state is the same on a re-run.
      annotations: { ...WRITE_OPEN_WORLD, idempotentHint: true },
    },
    (input) => runTool(() => ingestCareerGraph(input)),
  );
  server.registerTool(
    "get_corpus_status",
    {
      title: "Get career corpus status",
      description:
        "What the career graph has read: every source the crawler has seen (corpus files, LinkedIn files, pages, feed items, ground-truth rule files, repos) counted by kind and status (ingested, cached, partial, failed, skipped), each problem source with its reason, node and edge counts, and the knowledge gap summary (how many nodes are verified_deep, crawled_thin, inferred_needs_confirmation, unknown). `sources: true` lists every source row.",
      inputSchema: { sources: z.boolean().optional().describe("Also list every source row (default false).") },
      annotations: READ_ONLY,
    },
    ({ sources }) =>
      runTool(() => ({
        corpus: corpusSourceSummary(),
        graph: careerGraphStats(),
        gaps: computeKnowledgeGaps({ limit: 0 }).summary,
        ...(sources ? { sources: listCorpusSources() } : {}),
      })),
  );
  server.registerTool(
    "get_knowledge_gaps",
    {
      title: "Get career knowledge gaps",
      description:
        "How well the graph knows each node, most uncertain first: `verified_deep` (owner-confirmed, or 2+ sources and 3+ passages), `crawled_thin` (some crawled evidence), `inferred_needs_confirmation` (only linked evidence, or sources disagree), `unknown` (nothing). Each node lists its unanswered deep-dive facets, so an interviewer asks about what is thin instead of re-asking what the corpus says. `topics` checks requirements (\"Kafka\", \"healthcare\") against the graph. A gap is something to ask the owner, never evidence they lack it.",
      inputSchema: {
        kinds: z.array(kind).max(CAREER_NODE_KINDS.length).optional(),
        levels: z.array(z.enum(KNOWLEDGE_LEVELS)).max(KNOWLEDGE_LEVELS.length).optional(),
        topics: z.array(z.string().trim().min(1)).max(50).optional(),
        limit: z.number().int().min(1).max(500).optional().describe("Most nodes to return (default 50)."),
      },
      annotations: READ_ONLY,
    },
    ({ kinds, levels, topics, limit }) => runTool(() => computeKnowledgeGaps({ kinds, levels, topics, limit: limit ?? 50 })),
  );
  server.registerTool(
    "upsert_career_node",
    {
      title: "Add or update a career graph node",
      description:
        "Adds a node (or finds the one of the same kind and name) with what the owner stated. Attributes merge; a field left out is kept. `versions` adds skill versions (skills only), e.g. Java 8 2015-2019. The statement is kept as owner-confirmed evidence.",
      inputSchema: {
        kind,
        name: z.string().trim().min(1),
        summary: z.string().trim().min(1).optional(),
        attributes: z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.array(z.string())])).optional(),
        versions: z
          .array(z.object({ version: z.string().trim().min(1), start: z.string().optional(), end: z.string().optional(), note: z.string().optional() }))
          .max(50)
          .optional(),
        statement: z.string().trim().min(1).describe("What the owner said, in their words. Saved as evidence."),
        source: sourceField,
      },
      annotations: WRITE_IDEMPOTENT,
    },
    ({ kind: nodeKind, name, summary, attributes, versions, statement, source }) =>
      runTool(() => {
        const db = getDb();
        return withTransaction(db, () => {
          if (versions?.length && nodeKind !== "skill") throw new Error("Only a skill node takes versions");
          const node = upsertCareerNode({ kind: nodeKind, name, summary, attributes }, { db });
          const evidence = { sourceKind: "owner" as const, source: source ?? "owner via MCP", passage: statement, ownerConfirmed: true };
          addCareerEvidence({ nodeId: node.id }, evidence, { db });
          const saved = (versions ?? []).map((version) => {
            const row = upsertSkillVersion({ skillId: node.id, ...version }, { db });
            addCareerEvidence({ versionId: row.id }, evidence, { db });
            return row;
          });
          return { node, versions: saved };
        });
      }),
  );
  server.registerTool(
    "link_career_nodes",
    {
      title: "Link two career graph nodes",
      description:
        "Adds a typed edge between two nodes (by id). Relations: role_at, client_of, part_of (project to employer/client), uses_skill, in_domain, deployed_as, achieved, cross_knowledge (transferable experience; needs the owner's `rationale`), related_to. The statement is kept as owner-confirmed evidence on the edge.",
      inputSchema: {
        fromId: z.number().int().positive(),
        toId: z.number().int().positive(),
        relation: z.enum(CAREER_EDGE_RELATIONS),
        rationale: z.string().trim().min(1).optional(),
        statement: z.string().trim().min(1).describe("What the owner said, in their words. Saved as evidence."),
        source: sourceField,
      },
      annotations: WRITE_IDEMPOTENT,
    },
    ({ fromId, toId, relation, rationale, statement, source }) =>
      runTool(() => {
        const db = getDb();
        return withTransaction(db, () => {
          const edge = linkCareerNodes({ fromId, toId, relation, rationale }, { db });
          addCareerEvidence({ edgeId: edge.id }, { sourceKind: "owner", source: source ?? "owner via MCP", passage: statement, ownerConfirmed: true }, { db });
          return edge;
        });
      }),
  );
  server.registerTool(
    "record_deep_dive_answer",
    {
      title: "Record a deep-dive answer",
      description:
        "Saves the owner's answer to one deep-dive question (or `skip: true` when the facet does not apply; a skip is never read as a no). Structured parts become linked nodes: `skills` (with versions), `links` (live URLs), `domains` (`transferable: true` plus a rationale makes a cross_knowledge edge) and `outcomes`. All or nothing.",
      inputSchema: {
        nodeId: z.number().int().positive(),
        facet: z.enum(CAREER_FACETS),
        answer: z.string().trim().min(1).optional(),
        skip: z.boolean().optional(),
        skills: z
          .array(z.object({ name: z.string().trim().min(1), version: z.string().optional(), start: z.string().optional(), end: z.string().optional() }))
          .max(50)
          .optional(),
        links: z.array(z.object({ url: z.string().url(), provider: z.string().optional() })).max(20).optional(),
        domains: z.array(z.object({ name: z.string().trim().min(1), transferable: z.boolean().optional(), rationale: z.string().optional() })).max(20).optional(),
        outcomes: z.array(z.string().trim().min(1)).max(20).optional(),
        source: sourceField,
      },
      annotations: WRITE_IDEMPOTENT,
    },
    (input) => runTool(() => recordDeepDiveAnswer({ ...input, source: input.source ?? "deep-dive:mcp" })),
  );
}
