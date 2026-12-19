// Career Growth / Skill-Bridge (PANT-2180): diffs a target (a job
// description, or a role archetype the owner defined) against the
// Experience Graph and sorts each requirement into one of four buckets:
//
// - verified: a node names it and evidence backs it, and it is still fresh;
// - rusty: verified, but its freshness (FSRS, freshness.ts) says it faded
//   or the owner marked it rusty;
// - bridge: nothing direct, but the owner confirmed a transfers_to or
//   cross_knowledge edge into it; carries the framing to use;
// - delta: the graph holds nothing that backs it. That is "not in the
//   graph yet", never "the owner lacks it": the plan asks the owner to
//   confirm it first, then to learn and prove it.
//
// Every answer is a function of the graph, the target and `now`: the same
// inputs give the same buckets, in the same order, with the same plan.
//
// This module is extractable the way the Experience Graph is: it reads the
// graph only through src/lib/experience-graph/ and imports nothing else of
// gigradar's (pinned by __tests__/boundary.test.ts).
import {
  backsDirectly,
  computeFreshness,
  listAllCareerEvidence,
  listCareerEdges,
  listCareerNodes,
  RATIONALE_RELATIONS,
  type CareerEdge,
  type CareerEvidence,
  type CareerNode,
  type CareerNodeKind,
  type DbOption,
  type FluencyTier,
  type Freshness,
} from "../experience-graph/index.js";
import { foldText, keyTokens } from "../store/text-key.js";

/** One thing a target asks for. `weight` ranks it in the plan (default 1). */
export interface TargetRequirement {
  name: string;
  weight?: number;
}

/** A role the owner wants to grow into, defined in their own config. */
export interface RoleArchetype {
  name: string;
  description?: string;
  requirements: TargetRequirement[];
}

export interface SkillBridgeTarget {
  /** A label for the target ("Staff Data Engineer at ..."). */
  title?: string;
  /** Job description text: the requirements it names are found in it. */
  text?: string;
  /** Requirements stated outright (an archetype's, or ones an agent read out of a JD). */
  requirements?: TargetRequirement[];
}

export type SkillBridgeBucket = "verified" | "rusty" | "bridge" | "delta";

export interface BridgeEvidence {
  source: string;
  passage: string;
  ownerConfirmed: boolean;
}

export interface SkillBridgeItem {
  requirement: string;
  weight: number;
  bucket: SkillBridgeBucket;
  /** Where the requirement came from: stated outright, a graph node named in the text, or the generic vocabulary. */
  foundBy: "stated" | "graph" | "vocabulary";
  /** The node that names it, when the graph has one. */
  node: { id: number; kind: CareerNodeKind; name: string; fluencyTier: FluencyTier | null; lastPracticedAt: string | null } | null;
  freshness: Freshness | null;
  /** verified / rusty: what backs it (the node's own evidence, then evidence on its edges). */
  evidence: BridgeEvidence[];
  /** bridge: the owner's transferable experience, strongest first. */
  bridges: Array<{ edgeId: number; from: { id: number; kind: CareerNodeKind; name: string }; relation: string; rationale: string; bridgeRef: string | null; ownerConfirmed: boolean; framing: string }>;
  /** delta: the graph names it but nothing backs it yet (`unconfirmed`), or holds nothing on it (`unknown`). */
  known?: "unconfirmed" | "unknown";
}

export type PlanAction = "confirm" | "refresh" | "prove-transfer" | "learn";

export interface SkillBridgePlanStep {
  rank: number;
  requirement: string;
  action: PlanAction;
  effort: "hours" | "days" | "weeks";
  steps: string[];
}

export interface SkillBridgeReport {
  target: { title: string | null; requirements: number };
  computedAt: string;
  summary: Record<SkillBridgeBucket, number> & { coverage: number };
  verified: SkillBridgeItem[];
  rusty: SkillBridgeItem[];
  bridge: SkillBridgeItem[];
  delta: SkillBridgeItem[];
  plan: SkillBridgePlanStep[];
  note: string;
}

/**
 * Generic technology and practice words a job description names, so a
 * requirement the graph holds nothing on still shows as a delta. Generic
 * vocabulary only: no employer, client, person or product-of-one-company
 * names that would encode one owner's history.
 */
export const SKILL_VOCABULARY: readonly string[] = [
  "Python", "TypeScript", "JavaScript", "Java", "Kotlin", "Scala", "Rust", "Golang", "Ruby", "C#", "C++", "Elixir", "Swift", "PHP", "SQL",
  "React", "Next.js", "Node.js", "Vue", "Angular", "GraphQL", "REST", "gRPC",
  "Kubernetes", "Docker", "Terraform", "Ansible", "Helm", "AWS", "GCP", "Azure", "Serverless", "CI/CD", "GitHub Actions",
  "PostgreSQL", "MySQL", "MongoDB", "Redis", "Elasticsearch", "Cassandra", "DynamoDB", "Snowflake", "BigQuery", "Databricks",
  "Kafka", "RabbitMQ", "Spark", "Flink", "Airflow", "dbt",
  "Machine Learning", "Deep Learning", "MLOps", "LLM", "RAG", "PyTorch", "TensorFlow", "Computer Vision", "NLP",
  "Microservices", "Event-Driven Architecture", "Distributed Systems", "System Design", "Observability", "OpenTelemetry", "Prometheus", "SRE",
  "Security", "OAuth", "Zero Trust", "SOC 2", "HIPAA", "PCI DSS", "GDPR",
  "Agile", "Scrum", "Kanban", "Product Management", "Technical Leadership", "Mentoring", "Hiring", "Roadmapping", "Stakeholder Management",
  "Data Engineering", "Data Modeling", "Data Governance", "Platform Engineering", "DevOps", "FinOps", "Mobile", "iOS", "Android",
];

/** Node kinds a requirement can name. Projects, employers and roles are what the owner did, not what a target asks for. */
const REQUIREMENT_KINDS = new Set<CareerNodeKind>(["skill", "concept", "methodology", "domain", "deployment", "certification"]);

const tokens = (text: string) => keyTokens(foldText(text.replace(/-/g, " ")));
const keyOf = (text: string) => tokens(text).join(" ");

/**
 * The requirements a target names, deduplicated by key, in a fixed order:
 * stated ones first (as given), then graph nodes and vocabulary words the
 * text names, alphabetically. Text matches weigh by how often they appear.
 */
export function targetRequirements(target: SkillBridgeTarget, nodes: readonly CareerNode[]): Array<{ name: string; weight: number; foundBy: SkillBridgeItem["foundBy"] }> {
  const out = new Map<string, { name: string; weight: number; foundBy: SkillBridgeItem["foundBy"] }>();
  for (const requirement of target.requirements ?? []) {
    const key = keyOf(requirement.name);
    if (!key || out.has(key)) continue;
    out.set(key, { name: requirement.name.trim(), weight: requirement.weight ?? 1, foundBy: "stated" });
  }
  const words = tokens(`${target.title ?? ""}\n${target.text ?? ""}`);
  if (words.length) {
    // Whole-word occurrences of a name's words, in order.
    const count = (name: string) => {
      const wanted = tokens(name);
      let times = 0;
      for (let i = 0; wanted.length && i + wanted.length <= words.length; i++) {
        if (wanted.every((word, j) => words[i + j] === word)) times++;
      }
      return times;
    };
    const found: Array<{ name: string; foundBy: "graph" | "vocabulary" }> = [
      // Short names ("Go", "R") would match ordinary words.
      ...nodes.filter((node) => REQUIREMENT_KINDS.has(node.kind) && node.name.trim().length >= 3).map((node) => ({ name: node.name, foundBy: "graph" as const })),
      ...SKILL_VOCABULARY.map((name) => ({ name, foundBy: "vocabulary" as const })),
    ];
    for (const { name, foundBy } of found.sort((a, b) => keyOf(a.name).localeCompare(keyOf(b.name)) || a.foundBy.localeCompare(b.foundBy))) {
      const key = keyOf(name);
      if (!key || out.has(key)) continue;
      const times = count(name);
      if (times) out.set(key, { name, weight: Math.min(times, 3), foundBy });
    }
  }
  return [...out.values()];
}

function evidenceMap(opts: DbOption): Map<string, CareerEvidence[]> {
  const map = new Map<string, CareerEvidence[]>();
  for (const evidence of listAllCareerEvidence(opts)) map.set(evidence.target, [...(map.get(evidence.target) ?? []), evidence]);
  return map;
}

const toEvidence = (item: CareerEvidence): BridgeEvidence => ({ source: item.source, passage: item.passage, ownerConfirmed: item.ownerConfirmed });
const nodeRef = (node: CareerNode) => ({ id: node.id, kind: node.kind, name: node.name });

/** The node a requirement names: same key first, else one whose name holds every word of it; requirement kinds before others, then lowest id. */
function nodesFor(requirement: string, nodes: readonly CareerNode[]): CareerNode[] {
  const key = keyOf(requirement);
  const wanted = tokens(requirement);
  const matches = nodes.filter((node) => {
    if (keyOf(node.name) === key) return true;
    const nameTokens = new Set(tokens(node.name));
    return wanted.length > 0 && wanted.every((word) => nameTokens.has(word));
  });
  return matches.sort((a, b) =>
    Number(keyOf(b.name) === key) - Number(keyOf(a.name) === key) ||
    Number(REQUIREMENT_KINDS.has(b.kind)) - Number(REQUIREMENT_KINDS.has(a.kind)) ||
    a.id - b.id,
  );
}

function framing(from: CareerNode, to: string, rationale: string): string {
  const why = rationale.trim().replace(/\.$/, "");
  return `No direct ${to} yet; ${from.name} transfers to it${why ? `: ${why}` : ""}. Present it as transferable experience, never as direct ${to} experience.`;
}

function planFor(item: SkillBridgeItem): Omit<SkillBridgePlanStep, "rank"> | null {
  const name = item.requirement;
  switch (item.bucket) {
    case "verified":
      return null;
    case "rusty": {
      const days = item.freshness?.daysSince;
      return {
        requirement: name,
        action: "refresh",
        effort: "hours",
        steps: [
          `Refresh ${name}${days != null ? ` (last practised ${days} days ago)` : ""}: an hour on what changed since, then one small exercise.`,
          `Record the practice so its freshness updates (a dated note, a commit, or an approved episode).`,
        ],
      };
    }
    case "bridge": {
      const best = item.bridges[0]!;
      return {
        requirement: name,
        action: "prove-transfer",
        effort: "days",
        steps: [
          `Use the framing: ${best.framing}`,
          `Build a small proof that carries ${best.from.name} over to ${name} (a spike or a write-up), and add it to the graph as evidence.`,
        ],
      };
    }
    case "delta":
      if (item.known === "unconfirmed") {
        return {
          requirement: name,
          action: "confirm",
          effort: "hours",
          steps: [`The graph names ${name} but nothing backs it: add the evidence (a project, a document, an answer) if you have it.`],
        };
      }
      return {
        requirement: name,
        action: "learn",
        effort: "weeks",
        steps: [
          `First check: if you have used ${name}, add it to the graph with evidence; it is unknown, not missing.`,
          `Micro-learning: a short guided course or the official tutorial for ${name}, a few hours a week.`,
          `Project proof: a small public project using ${name}, recorded in the graph as a project that uses it.`,
        ],
      };
  }
}

const ACTION_ORDER: Record<PlanAction, number> = { confirm: 0, refresh: 1, "prove-transfer": 2, learn: 3 };
const BUCKET_ORDER: Record<SkillBridgeBucket, number> = { verified: 0, rusty: 1, bridge: 2, delta: 3 };

/**
 * Diffs a target against the graph (see the module comment). `now` fixes
 * freshness, so a report is reproducible; it defaults to the current time.
 */
export function computeSkillBridge(target: SkillBridgeTarget, opts: DbOption & { now?: string } = {}): SkillBridgeReport {
  const now = opts.now ?? new Date().toISOString();
  const nodes = listCareerNodes({ current: true }, opts);
  const edges = listCareerEdges({ current: true }, opts);
  const evidence = evidenceMap(opts);
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const items: SkillBridgeItem[] = [];

  for (const { name, weight, foundBy } of targetRequirements(target, nodes)) {
    const matched = nodesFor(name, nodes);
    const item: SkillBridgeItem = { requirement: name, weight, bucket: "delta", foundBy, node: null, freshness: null, evidence: [], bridges: [], known: "unknown" };
    for (const node of matched) {
      const own = (evidence.get(`node:${node.id}`) ?? []).filter(backsDirectly);
      const plain = edges.filter((edge) => (edge.fromId === node.id || edge.toId === node.id) && !RATIONALE_RELATIONS.includes(edge.relation));
      const onEdges = plain.flatMap((edge) => evidence.get(`edge:${edge.id}`) ?? []).filter(backsDirectly);
      // A domain node only names an industry: work linked in_domain to it backs it, its name alone does not.
      const backed = node.kind === "domain" ? plain.some((edge) => edge.relation === "in_domain") || own.length > 0 : own.length + onEdges.length > 0;
      if (!backed) continue;
      const freshness = computeFreshness(node, now);
      item.node = { ...nodeRef(node), fluencyTier: node.fluencyTier, lastPracticedAt: node.lastPracticedAt };
      item.freshness = freshness;
      item.evidence = [...own, ...onEdges]
        .sort((a, b) => Number(b.ownerConfirmed) - Number(a.ownerConfirmed) || a.id - b.id)
        .slice(0, 5)
        .map(toEvidence);
      item.bucket = freshness.rusty === true ? "rusty" : "verified";
      delete item.known;
      break;
    }
    if (item.bucket === "delta") {
      const bridges: Array<SkillBridgeItem["bridges"][number] & { rank: number }> = [];
      for (const node of matched) {
        for (const edge of edges.filter((e: CareerEdge) => RATIONALE_RELATIONS.includes(e.relation) && e.toId === node.id)) {
          const from = byId.get(edge.fromId);
          if (!from) continue;
          const edgeEvidence = evidence.get(`edge:${edge.id}`) ?? [];
          const ownerConfirmed = edge.confirmationState === "owner_confirmed" || edgeEvidence.some((e) => e.ownerConfirmed);
          const fromBacked = (evidence.get(`node:${from.id}`) ?? []).filter(backsDirectly).length;
          bridges.push({
            edgeId: edge.id,
            from: nodeRef(from),
            relation: edge.relation,
            rationale: edge.rationale ?? "",
            bridgeRef: edge.bridgeRef,
            ownerConfirmed,
            framing: framing(from, name, edge.rationale ?? ""),
            rank: (ownerConfirmed ? 10 : 0) + Math.min(fromBacked, 5),
          });
        }
      }
      if (bridges.length) {
        item.bucket = "bridge";
        delete item.known;
        item.bridges = bridges
          .sort((a, b) => b.rank - a.rank || a.from.name.localeCompare(b.from.name) || a.edgeId - b.edgeId)
          .map(({ rank: _rank, ...bridge }) => bridge);
        item.node = { ...nodeRef(matched[0]!), fluencyTier: matched[0]!.fluencyTier, lastPracticedAt: matched[0]!.lastPracticedAt };
      } else if (matched.length) {
        item.known = "unconfirmed";
        item.node = { ...nodeRef(matched[0]!), fluencyTier: matched[0]!.fluencyTier, lastPracticedAt: matched[0]!.lastPracticedAt };
      }
    }
    items.push(item);
  }

  const sorted = [...items].sort((a, b) => BUCKET_ORDER[a.bucket] - BUCKET_ORDER[b.bucket] || b.weight - a.weight || keyOf(a.requirement).localeCompare(keyOf(b.requirement)));
  const bucket = (name: SkillBridgeBucket) => sorted.filter((item) => item.bucket === name);
  const plan = sorted
    .map((item) => ({ item, step: planFor(item) }))
    .filter((entry): entry is { item: SkillBridgeItem; step: Omit<SkillBridgePlanStep, "rank"> } => entry.step !== null)
    // Most wanted first; at equal weight the cheapest step first, so quick wins lead.
    .sort((a, b) => b.item.weight - a.item.weight || ACTION_ORDER[a.step.action] - ACTION_ORDER[b.step.action] || keyOf(a.item.requirement).localeCompare(keyOf(b.item.requirement)))
    .map(({ step }, index) => ({ rank: index + 1, ...step }));

  const counts = { verified: bucket("verified").length, rusty: bucket("rusty").length, bridge: bucket("bridge").length, delta: bucket("delta").length };
  const total = items.length;
  const coverage = total ? Math.round(((counts.verified + 0.5 * (counts.rusty + counts.bridge)) / total) * 1000) / 1000 : 0;
  return {
    target: { title: target.title?.trim() || null, requirements: total },
    computedAt: now,
    summary: { ...counts, coverage },
    verified: bucket("verified"),
    rusty: bucket("rusty"),
    bridge: bucket("bridge"),
    delta: bucket("delta"),
    plan,
    note: total
      ? "Verified items may be claimed with their evidence; bridges only as transferable experience with the framing given; a delta is not in the graph yet, which is not the same as lacking it."
      : "The target named no requirement the graph or the vocabulary knows: pass requirements outright.",
  };
}

/** The archetype of that name (case and spacing ignored), from the owner's config. */
export function findArchetype(archetypes: readonly RoleArchetype[], name: string): RoleArchetype | undefined {
  const key = keyOf(name);
  return archetypes.find((archetype) => keyOf(archetype.name) === key);
}
