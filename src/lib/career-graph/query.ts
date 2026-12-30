// Read side of the Career Knowledge Graph (PANT-2011): search, a
// requirement check that answers "direct / cross_knowledge / unknown", and
// cross-knowledge proposals the owner confirms before anything is written.
//
// There is deliberately no "absent" answer. The graph only holds what a
// source stated or the owner confirmed, so a requirement it has nothing on
// is `unknown`: something to ask the owner about, never a reason to say
// "no experience with X".
import {
  backsDirectly,
  findCareerNode,
  getCareerNode,
  listAllCareerEvidence,
  listCareerEdges,
  listCareerFacets,
  listCareerNodes,
  RATIONALE_RELATIONS,
  type CareerEdge,
  type CareerEvidence,
  type CareerNode,
} from "../store/career-graph.js";
import type { DbOption } from "../store/gigs.js";
import { foldText, keyTokens } from "../store/text-key.js";

const tokens = (text: string) => keyTokens(foldText(text));

/** Common words that would make every node match a query. */
const STOP_WORDS = new Set(["a", "an", "and", "the", "of", "in", "on", "for", "with", "to", "at", "by", "or", "experience", "years", "year", "using", "use", "knowledge"]);

function queryTokens(query: string): string[] {
  return [...new Set(tokens(query).filter((token) => !STOP_WORDS.has(token)))];
}

function evidenceByTarget(opts: DbOption): Map<string, CareerEvidence[]> {
  const map = new Map<string, CareerEvidence[]>();
  for (const evidence of listAllCareerEvidence(opts)) {
    const list = map.get(evidence.target) ?? [];
    list.push(evidence);
    map.set(evidence.target, list);
  }
  return map;
}

function nodeText(node: CareerNode): string {
  const attributes = Object.values(node.attributes)
    .flatMap((value) => (Array.isArray(value) ? value : [value]))
    .filter((value) => typeof value === "string")
    .join(" ");
  return `${node.name} ${node.summary ?? ""} ${attributes}`;
}

export interface CareerSearchHit {
  node: CareerNode;
  score: number;
  /** Where the words matched: the node itself, or verbatim evidence passages. */
  matchedIn: Array<"name" | "summary" | "evidence" | "facet">;
  passages: Array<{ source: string; passage: string; ownerConfirmed: boolean }>;
}

/**
 * Finds nodes whose name, summary, attributes, owner deep-dive answers or
 * evidence passages contain the query's words. A name match ranks first.
 */
export function searchCareerGraph(query: string, opts: DbOption & { limit?: number } = {}): CareerSearchHit[] {
  const wanted = queryTokens(query);
  if (!wanted.length) return [];
  const evidence = evidenceByTarget(opts);
  const edgesByNode = new Map<number, CareerEdge[]>();
  for (const edge of listCareerEdges({ current: true }, opts)) {
    for (const id of [edge.fromId, edge.toId]) edgesByNode.set(id, [...(edgesByNode.get(id) ?? []), edge]);
  }
  const hits: CareerSearchHit[] = [];
  for (const node of listCareerNodes({ current: true }, opts)) {
    const matchedIn = new Set<CareerSearchHit["matchedIn"][number]>();
    let score = 0;
    const nameTokens = new Set(tokens(node.name));
    const ownTokens = new Set(tokens(nodeText(node)));
    const nameHits = wanted.filter((word) => nameTokens.has(word)).length;
    if (nameHits) {
      matchedIn.add("name");
      score += nameHits * 3 + (nameHits === nameTokens.size ? 2 : 0);
    }
    const summaryHits = wanted.filter((word) => !nameTokens.has(word) && ownTokens.has(word)).length;
    if (summaryHits) {
      matchedIn.add("summary");
      score += summaryHits * 2;
    }
    const facetHits = listCareerFacets(node.id, opts).filter((facet) => facet.value && wanted.some((word) => tokens(facet.value!).includes(word)));
    if (facetHits.length) {
      matchedIn.add("facet");
      score += facetHits.length;
    }
    const targets = [`node:${node.id}`, ...(edgesByNode.get(node.id) ?? []).map((edge) => `edge:${edge.id}`)];
    const passages = targets
      .flatMap((target) => evidence.get(target) ?? [])
      .filter((item) => {
        const passageTokens = new Set(tokens(item.passage));
        return wanted.some((word) => passageTokens.has(word));
      });
    if (passages.length) {
      matchedIn.add("evidence");
      score += Math.min(passages.length, 5);
    }
    if (!score) continue;
    hits.push({
      node,
      score,
      matchedIn: [...matchedIn],
      passages: passages.slice(0, 5).map((item) => ({ source: item.source, passage: item.passage, ownerConfirmed: item.ownerConfirmed })),
    });
  }
  return hits.sort((a, b) => b.score - a.score || a.node.name.localeCompare(b.node.name)).slice(0, opts.limit ?? 20);
}

export type KnowledgeStatus = "direct" | "cross_knowledge" | "unknown";

export interface KnowledgeAssessment {
  requirement: string;
  status: KnowledgeStatus;
  /** Nodes that back a `direct` answer, with their evidence. */
  direct: Array<{ node: CareerNode; evidence: Array<{ source: string; passage: string; ownerConfirmed: boolean }> }>;
  /**
   * Transferable experience: the node the owner has, the node it transfers
   * to, and the owner's rationale. Ranked strongest first: owner-confirmed
   * evidence on the edge, then how much evidence backs the `from` work.
   */
  crossKnowledge: Array<{ edgeId: number; from: CareerNode; to: CareerNode; rationale: string; rank: number; ownerConfirmed: boolean }>;
  /**
   * Topics of the owner's own answers written back to the matched nodes
   * from an open question (PANT-2012), whatever they say. The owner answered
   * those with the graph in view, so their saved answers settle the question.
   */
  ownerAnswers: string[];
  note: string;
}

const UNKNOWN_NOTE =
  "The career graph holds nothing on this requirement. That is not evidence the owner lacks it: ask the owner, never state it as a gap.";

/**
 * Answers whether the graph backs a requirement ("Kafka", "healthcare",
 * "Spring Boot"): `direct` when a node whose name covers the requirement
 * has evidence or a non-transfer edge (for a domain: work linked
 * `in_domain` to it), `cross_knowledge` when the only
 * link is an owner-confirmed transferable-experience edge, else `unknown`.
 */
export function assessKnowledge(requirement: string, opts: DbOption = {}): KnowledgeAssessment {
  return assessKnowledgeIn(requirement, loadKnowledgeSnapshot(opts), opts);
}

/** The current graph read once, so many requirements can be assessed against it without re-reading it each time. */
export interface KnowledgeSnapshot {
  nodes: CareerNode[];
  edges: ReturnType<typeof listCareerEdges>;
  evidence: Map<string, CareerEvidence[]>;
}

export function loadKnowledgeSnapshot(opts: DbOption = {}): KnowledgeSnapshot {
  return {
    nodes: listCareerNodes({ current: true }, opts),
    edges: listCareerEdges({ current: true }, opts),
    evidence: evidenceByTarget(opts),
  };
}

/** The current nodes whose names contain every word of `requirement` (stop words aside), as assessKnowledge() matches them. */
export function nodesCovering(requirement: string, nodes: CareerNode[]): CareerNode[] {
  const wanted = queryTokens(requirement);
  if (!wanted.length) return [];
  return nodes.filter((node) => {
    const nameTokens = new Set(tokens(node.name));
    return wanted.every((word) => nameTokens.has(word));
  });
}

/** assessKnowledge() against an already loaded snapshot (adjacent-role-fit, PANT-4309: one read per pass). */
export function assessKnowledgeIn(requirement: string, snapshot: KnowledgeSnapshot, opts: DbOption = {}): KnowledgeAssessment {
  const wanted = queryTokens(requirement);
  const result: KnowledgeAssessment = { requirement, status: "unknown", direct: [], crossKnowledge: [], ownerAnswers: [], note: UNKNOWN_NOTE };
  if (!wanted.length) return result;
  const { evidence, edges } = snapshot;
  const matches = snapshot.nodes.filter((node) => {
    const nameTokens = new Set(tokens(node.name));
    return wanted.every((word) => nameTokens.has(word));
  });

  const ownerAnswers = new Set<string>();
  for (const node of matches) {
    const all = evidence.get(`node:${node.id}`) ?? [];
    for (const item of all) {
      if (item.sourceKind === "owner" && item.source.startsWith("answer:")) ownerAnswers.add(item.source.slice("answer:".length));
    }
    // An owner's "no", or an answer framed around related work, stays on the node but never backs it (PANT-2012).
    const own = all.filter(backsDirectly);
    const plainEdges = edges.filter((edge) => (edge.fromId === node.id || edge.toId === node.id) && !RATIONALE_RELATIONS.includes(edge.relation));
    const edgeEvidence = plainEdges.flatMap((edge) => evidence.get(`edge:${edge.id}`) ?? []);
    const answered = listCareerFacets(node.id, opts).some((facet) => facet.status === "answered");
    // A domain node only names an industry; it backs a requirement when some work is linked in_domain to it,
    // or the owner answered that they have worked in it.
    const ownerAffirmed = own.some((item) => item.ownerConfirmed && item.stance === "affirms" && item.source.startsWith("answer:"));
    const backed = node.kind === "domain"
      ? plainEdges.some((edge) => edge.relation === "in_domain") || ownerAffirmed
      : own.length || edgeEvidence.length || answered || plainEdges.length;
    if (backed) {
      result.direct.push({
        node,
        evidence: [...own, ...edgeEvidence].slice(0, 5).map((item) => ({ source: item.source, passage: item.passage, ownerConfirmed: item.ownerConfirmed })),
      });
    }
    for (const edge of edges.filter((e) => RATIONALE_RELATIONS.includes(e.relation) && e.toId === node.id)) {
      const from = getCareerNode(edge.fromId, opts);
      if (!from) continue;
      const edgeEvidence = evidence.get(`edge:${edge.id}`) ?? [];
      const ownerConfirmed = edgeEvidence.some((item) => item.ownerConfirmed);
      const fromEvidence = (evidence.get(`node:${from.id}`) ?? []).filter(backsDirectly).length;
      const fromFacets = listCareerFacets(from.id, opts).filter((facet) => facet.status === "answered").length;
      result.crossKnowledge.push({
        edgeId: edge.id,
        from,
        to: node,
        rationale: edge.rationale ?? "",
        rank: (ownerConfirmed ? 10 : 0) + Math.min(fromEvidence, 5) + Math.min(fromFacets, 5),
        ownerConfirmed,
      });
    }
  }
  result.ownerAnswers = [...ownerAnswers].sort();
  result.crossKnowledge.sort((a, b) => b.rank - a.rank || a.from.name.localeCompare(b.from.name));

  if (result.direct.length) {
    result.status = "direct";
    result.note = "Backed by the evidence listed.";
  } else if (result.crossKnowledge.length) {
    result.status = "cross_knowledge";
    result.note = "No direct evidence; the owner confirmed transferable experience. Frame it as transferable, never as direct.";
  }
  return result;
}

/**
 * Industry and domain signals, by the domain they point to. Generic
 * vocabulary only: no employer, client or person names belong here.
 */
export const DOMAIN_SIGNALS: Record<string, string[]> = {
  "Financial services": ["payments", "payment", "pci", "pos", "point-of-sale", "banking", "bank", "fintech", "trading", "lending", "credit", "ledger", "card", "kyc", "aml", "brokerage", "insurance"],
  Healthcare: ["hipaa", "healthcare", "health", "clinical", "patient", "ehr", "emr", "hl7", "fhir", "medical", "pharma", "telehealth"],
  Cybersecurity: ["security", "soc2", "soc", "iso27001", "pentest", "siem", "threat", "vulnerability", "zero-trust", "iam", "encryption", "compliance"],
  "Food tech": ["food", "recipe", "recipes", "restaurant", "restaurants", "menu", "grocery", "meal", "nutrition", "delivery"],
  Retail: ["retail", "ecommerce", "e-commerce", "storefront", "checkout", "inventory", "merchandising", "shopify"],
  "Media & entertainment": ["media", "streaming", "video", "broadcast", "music", "publishing", "gaming", "games"],
  Education: ["edtech", "education", "learning", "lms", "students", "courses", "curriculum"],
  Logistics: ["logistics", "shipping", "fleet", "warehouse", "supply-chain", "freight", "routing"],
  "Real estate": ["real-estate", "proptech", "mortgage", "property", "listings", "tenant"],
  Telecommunications: ["telecom", "telecommunications", "carrier", "5g", "wireless", "voip"],
  "Public sector": ["government", "public-sector", "fedramp", "municipal", "civic"],
  "AI & machine learning": ["llm", "ml", "machine-learning", "ai", "agents", "rag", "embeddings", "inference", "mcp"],
};

export interface CrossKnowledgeProposal {
  fromNodeId: number;
  fromName: string;
  domain: string;
  /** Whether a domain node of this name already exists (confirming links to it). */
  domainNodeId: number | null;
  signals: string[];
  /** A verbatim passage holding a signal word, so the owner can judge it. */
  passage: string | null;
  rationale: string;
}

/**
 * Scans projects, employers and clients for industry signals in their
 * names, summaries, deep-dive answers and evidence, and proposes a
 * cross_knowledge edge to the domain each points to. Proposals only:
 * nothing is written until the owner confirms one (link_career_nodes with
 * the rationale, or recordDeepDiveAnswer's `domains`).
 */
export function proposeCrossKnowledge(opts: DbOption & { nodeId?: number } = {}): CrossKnowledgeProposal[] {
  const evidence = evidenceByTarget(opts);
  const edges = listCareerEdges({ current: true }, opts);
  const candidates = listCareerNodes({ current: true }, opts).filter(
    (node) => (opts.nodeId === undefined || node.id === opts.nodeId) && (node.kind === "project" || node.kind === "employer" || node.kind === "client"),
  );
  const proposals: CrossKnowledgeProposal[] = [];
  for (const node of candidates) {
    const texts = [
      nodeText(node),
      ...listCareerFacets(node.id, opts).flatMap((facet) => (facet.value ? [facet.value] : [])),
      ...(evidence.get(`node:${node.id}`) ?? []).map((item) => item.passage),
    ];
    // Token strings padded with spaces, so a signal matches whole words and a hyphenated one ("point-of-sale") matches either spelling.
    const textWords = texts.map((text) => ` ${tokens(text).join(" ")} `);
    const all = textWords.join(" ");
    const has = (words: string, signal: string) => words.includes(` ${tokens(signal.replace(/-/g, " ")).join(" ")} `);
    for (const [domain, signals] of Object.entries(DOMAIN_SIGNALS)) {
      const found = signals.filter((signal) => has(all, signal));
      if (!found.length) continue;
      const domainNode = findCareerNode("domain", domain, opts);
      if (
        domainNode &&
        edges.some(
          (edge) => edge.fromId === node.id && edge.toId === domainNode.id && (edge.relation === "cross_knowledge" || edge.relation === "in_domain"),
        )
      ) {
        continue;
      }
      const passageIndex = textWords.findIndex((words) => found.some((signal) => has(words, signal)));
      const passage = passageIndex >= 0 ? texts[passageIndex]!.trim().slice(0, 400) : null;
      proposals.push({
        fromNodeId: node.id,
        fromName: node.name,
        domain,
        domainNodeId: domainNode?.id ?? null,
        signals: found,
        passage,
        rationale: `${node.name} mentions ${found.join(", ")}, which points to ${domain} experience.`,
      });
    }
  }
  return proposals;
}
