// Gap and confidence map (PANT-2018): layer 4 of the career knowledge graph.
//
// For every node the graph holds, how well is it known?
// - verified_deep: the owner confirmed it (owner-confirmed evidence or an
//   answered deep-dive facet), or at least two distinct sources and three
//   passages back it.
// - crawled_thin: some crawled evidence, below that bar.
// - inferred_needs_confirmation: nothing on the node itself, only on its
//   edges or skill versions (it was inferred from something else), or the
//   sources disagree (conflicting date variants).
// - unknown: nothing backs it at all.
//
// Each node also lists the deep-dive facets still unanswered, so the
// interviewer (`graph:interview`, PANT-2019) asks follow-ups on what is thin
// instead of re-asking what the corpus already says. A snapshot is kept in
// `career_gap_map` so status reads are cheap and a re-run shows movement.
import type { DatabaseSync } from "node:sqlite";

import {
  listAllCareerEvidence,
  listCareerEdges,
  listCareerFacets,
  listCareerNodes,
  listSkillVersions,
  type CareerEvidence,
  type CareerFacet,
  type CareerNode,
  type CareerNodeKind,
} from "../store/career-graph.js";
import { getDb, withTransaction } from "../store/db.js";
import type { DbOption } from "../store/gigs.js";
import { DEEP_DIVE_FACETS } from "./interview.js";
import { assessKnowledge } from "./query.js";

export const KNOWLEDGE_LEVELS = ["verified_deep", "crawled_thin", "inferred_needs_confirmation", "unknown"] as const;
export type KnowledgeLevel = (typeof KNOWLEDGE_LEVELS)[number];

/** How many distinct sources and passages make crawled evidence "deep". */
export const DEEP_SOURCES = 2;
export const DEEP_PASSAGES = 3;

export interface NodeGap {
  nodeId: number;
  kind: CareerNodeKind;
  name: string;
  level: KnowledgeLevel;
  /** Why this level, in plain words. */
  reasons: string[];
  sources: number;
  passages: number;
  /** Deep-dive facets with no answer and no skip: what to ask next. */
  missingFacets: CareerFacet[];
}

export interface TopicGap {
  topic: string;
  level: KnowledgeLevel;
  status: "direct" | "cross_knowledge" | "unknown";
  note: string;
}

export interface KnowledgeGapSummary {
  nodes: number;
  byLevel: Record<KnowledgeLevel, number>;
  /** Nodes with deep-dive facets still open. */
  openFacets: number;
  computedAt: string;
}

export interface KnowledgeGapOptions extends DbOption {
  kinds?: CareerNodeKind[];
  /** Only nodes at these levels. */
  levels?: KnowledgeLevel[];
  /** Requirements to check against the graph ("Kafka", "healthcare"). */
  topics?: string[];
  limit?: number;
  now?: string;
}

function emptyByLevel(): Record<KnowledgeLevel, number> {
  return { verified_deep: 0, crawled_thin: 0, inferred_needs_confirmation: 0, unknown: 0 };
}

function classify(
  node: CareerNode,
  own: CareerEvidence[],
  indirect: CareerEvidence[],
  facets: ReturnType<typeof listCareerFacets>,
): Pick<NodeGap, "level" | "reasons" | "sources" | "passages"> {
  const sources = new Set(own.map((item) => item.source)).size;
  const passages = new Set(own.map((item) => item.passage)).size;
  const reasons: string[] = [];
  const confirmed = own.some((item) => item.ownerConfirmed || item.sourceKind === "owner");
  const answered = facets.filter((facet) => facet.status === "answered").length;
  const variants = node.attributes.dateVariants;
  const conflicting = Array.isArray(variants) && new Set(variants).size > 1;

  if (confirmed || answered) {
    if (confirmed) reasons.push("owner-confirmed evidence");
    if (answered) reasons.push(`${answered} deep-dive answer${answered === 1 ? "" : "s"}`);
    return { level: "verified_deep", reasons, sources, passages };
  }
  if (conflicting) {
    reasons.push(`sources disagree on dates: ${(variants as string[]).join("; ")}`);
    return { level: "inferred_needs_confirmation", reasons, sources, passages };
  }
  if (sources >= DEEP_SOURCES && passages >= DEEP_PASSAGES) {
    reasons.push(`${sources} sources, ${passages} passages`);
    return { level: "verified_deep", reasons, sources, passages };
  }
  if (own.length) {
    reasons.push(`only ${sources} source${sources === 1 ? "" : "s"}, ${passages} passage${passages === 1 ? "" : "s"}`);
    return { level: "crawled_thin", reasons, sources, passages };
  }
  if (indirect.length) {
    reasons.push("no evidence on the node itself; inferred from linked evidence");
    return { level: "inferred_needs_confirmation", reasons, sources, passages };
  }
  reasons.push("no evidence");
  return { level: "unknown", reasons, sources, passages };
}

/** Classifies every node (or those of `kinds`), most uncertain first, and checks each topic against the graph. */
export function computeKnowledgeGaps(opts: KnowledgeGapOptions = {}): { summary: KnowledgeGapSummary; nodes: NodeGap[]; topics: TopicGap[] } {
  const evidence = new Map<string, CareerEvidence[]>();
  for (const item of listAllCareerEvidence(opts)) {
    const list = evidence.get(item.target) ?? [];
    list.push(item);
    evidence.set(item.target, list);
  }
  const edges = listCareerEdges({}, opts);
  const kinds = opts.kinds?.length ? new Set(opts.kinds) : null;
  const all: NodeGap[] = [];
  for (const node of listCareerNodes({}, opts)) {
    if (kinds && !kinds.has(node.kind)) continue;
    const own = evidence.get(`node:${node.id}`) ?? [];
    const indirect = [
      ...edges.filter((edge) => edge.fromId === node.id || edge.toId === node.id).flatMap((edge) => evidence.get(`edge:${edge.id}`) ?? []),
      ...(node.kind === "skill" ? listSkillVersions(node.id, opts).flatMap((version) => evidence.get(`version:${version.id}`) ?? []) : []),
    ];
    const facets = listCareerFacets(node.id, opts);
    const done = new Set(facets.map((facet) => facet.facet));
    all.push({
      nodeId: node.id,
      kind: node.kind,
      name: node.name,
      ...classify(node, own, indirect, facets),
      missingFacets: (DEEP_DIVE_FACETS[node.kind] ?? []).filter((facet) => !done.has(facet)),
    });
  }
  const byLevel = emptyByLevel();
  for (const gap of all) byLevel[gap.level]++;
  const summary: KnowledgeGapSummary = {
    nodes: all.length,
    byLevel,
    openFacets: all.filter((gap) => gap.missingFacets.length).length,
    computedAt: opts.now ?? new Date().toISOString(),
  };
  const rank = (level: KnowledgeLevel) => ["unknown", "inferred_needs_confirmation", "crawled_thin", "verified_deep"].indexOf(level);
  const levels = opts.levels?.length ? new Set(opts.levels) : null;
  const nodes = all
    .filter((gap) => !levels || levels.has(gap.level))
    .sort((a, b) => rank(a.level) - rank(b.level) || b.missingFacets.length - a.missingFacets.length || a.nodeId - b.nodeId)
    .slice(0, opts.limit ?? Number.POSITIVE_INFINITY);
  const topics: TopicGap[] = (opts.topics ?? []).filter((topic) => topic.trim()).map((topic) => {
    const assessment = assessKnowledge(topic, opts);
    let level: KnowledgeLevel = "unknown";
    if (assessment.status === "cross_knowledge") level = "inferred_needs_confirmation";
    if (assessment.status === "direct") {
      const ids = new Set(assessment.direct.map((hit) => hit.node.id));
      const matched = all.filter((gap) => ids.has(gap.nodeId));
      level = matched.some((gap) => gap.level === "verified_deep") ? "verified_deep" : "crawled_thin";
    }
    return { topic, level, status: assessment.status, note: assessment.note };
  });
  return { summary, nodes, topics };
}

const SCHEMA = `CREATE TABLE IF NOT EXISTS career_gap_map (
  node_id      INTEGER PRIMARY KEY,
  level        TEXT NOT NULL,
  reasons      TEXT NOT NULL,
  missing      TEXT NOT NULL,
  computed_at  TEXT NOT NULL
)`;

const ready = new WeakSet<DatabaseSync>();

function open(opts: DbOption): DatabaseSync {
  const db = opts.db ?? getDb();
  if (!ready.has(db)) {
    db.prepare(SCHEMA).run();
    ready.add(db);
  }
  return db;
}

/** Recomputes the map for every node and replaces the stored snapshot. */
export function refreshKnowledgeGaps(opts: DbOption & { now?: string } = {}): { summary: KnowledgeGapSummary; nodes: NodeGap[] } {
  const { summary, nodes } = computeKnowledgeGaps({ ...opts, limit: undefined, levels: undefined, kinds: undefined, topics: undefined });
  const db = open(opts);
  const insert = db.prepare("INSERT INTO career_gap_map (node_id, level, reasons, missing, computed_at) VALUES (?, ?, ?, ?, ?)");
  withTransaction(db, () => {
    db.prepare("DELETE FROM career_gap_map").run();
    for (const gap of nodes) insert.run(gap.nodeId, gap.level, JSON.stringify(gap.reasons), JSON.stringify(gap.missingFacets), summary.computedAt);
  });
  return { summary, nodes };
}

/** The level each node had at the last refresh, by node id (empty before the first). */
export function storedKnowledgeLevels(opts: DbOption = {}): Map<number, { level: KnowledgeLevel; computedAt: string }> {
  const rows = open(opts).prepare("SELECT node_id, level, computed_at FROM career_gap_map").all() as Array<{ node_id: number; level: KnowledgeLevel; computed_at: string }>;
  return new Map(rows.map((row) => [row.node_id, { level: row.level, computedAt: row.computed_at }]));
}
