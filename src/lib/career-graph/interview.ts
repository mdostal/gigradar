// The deep-dive interview over the Career Knowledge Graph (PANT-2011).
//
// It walks the graph project by project (then employers and clients) and
// asks for each facet nothing has answered yet: architecture, scale,
// decisions and their trade-offs, outcomes, live links. The owner answers,
// or skips a facet that does not apply. A skip is stored as `skipped`, which
// only stops the question coming back; it is never read as "no".
//
// The same two functions back the CLI (scripts/graph-interview.ts) and the
// MCP tools (get_deep_dive_questions, record_deep_dive_answer).
import { getDb, withTransaction } from "../store/db.js";
import {
  addCareerEvidence,
  findCareerEdge,
  findCareerNode,
  findSkillVersion,
  getCareerNode,
  linkCareerNodes,
  listAllCareerEvidence,
  listCareerEdges,
  listCareerFacets,
  listCareerNodes,
  saveCareerFacet,
  upsertCareerNode,
  upsertSkillVersion,
  type CareerFacet,
  type CareerNode,
  type CareerNodeKind,
  type CareerEdgeRelation,
  type CareerTemporalInput,
  type EvidenceInput,
} from "../store/career-graph.js";
import type { InterviewMutation } from "../store/career-interviews.js";
import type { DbOption } from "../store/gigs.js";

/** Which facets the deep dive asks about, per node kind, in the order it asks them. */
export const DEEP_DIVE_FACETS: Partial<Record<CareerNodeKind, CareerFacet[]>> = {
  project: ["summary", "role", "architecture", "stack", "scale", "decisions", "outcomes", "links", "domain", "dates"],
  employer: ["role", "dates", "summary", "domain"],
  client: ["summary", "domain", "outcomes"],
};

export const QUESTIONS: Record<CareerFacet, (node: CareerNode) => string> = {
  summary: (n) => `In two or three sentences, what is ${n.name} and who is it for?`,
  role: (n) => `What was your role on ${n.name}, and what did you own end to end?`,
  architecture: (n) => `How is ${n.name} built? Main components, how they talk to each other, where data lives.`,
  stack: (n) => `Which languages, frameworks, versions and services does ${n.name} use?`,
  scale: (n) => `What scale did ${n.name} run at? Users, requests, data volume, team size, uptime.`,
  decisions: (n) => `What were the key technical decisions on ${n.name}, what alternatives did you weigh, and why did you choose as you did?`,
  outcomes: (n) => `What measurable outcomes did ${n.name} produce? Revenue, cost, latency, adoption, anything with a number.`,
  links: (n) => `Where can ${n.name} be seen? Live URLs, app store or marketplace listings, repos, write-ups.`,
  domain: (n) => `Which industries or domains does ${n.name} touch, and what from it transfers to other domains?`,
  dates: (n) => `When did you work on ${n.name} (start and end, month and year)?`,
};

export interface DeepDiveQuestion {
  nodeId: number;
  nodeKind: CareerNodeKind;
  nodeName: string;
  facet: CareerFacet;
  question: string;
  /** What the graph already has on this node, so the owner can confirm instead of retyping. */
  known: { summary: string | null; evidence: number; linked: string[] };
}

const KIND_ORDER: CareerNodeKind[] = ["project", "employer", "client"];

/**
 * The next unanswered deep-dive questions: every facet of a project with no
 * answer and no skip, then employers, then clients. Projects with the most
 * evidence come first (they are the ones the owner has the most to say about).
 */
export function nextDeepDiveQuestions(opts: DbOption & { nodeId?: number; limit?: number } = {}): DeepDiveQuestion[] {
  const limit = opts.limit ?? 10;
  const evidenceCount = new Map<string, number>();
  for (const item of listAllCareerEvidence(opts)) evidenceCount.set(item.target, (evidenceCount.get(item.target) ?? 0) + 1);
  const edges = listCareerEdges({}, opts);
  const names = new Map(listCareerNodes({}, opts).map((node) => [node.id, node.name]));

  let nodes: CareerNode[];
  if (opts.nodeId !== undefined) {
    const node = getCareerNode(opts.nodeId, opts);
    if (!node) throw new Error(`No career node with id ${opts.nodeId}`);
    nodes = [node];
  } else {
    nodes = KIND_ORDER.flatMap((kind) =>
      listCareerNodes({ kind }, opts).sort((a, b) => (evidenceCount.get(`node:${b.id}`) ?? 0) - (evidenceCount.get(`node:${a.id}`) ?? 0) || a.id - b.id),
    );
  }

  const questions: DeepDiveQuestion[] = [];
  for (const node of nodes) {
    const facets = DEEP_DIVE_FACETS[node.kind] ?? [];
    const done = new Set(listCareerFacets(node.id, opts).map((facet) => facet.facet));
    const linked = edges
      .filter((edge) => edge.fromId === node.id || edge.toId === node.id)
      .map((edge) => `${edge.relation}: ${names.get(edge.fromId === node.id ? edge.toId : edge.fromId) ?? "?"}`);
    for (const facet of facets) {
      if (done.has(facet)) continue;
      questions.push({
        nodeId: node.id,
        nodeKind: node.kind,
        nodeName: node.name,
        facet,
        question: QUESTIONS[facet](node),
        known: { summary: node.summary, evidence: evidenceCount.get(`node:${node.id}`) ?? 0, linked },
      });
      if (questions.length >= limit) return questions;
    }
  }
  return questions;
}

export interface DeepDiveAnswerInput {
  nodeId: number;
  facet: CareerFacet;
  /** The owner's answer, in their words. Omit it and set `skip` when the facet does not apply. */
  answer?: string;
  skip?: boolean;
  /** Live URLs: each becomes a deployment node linked `deployed_as`. */
  links?: Array<{ url: string; provider?: string }>;
  /** Skills used, with an optional version and years: each becomes a skill node linked `uses_skill`. */
  skills?: Array<{ name: string; version?: string; start?: string; end?: string }>;
  /** Domains: `in_domain` when the work was in it, `cross_knowledge` (needs a rationale) when it transfers to it. */
  domains?: Array<{ name: string; transferable?: boolean; rationale?: string }>;
  /** Measurable outcomes, one statement each: each becomes an outcome node linked `achieved`. */
  outcomes?: string[];
  /** Where the answer came from, e.g. "deep-dive:cli" or "deep-dive:mcp". */
  source: string;
}

export interface DeepDiveAnswerResult {
  nodeId: number;
  facet: CareerFacet;
  status: "answered" | "skipped";
  created: { skills: number; versions: number; deployments: number; domains: number; outcomes: number };
}

/**
 * Records one deep-dive answer: the facet, the answer as owner-confirmed
 * evidence on the node, and any structured parts (skills with versions,
 * links, domains, outcomes) as linked nodes with the same evidence. One
 * transaction: a bad part (a transferable domain with no rationale) saves
 * nothing.
 */
export function recordDeepDiveAnswer(input: DeepDiveAnswerInput, opts: DbOption = {}): DeepDiveAnswerResult {
  const db = opts.db ?? getDb();
  const write = { ...opts, db };
  return withTransaction(db, () => {
    const node = getCareerNode(input.nodeId, write);
    if (!node) throw new Error(`No career node with id ${input.nodeId}`);
    const answer = input.answer?.trim() ?? "";
    const created = { skills: 0, versions: 0, deployments: 0, domains: 0, outcomes: 0 };
    if (input.skip || !answer) {
      const hasParts = Boolean(input.links?.length || input.skills?.length || input.domains?.length || input.outcomes?.length);
      if (!input.skip || hasParts) throw new Error(hasParts ? "A skipped facet takes no links, skills, domains or outcomes" : "Give an answer, or skip the facet");
      saveCareerFacet({ nodeId: node.id, facet: input.facet, status: "skipped", source: input.source }, write);
      return { nodeId: node.id, facet: input.facet, status: "skipped", created };
    }

    saveCareerFacet({ nodeId: node.id, facet: input.facet, status: "answered", value: answer, source: input.source }, write);
    const passage = `${input.facet}: ${answer}`;
    const owner = { sourceKind: "owner" as const, source: input.source, passage, ownerConfirmed: true };
    addCareerEvidence({ nodeId: node.id }, owner, write);
    if (input.facet === "summary") upsertCareerNode({ kind: node.kind, name: node.name, summary: answer }, write);

    const parts = applyAnswerParts(node, input, owner, write);
    Object.assign(created, parts.created);
    return { nodeId: node.id, facet: input.facet, status: "answered", created };
  });
}

/** The structured parts of an owner answer, turned into linked nodes by applyAnswerParts(). */
export interface AnswerParts {
  links?: Array<{ url: string; provider?: string }>;
  skills?: Array<{ name: string; version?: string; start?: string; end?: string }>;
  domains?: Array<{ name: string; transferable?: boolean; rationale?: string }>;
  outcomes?: string[];
}

/**
 * Writes the structured parts of an owner answer about `node`: skills (with
 * versions) linked `uses_skill`, live links as deployments linked
 * `deployed_as`, domains linked `in_domain` or `cross_knowledge` (needs a
 * rationale), and outcomes linked `achieved`, each edge and version with
 * `evidence`. Returns the counts and every change, marking which rows are
 * new so a live-interview turn can be taken back. Call it inside a
 * transaction: a bad part throws.
 *
 * `temporal` stamps the nodes and edges it writes (confirmation state,
 * provenance refs). With `onlyNew`, rows that already existed are left as
 * they were, so a staged proposal the owner rejects never raised them.
 */
export function applyAnswerParts(
  node: CareerNode,
  parts: AnswerParts,
  evidence: EvidenceInput,
  write: DbOption,
  temporal?: CareerTemporalInput & { onlyNew?: boolean },
): { created: DeepDiveAnswerResult["created"]; mutations: InterviewMutation[] } {
  const created = { skills: 0, versions: 0, deployments: 0, domains: 0, outcomes: 0 };
  const mutations: InterviewMutation[] = [];
  const { onlyNew, ...stamp } = temporal ?? {};
  const stampFor = (existed: unknown): CareerTemporalInput => (existed && onlyNew ? {} : stamp);
  const addNode = (kind: CareerNodeKind, name: string, extra: { attributes?: CareerNode["attributes"] } = {}) => {
    const existed = findCareerNode(kind, name, write);
    const saved = upsertCareerNode({ kind, name, ...extra, ...stampFor(existed) }, write);
    mutations.push({ type: "node", id: saved.id, created: !existed, label: `${kind} ${saved.name}` });
    return saved;
  };
  const link = (to: CareerNode, relation: CareerEdgeRelation, rationale?: string) => {
    const existed = findCareerEdge(node.id, to.id, relation, write);
    const edge = linkCareerNodes({ fromId: node.id, toId: to.id, relation, rationale, ...stampFor(existed) }, write);
    addCareerEvidence({ edgeId: edge.id }, evidence, write);
    mutations.push({ type: "edge", id: edge.id, created: !existed, label: `${node.name} ${relation} ${to.name}${rationale ? ` (${rationale})` : ""}` });
    return edge;
  };

  for (const skill of parts.skills ?? []) {
    if (!skill.name.trim()) continue;
    const skillNode = addNode("skill", skill.name);
    link(skillNode, "uses_skill");
    created.skills++;
    if (skill.version?.trim()) {
      const existed = findSkillVersion(skillNode.id, skill.version, write);
      const version = upsertSkillVersion(
        { skillId: skillNode.id, version: skill.version, start: skill.start ?? null, end: skill.end ?? null, note: `used in ${node.name}` },
        write,
      );
      addCareerEvidence({ versionId: version.id }, evidence, write);
      const span = version.start || version.end ? ` (${version.start ?? "?"} to ${version.end ?? "?"})` : "";
      mutations.push({ type: "version", id: version.id, created: !existed, label: `${skillNode.name} ${version.version}${span}` });
      created.versions++;
    }
  }
  for (const item of parts.links ?? []) {
    const url = item.url.trim();
    if (!/^https?:\/\//i.test(url)) throw new Error(`Not a URL: ${url}`);
    const deployment = addNode("deployment", url, { attributes: { url, provider: item.provider?.trim() || null } });
    link(deployment, "deployed_as");
    created.deployments++;
  }
  for (const domain of parts.domains ?? []) {
    if (!domain.name.trim()) continue;
    if (domain.transferable && !domain.rationale?.trim()) {
      throw new Error(`A transferable domain (${domain.name}) needs a rationale: why this experience transfers`);
    }
    const domainNode = addNode("domain", domain.name);
    if (domain.transferable) link(domainNode, "cross_knowledge", domain.rationale);
    else link(domainNode, "in_domain");
    created.domains++;
  }
  for (const statement of parts.outcomes ?? []) {
    if (!statement.trim()) continue;
    link(addNode("outcome", statement), "achieved");
    created.outcomes++;
  }
  return { created, mutations };
}
