// The live career interviewer (PANT-2019): a multi-turn conversation over
// the Career Knowledge Graph that runs after ingestion (the corpus crawl and
// graph build) and asks only about what the graph is thin on.
//
// - A session opens with what the graph already holds on its topic (sources,
//   linked skills, answered facets) and the gaps: unanswered facets, missing
//   numbers, inferences no one confirmed, skills with no version timeline.
// - Each owner answer is written straight into the graph as owner-confirmed
//   evidence, with its structured parts (skills, versions, links, domains,
//   outcomes, cross_knowledge edges) as linked nodes, and the turn returns a
//   "Saved to graph" diff. A turn can be taken back: what it created is
//   removed and what it replaced is put back.
// - The next question is a follow-up on the same facet when the answer left
//   something out (a number, why a technology was chosen, what it was weighed
//   against, what broke at scale), up to two, then the next gap.
// - Topics come from the gap map and from draft sentences the grounding
//   review flagged (`unverified-negative`, `unsourced`, PANT-2010). One
//   session is active at a time; others are paused and can be resumed.
//
// The adaptive interview (PANT-2179) runs over the whole career instead of
// one topic: it places the owner by career depth (early, mid, staff/exec,
// detected from the graph or given), plans chapters for it with the pure
// planner in src/lib/experience-graph/interviewer.ts (coursework first for a
// new graduate, a company/era sweep then flagship systems, trade-offs,
// leadership and incidents for a veteran), and in each chapter asks the gap
// worth most (an ambiguous claim, a missing number, an unlinked transfer, a
// rusty skill) until the chapter's question budget is spent. Answers come
// typed or as voice transcripts; "keep going", "skip chapter" and "wrap up"
// steer it. In a `staged` session (the default) what the agent extracts
// from an answer is written as `proposed`, one proposal per fact, and only
// becomes `owner_confirmed` when the owner confirms it; the owner's own
// words are kept as confirmed evidence at once.
//
// The conversation itself (phrasing, reading the owner's answer for
// structure) belongs to whoever drives it: an agent over MCP passes what it
// extracted as `extracted`; the CLI asks for it. This module stays
// deterministic: it never calls an LLM, and it never writes a negative. A
// skip only stops a question coming back.
import { listDrafts } from "../store/drafts.js";
import { getDb, withTransaction } from "../store/db.js";
import {
  addCareerEvidence,
  confirmCareerEvidenceBySource,
  confirmCareerRows,
  DEPTH_PACING,
  detectCareerDepth,
  findCareerEdge,
  findCareerNode,
  getCareerNode,
  linkCareerNodes,
  listAllCareerEvidence,
  listCareerEdges,
  listCareerEvidence,
  listCareerFacets,
  listCareerNodes,
  listSkillVersions,
  INTERVIEW_CONTROLS,
  parseVoiceTranscript,
  planChapters,
  conflictProbe,
  probeKey,
  rankGapProbes,
  removeCareerEdge,
  removeCareerEvidenceBySource,
  removeCareerNode,
  removeSkillVersion,
  restoreCareerFacet,
  saveCareerFacet,
  setCareerNodeSummary,
  upsertCareerNode,
  type CareerDepth,
  type CareerDepthProfile,
  type CareerEdgeRelation,
  type CareerEvidence,
  type CareerFacet,
  type CareerNode,
  type CareerNodeKind,
  type CareerTemporalInput,
  type EvidenceInput,
  type FluencyTier,
  type GraphSnapshot,
  type InterviewControl,
} from "../store/career-graph.js";
import {
  addInterviewFocus,
  addInterviewProposal,
  addInterviewTurn,
  createInterviewSession,
  getActiveInterviewSession,
  getInterviewProposal,
  getInterviewSession,
  listInterviewProposals,
  listInterviewSessions,
  listInterviewTurns,
  markInterviewTurnRetracted,
  setInterviewProgress,
  setInterviewProposalPayload,
  setInterviewProposalStatus,
  setInterviewSessionStatus,
  setInterviewTurnMutations,
  type InterviewConfirmation,
  type InterviewModality,
  type InterviewMutation,
  type InterviewOrigin,
  type InterviewProbe,
  type InterviewProposal,
  type InterviewProposalPayload,
  type InterviewSession,
  type InterviewStatus,
  type InterviewTurn,
} from "../store/career-interviews.js";
import type { DbOption } from "../store/gigs.js";
import { UNVERIFIED_CLAIM_REASONS } from "../content/review.js";
import { applyAnswerParts, QUESTIONS, type AnswerParts } from "./interview.js";
import { proposeCrossKnowledge, searchCareerGraph } from "./query.js";

// ---------------------------------------------------------------- gap map

/**
 * What the live interviewer asks about, per node kind, in the order it asks:
 * numbers and trade-offs first, since those are what drafts and resumes most
 * often lack. A skill's `dates` facet is its version timeline.
 */
export const INTERVIEW_FACETS: Partial<Record<CareerNodeKind, CareerFacet[]>> = {
  project: ["summary", "stack", "outcomes", "scale", "decisions", "architecture", "role", "links", "domain", "dates"],
  employer: ["role", "outcomes", "dates", "summary", "domain"],
  client: ["summary", "outcomes", "domain"],
  skill: ["dates", "decisions"],
};

const SKILL_QUESTIONS: Partial<Record<CareerFacet, (node: CareerNode) => string>> = {
  dates: (n) => `Walk me through the versions of ${n.name} you've used and roughly when (e.g. ${n.name} 8 from 2015 to 2019).`,
  decisions: (n) => `Where did you choose ${n.name} over an alternative, or replace it with something else? What decided it, and what would you pick today?`,
};

export interface NodeGaps {
  nodeId: number;
  kind: CareerNodeKind;
  name: string;
  /** Evidence rows on the node and its edges, by source kind. */
  sources: Record<string, number>;
  /** Interview facets with no answer and no skip. */
  missingFacets: CareerFacet[];
  /** Linked skills, links and domains only a document or repo states: the owner never confirmed them. */
  unconfirmed: string[];
  /** Whether any outcome or answer about the node carries a number. */
  hasMetric: boolean;
  /** Skills only: no version timeline yet. */
  noVersions: boolean;
  /** Higher means more worth asking about now. */
  score: number;
}

export interface CareerGapMap {
  nodes: NodeGaps[];
  totals: { nodes: number; missingFacets: number; unconfirmed: number; withoutMetric: number };
}

const YEAR = /\b(19|20)\d{2}\b/g;
/** True when the text holds a number that is not just a year. */
export function hasMetric(text: string): boolean {
  return /\d/.test(text.replace(YEAR, ""));
}

interface GraphIndex {
  nodes: Map<number, CareerNode>;
  edgesByNode: Map<number, ReturnType<typeof listCareerEdges>>;
  evidence: Map<string, CareerEvidence[]>;
}

function indexGraph(opts: DbOption): GraphIndex {
  const nodes = new Map(listCareerNodes({}, opts).map((node) => [node.id, node]));
  const edgesByNode = new Map<number, ReturnType<typeof listCareerEdges>>();
  for (const edge of listCareerEdges({}, opts)) {
    for (const id of [edge.fromId, edge.toId]) edgesByNode.set(id, [...(edgesByNode.get(id) ?? []), edge]);
  }
  const evidence = new Map<string, CareerEvidence[]>();
  for (const item of listAllCareerEvidence(opts)) evidence.set(item.target, [...(evidence.get(item.target) ?? []), item]);
  return { nodes, edgesByNode, evidence };
}

function gapsFor(node: CareerNode, index: GraphIndex, opts: DbOption): NodeGaps {
  const facets = listCareerFacets(node.id, opts);
  const done = new Set(facets.map((facet) => facet.facet));
  const missingFacets = (INTERVIEW_FACETS[node.kind] ?? []).filter((facet) => !done.has(facet));
  const edges = index.edgesByNode.get(node.id) ?? [];
  const sources: Record<string, number> = {};
  const targets = [`node:${node.id}`, ...edges.map((edge) => `edge:${edge.id}`)];
  for (const target of targets) for (const item of index.evidence.get(target) ?? []) sources[item.sourceKind] = (sources[item.sourceKind] ?? 0) + 1;

  const unconfirmed: string[] = [];
  for (const edge of edges) {
    if (edge.fromId !== node.id || !["uses_skill", "deployed_as", "in_domain"].includes(edge.relation)) continue;
    const items = index.evidence.get(`edge:${edge.id}`) ?? [];
    if (items.length && !items.some((item) => item.ownerConfirmed)) unconfirmed.push(index.nodes.get(edge.toId)?.name ?? "?");
  }
  if (node.summary && !(index.evidence.get(`node:${node.id}`) ?? []).some((item) => item.ownerConfirmed) && !done.has("summary")) {
    unconfirmed.unshift(`summary: ${node.summary.slice(0, 120)}`);
  }

  const outcomes = edges.filter((edge) => edge.fromId === node.id && edge.relation === "achieved").map((edge) => index.nodes.get(edge.toId)?.name ?? "");
  const answers = facets.flatMap((facet) => (facet.value ? [facet.value] : []));
  const metric = [...outcomes, ...answers].some(hasMetric);
  const noVersions = node.kind === "skill" && listSkillVersions(node.id, opts).length === 0;

  const evidenceTotal = Object.values(sources).reduce((sum, n) => sum + n, 0);
  const score =
    missingFacets.length * 2 +
    unconfirmed.length * 2 +
    (metric || node.kind === "skill" ? 0 : 4) +
    (noVersions ? 2 : 0) +
    Math.min(evidenceTotal, 10); // more evidence: more the owner has to say, and more an inference may be wrong
  return { nodeId: node.id, kind: node.kind, name: node.name, sources, missingFacets, unconfirmed, hasMetric: metric, noVersions, score };
}

/**
 * The thin spots of the graph, worst first: per project, employer, client
 * and skill, the facets nobody answered, inferences nobody confirmed, a
 * missing number and a missing version timeline. A skill only appears when
 * some project, role or employer uses it (a bare skill name is not worth an
 * interview).
 */
export function buildGapMap(opts: DbOption & { limit?: number; nodeIds?: number[] } = {}): CareerGapMap {
  const index = indexGraph(opts);
  const used = new Set(listCareerEdges({ relation: "uses_skill" }, opts).map((edge) => edge.toId));
  const nodes = [...index.nodes.values()]
    .filter((node) => (opts.nodeIds ? opts.nodeIds.includes(node.id) : INTERVIEW_FACETS[node.kind] && (node.kind !== "skill" || used.has(node.id))))
    .map((node) => gapsFor(node, index, opts))
    .filter((gaps) => gaps.missingFacets.length || gaps.unconfirmed.length || (!gaps.hasMetric && gaps.kind !== "skill") || gaps.noVersions)
    .sort((a, b) => b.score - a.score || a.nodeId - b.nodeId);
  return {
    nodes: nodes.slice(0, opts.limit ?? nodes.length),
    totals: {
      nodes: nodes.length,
      missingFacets: nodes.reduce((sum, gaps) => sum + gaps.missingFacets.length, 0),
      unconfirmed: nodes.reduce((sum, gaps) => sum + gaps.unconfirmed.length, 0),
      withoutMetric: nodes.filter((gaps) => !gaps.hasMetric && gaps.kind !== "skill").length,
    },
  };
}

// ---------------------------------------------------------------- topics

export interface InterviewTopicSuggestion {
  /** Pass to start_career_interview / switch_career_interview_topic as `suggestionKey`. */
  key: string;
  kind: "blocker" | "gap" | "resume";
  title: string;
  focusNodeIds: number[];
  reason: string;
  priority: "high" | "medium" | "low";
  /** For a paused interview on the same topic: resume it instead of starting over. */
  sessionId?: number;
  /** For a draft blocker: the draft and its flagged sentence. */
  blocker?: { gigKey: string; sentence: string; reason: string; requirement: string | null };
}

const NOT_A_REQUIREMENT = new Set(
  "i i'm i've i'd me my we our no not never without lack lacks lacking little limited minimal have has had do does did don't haven't hasn't didn't experience experienced background expertise knowledge exposure hands-on direct prior professional any much worked work used use built shipped deployed familiar with in on of the a an and or but yet so to for years year".split(" "),
);

/** The thing a flagged sentence says the applicant lacks: its capitalized or technical words ("LangGraph", "Spring Boot", "C#"). Null when nothing stands out. */
export function requirementHint(sentence: string): string | null {
  const words = sentence.replace(/[,;:!?()"]/g, " ").split(/\s+/).filter(Boolean);
  const picked: string[] = [];
  let run: string[] = [];
  const flush = () => {
    if (run.length) picked.push(run.join(" "));
    run = [];
  };
  words.forEach((raw, i) => {
    const word = raw.replace(/\.$/, "");
    const technical = /[A-Z]/.test(word.slice(i === 0 ? 1 : 0)) || /[\d#+.]/.test(word);
    if (technical && !NOT_A_REQUIREMENT.has(word.toLowerCase())) run.push(word);
    else flush();
  });
  flush();
  return picked.length ? picked.join(", ") : null;
}

function blockerSuggestions(opts: DbOption): InterviewTopicSuggestion[] {
  const out = new Map<string, InterviewTopicSuggestion>();
  for (const draft of listDrafts({}, opts)) {
    if (draft.status !== "draft" && draft.status !== "approved") continue;
    for (const warning of draft.content.grounding?.warnings ?? []) {
      if (!UNVERIFIED_CLAIM_REASONS.has(warning.reason)) continue;
      const requirement = warning.reason === "unverified-negative" ? requirementHint(warning.sentence) : null;
      const topicText = requirement ?? warning.sentence;
      const key = `blocker:${topicText.toLowerCase().replace(/\s+/g, " ").slice(0, 80)}`;
      if (out.has(key)) continue;
      const focus = searchCareerGraph(topicText, { ...opts, limit: 3 })
        .filter((hit) => hit.matchedIn.includes("name") && INTERVIEW_FACETS[hit.node.kind])
        .map((hit) => hit.node.id);
      out.set(key, {
        key,
        kind: "blocker",
        title: requirement ? `Your experience with ${requirement}` : `Back up: "${warning.sentence.slice(0, 100)}"`,
        focusNodeIds: focus,
        reason:
          warning.reason === "unverified-negative"
            ? `A draft (${draft.gigKey}) says you lack this, and nothing you confirmed says so. The graph has nothing either way: tell it what you have.`
            : `A draft (${draft.gigKey}) makes this claim with no source in the graph.`,
        priority: "high",
        blocker: { gigKey: draft.gigKey, sentence: warning.sentence, reason: warning.reason, requirement },
      });
    }
  }
  return [...out.values()];
}

/**
 * Prioritized next topics: paused interviews first (pick up where you left
 * off), then draft sentences the grounding review flagged as unbacked, then
 * the graph's thinnest nodes. Nodes an open interview already covers are
 * left out of the gap topics.
 */
export function suggestInterviewTopics(opts: DbOption & { limit?: number } = {}): InterviewTopicSuggestion[] {
  const open = listInterviewSessions({}, opts).filter((session) => session.status !== "completed");
  const covered = new Set(open.flatMap((session) => session.focusNodeIds));
  const resume: InterviewTopicSuggestion[] = open
    .filter((session) => session.status === "paused")
    .map((session) => ({
      key: `resume:${session.id}`,
      kind: "resume",
      title: `Resume: ${session.topic}`,
      focusNodeIds: session.focusNodeIds,
      reason: "Paused interview with questions left.",
      priority: "medium",
      sessionId: session.id,
    }));
  const gaps: InterviewTopicSuggestion[] = buildGapMap(opts)
    .nodes.filter((gaps) => !covered.has(gaps.nodeId))
    .map((gaps) => {
      const parts = [
        gaps.unconfirmed.length ? `${gaps.unconfirmed.length} unconfirmed inference(s)` : "",
        !gaps.hasMetric && gaps.kind !== "skill" ? "no numbers yet" : "",
        gaps.noVersions ? "no version timeline" : "",
        gaps.missingFacets.length ? `unanswered: ${gaps.missingFacets.join(", ")}` : "",
      ].filter(Boolean);
      return {
        key: `node:${gaps.nodeId}`,
        kind: "gap" as const,
        title: `Deep dive: ${gaps.name} (${gaps.kind})`,
        focusNodeIds: [gaps.nodeId],
        reason: parts.join("; "),
        priority: gaps.score >= 16 ? ("high" as const) : gaps.score >= 8 ? ("medium" as const) : ("low" as const),
      };
    });
  const order = { high: 0, medium: 1, low: 2 };
  const blockers = blockerSuggestions(opts);
  return [...resume, ...blockers, ...gaps.sort((a, b) => order[a.priority] - order[b.priority])].slice(0, opts.limit ?? 10);
}

// ---------------------------------------------------------------- questions

export interface InterviewQuestion {
  /** The node the answer will be saved on. Null for a requirement no node holds yet (a draft blocker): name one with `nodeId` or `attachTo` when answering. */
  nodeId: number | null;
  nodeName: string | null;
  facet: CareerFacet | null;
  probe: InterviewProbe;
  text: string;
  /** Adaptive interviews: the key of the chapter the question belongs to. */
  chapter?: string | null;
  /** A conflict (`probe: "ambiguity"`): the readings on file to choose between. The owner may pick one or correct both. */
  choices?: string[];
}

const CHOICE = /\b(chose|choose|chosen|picked|pick|went with|opted|decided|switched|migrated|moved (from|to|off)|replaced|instead of|rather than|adopted|standardi[sz]ed on)\b/i;
const WHY = /\b(because|since|so that|so we|due to|trade-?offs?|in order to|the reason|which meant|to avoid|cheaper|faster|simpler|safer|needed|couldn't|could not|wasn't|was not)\b/i;
const MIGRATION = /\b(migrat\w*|replac\w*|switch\w*|moved (from|off)|rewr(o|i)te\w*|ported|instead of|rather than)\b/i;
const FAILURE = /\b(outage|incident|fail\w*|broke|broken|bug\w*|downtime|rollback|post-?mortem|on-?call|degrad\w*|bottleneck\w*|hot ?spot|limit\w*|throttl\w*|backlog)\b/i;

const METRIC_PROBE: Partial<Record<CareerFacet, (n: string) => string>> = {
  outcomes: (n) => `Can you put a number on that for ${n}? Before and after, a percentage, money, latency, users: even a rough range is useful.`,
  scale: (n) => `Roughly how big did ${n} get? Users, requests per second, data volume, team size, uptime.`,
  role: (n) => `How big was what you owned on ${n}? People led, services, budget, or share of the codebase.`,
  architecture: (n) => `What load was that architecture of ${n} built for? Requests, data volume, number of services or regions.`,
  decisions: (n) => `What did that decision on ${n} change, measurably? Cost, speed, incidents, delivery time.`,
};

/**
 * Picks a follow-up on the facet just answered, or null to move on. Each
 * probe is asked once per facet; at most `maxFollowUps` follow-ups (two,
 * unless an adaptive interview's depth paces it otherwise).
 */
export function chooseFollowUp(
  node: { name: string },
  facet: CareerFacet,
  answer: string,
  asked: ReadonlySet<InterviewProbe>,
  maxFollowUps = 2,
): { probe: InterviewProbe; text: string } | null {
  if (asked.size - (asked.has("gap") ? 1 : 0) - (asked.has("confirm") ? 1 : 0) >= maxFollowUps) return null;
  if (facet === "dates" || facet === "links" || facet === "summary") return null;
  const n = node.name;
  if (!asked.has("metric") && METRIC_PROBE[facet] && !hasMetric(answer)) return { probe: "metric", text: METRIC_PROBE[facet]!(n) };
  if (!asked.has("why") && CHOICE.test(answer) && !WHY.test(answer)) {
    return { probe: "why", text: `Why that choice on ${n}? What problem made it the right call at the time, and what did it cost you?` };
  }
  if (!asked.has("comparison") && (MIGRATION.test(answer) || facet === "decisions" || (facet === "stack" && CHOICE.test(answer)))) {
    return { probe: "comparison", text: `What did you weigh it against on ${n}, and with the same constraints, what would you choose today?` };
  }
  if (!asked.has("failure") && (facet === "architecture" || facet === "scale") && !FAILURE.test(answer)) {
    return { probe: "failure", text: `What broke or bottlenecked on ${n} as it grew, and how did you handle it?` };
  }
  return null;
}

function linkedNames(node: CareerNode, relation: CareerEdgeRelation, opts: DbOption, onlyUnconfirmed = false): string[] {
  return listCareerEdges({ nodeId: node.id, relation }, opts)
    .filter((edge) => edge.fromId === node.id)
    .filter((edge) => {
      if (!onlyUnconfirmed) return true;
      const items = listAllEvidenceFor(`edge:${edge.id}`, opts);
      return items.length > 0 && !items.some((item) => item.ownerConfirmed);
    })
    .map((edge) => getCareerNode(edge.toId, opts)?.name ?? "?");
}

function listAllEvidenceFor(target: string, opts: DbOption): CareerEvidence[] {
  return listAllCareerEvidence(opts).filter((item) => item.target === target);
}

/** The first question on a facet, grounded in what the graph already holds so the owner confirms instead of retyping. */
export function gapQuestion(node: CareerNode, facet: CareerFacet, opts: DbOption = {}): { probe: InterviewProbe; text: string } {
  if (node.kind === "skill") return { probe: "gap", text: (SKILL_QUESTIONS[facet] ?? QUESTIONS[facet])(node) };
  if (facet === "summary" && node.summary) {
    return { probe: "confirm", text: `From your documents I have ${node.name} as: "${node.summary.slice(0, 240)}". Is that right? Correct it or add who it was for.` };
  }
  if (facet === "stack") {
    const skills = linkedNames(node, "uses_skill", opts, true);
    if (skills.length) {
      return {
        probe: "confirm",
        text: `Your sources show ${node.name} using ${skills.slice(0, 8).join(", ")}. Is that the stack you'd stand behind? Which versions, and what did you pick each over?`,
      };
    }
    const confirmed = linkedNames(node, "uses_skill", opts);
    if (confirmed.length) {
      return { probe: "gap", text: `You've confirmed ${confirmed.slice(0, 8).join(", ")} on ${node.name}. Anything else in that stack, and which versions?` };
    }
  }
  if (facet === "links") {
    const links = linkedNames(node, "deployed_as", opts, true);
    if (links.length) return { probe: "confirm", text: `I found ${links.slice(0, 5).join(", ")} for ${node.name}. Are those yours and still live? Any others (stores, marketplaces, write-ups)?` };
    const confirmed = linkedNames(node, "deployed_as", opts);
    if (confirmed.length) return { probe: "gap", text: `You've confirmed ${confirmed.slice(0, 5).join(", ")} for ${node.name}. Any other links (stores, marketplaces, write-ups)?` };
  }
  if (facet === "domain") {
    const proposal = proposeCrossKnowledge({ ...opts, nodeId: node.id })[0];
    if (proposal) {
      return {
        probe: "confirm",
        text: `${node.name} mentions ${proposal.signals.join(", ")}, which points to ${proposal.domain}. Was the work in ${proposal.domain}, or does it transfer to it? Why?`,
      };
    }
  }
  return { probe: "gap", text: QUESTIONS[facet](node) };
}

/** Evidence of a fact an interview staged (`interview:<session>:turn:<turn>:p<proposal>`), not an answer disputing a source. */
const isProposalSource = (source: string) => /^interview:\d+:turn:\d+:p\d+$/.test(source);

/** When the owner last answered (or skipped) a source-vs-answer conflict on the node, in any interview (null if never). */
function conflictAnsweredAt(nodeId: number, opts: DbOption): string | null {
  let latest: string | null = null;
  for (const session of listInterviewSessions({}, opts)) {
    const turns = listInterviewTurns(session.id, opts);
    turns.forEach((turn, i) => {
      const asked = turns[i - 1];
      const answered = turn.role === "owner" && !turn.retractedAt && (turn.mutations.length > 0 || turn.text === "(skip)");
      if (answered && asked?.role === "interviewer" && asked.probe === "ambiguity" && asked.nodeId === nodeId && asked.facet === null) {
        if (!latest || turn.createdAt > latest) latest = turn.createdAt;
      }
    });
  }
  return latest;
}

/**
 * A conflict on the node (its sources disagree), asked as a choice; null
 * when nothing conflicts or the owner settled it. Dates are settled by the
 * `dates` facet; a source-vs-answer conflict by an answer to it given after
 * the doubting answer was recorded, so a new doubt is asked again.
 */
function conflictQuestion(node: CareerNode, opts: DbOption): ReturnType<typeof conflictProbe> {
  const items = listAllEvidenceFor(`node:${node.id}`, opts).filter((item) => !isProposalSource(item.source));
  const evidence = items.map((item) => ({
    target: item.target,
    sourceKind: item.sourceKind,
    passage: item.passage,
    ownerConfirmed: item.ownerConfirmed,
    stance: item.stance,
  }));
  const facets = listCareerFacets(node.id, opts).map((facet) => ({ nodeId: facet.nodeId, facet: facet.facet, status: facet.status, value: facet.value }));
  const conflict = conflictProbe(node, evidence, facets);
  if (conflict?.facet !== null) return conflict;
  const answeredAt = conflictAnsweredAt(node.id, opts);
  const doubtedAt = items.filter((item) => item.stance === "denies" || item.stance === "unclear").map((item) => item.createdAt).sort().at(-1) ?? "";
  return answeredAt && answeredAt >= doubtedAt ? null : conflict;
}

const normalized = (text: string) => text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();

/**
 * The owner confirmed the summary the node carries now: the node is
 * owner-confirmed and the owner's own words hold that summary. A summary a
 * later crawl replaced is asked again.
 */
function summaryConfirmed(node: CareerNode, opts: DbOption): boolean {
  if (!node.summary || node.confirmationState !== "owner_confirmed") return false;
  const summary = normalized(node.summary);
  return Boolean(summary) && listAllEvidenceFor(`node:${node.id}`, opts).some((item) => item.ownerConfirmed && normalized(item.passage).includes(summary));
}

/**
 * The next question among the session's focus nodes: first a conflict on a
 * node (asked as a choice), then its unanswered facets in interview order.
 * A summary the owner already confirmed is not asked again, and neither is
 * a facet already asked this session (so "keep going" moves on).
 */
function nextGapQuestion(session: InterviewSession, opts: DbOption): InterviewQuestion | null {
  const turns = listInterviewTurns(session.id, opts);
  const asked = askedKeys(turns);
  const askedFacets = new Set(turns.filter((turn) => turn.role === "interviewer" && !turn.retractedAt && turn.facet).map((turn) => `${turn.nodeId}:${turn.facet}`));
  for (const id of session.focusNodeIds) {
    const node = getCareerNode(id, opts);
    if (!node) continue;
    const conflict = conflictQuestion(node, opts);
    if (conflict && !asked.has(probeKey(node.id, "ambiguity", conflict.facet))) {
      return { nodeId: node.id, nodeName: node.name, facet: conflict.facet, probe: "ambiguity", text: conflict.text, choices: conflict.choices };
    }
    const done = new Set(listCareerFacets(node.id, opts).map((facet) => facet.facet));
    for (const facet of INTERVIEW_FACETS[node.kind] ?? []) {
      if (done.has(facet) || askedFacets.has(`${node.id}:${facet}`)) continue;
      if (facet === "summary" && summaryConfirmed(node, opts)) continue;
      const question = gapQuestion(node, facet, opts);
      return { nodeId: node.id, nodeName: node.name, facet, ...question };
    }
  }
  return null;
}

// ---------------------------------------------------------------- adaptive chapters (PANT-2179)

/** The current graph as the adaptive planner (src/lib/experience-graph/interviewer.ts) reads it. */
export function buildGraphSnapshot(opts: DbOption = {}): GraphSnapshot {
  const nodes = listCareerNodes({ current: true }, opts);
  const ids = new Set(nodes.map((node) => node.id));
  return {
    nodes: nodes.map((node) => ({
      id: node.id,
      kind: node.kind,
      name: node.name,
      summary: node.summary,
      attributes: node.attributes as Record<string, unknown>,
      validFrom: node.validFrom,
      validTo: node.validTo,
      confirmationState: node.confirmationState,
      fluencyTier: node.fluencyTier,
      lastPracticedAt: node.lastPracticedAt,
    })),
    edges: listCareerEdges({ current: true }, opts)
      .filter((edge) => ids.has(edge.fromId) && ids.has(edge.toId))
      .map((edge) => ({ id: edge.id, fromId: edge.fromId, toId: edge.toId, relation: edge.relation, confirmationState: edge.confirmationState })),
    evidence: listAllCareerEvidence(opts).map((item) => ({
      target: item.target,
      sourceKind: item.sourceKind,
      passage: item.passage,
      ownerConfirmed: item.ownerConfirmed,
      stance: item.stance,
      proposal: isProposalSource(item.source),
    })),
    facets: nodes.flatMap((node) => listCareerFacets(node.id, opts).map((facet) => ({ nodeId: facet.nodeId, facet: facet.facet, status: facet.status, value: facet.value }))),
  };
}

/** Where an adaptive interview stands: the chapter being asked and how much of its budget is spent. */
export interface InterviewChapterProgress {
  key: string;
  title: string;
  /** 1-based. */
  index: number;
  total: number;
  asked: number;
  budget: number;
  /** The node kind an answer to a question with no node usually names: what `attachTo` defaults to. */
  attachKind: CareerNodeKind | null;
}

function chapterProgress(session: InterviewSession): InterviewChapterProgress | null {
  const chapter = session.chapters[session.chapterIndex];
  if (!chapter) return null;
  return {
    key: chapter.key,
    title: chapter.title,
    index: session.chapterIndex + 1,
    total: session.chapters.length,
    asked: chapter.asked,
    budget: chapter.budget,
    attachKind: chapter.attachKind ?? null,
  };
}

/** Probe keys (probeKey()) of every question asked this session that is not taken back. */
function askedKeys(turns: InterviewTurn[]): Set<string> {
  return new Set(
    turns
      .filter((turn) => !turn.retractedAt && turn.role === "interviewer" && turn.nodeId !== null)
      .map((turn) => probeKey(turn.nodeId!, turn.probe ?? "gap", turn.facet)),
  );
}

/**
 * The next question of an adaptive interview: the best-ranked gap probe of
 * the current chapter, or its open prompt when the graph holds nothing for
 * it yet. A chapter ends when its budget is spent or nothing is left to ask
 * in it; the next pending one opens with its intro. Saves the progress.
 */
function nextAdaptiveQuestion(session: InterviewSession, opts: DbOption): InterviewQuestion | null {
  const profile = session.depthProfile ?? "mid_career";
  const turns = listInterviewTurns(session.id, opts).filter((turn) => !turn.retractedAt);
  const asked = askedKeys(turns);
  const snapshot = buildGraphSnapshot(opts);
  const chapters = session.chapters.map((chapter) => ({ ...chapter, nodeIds: [...chapter.nodeIds] }));
  let index = session.chapterIndex;
  let question: InterviewQuestion | null = null;
  for (; index < chapters.length; index++) {
    const chapter = chapters[index]!;
    if (chapter.status !== "pending") continue;
    if (chapter.asked < chapter.budget) {
      const opened = turns.some((turn) => turn.role === "interviewer" && turn.chapter === chapter.key);
      if (chapter.nodeIds.length) {
        const best = rankGapProbes(snapshot, { profile, nodeIds: chapter.nodeIds, facets: chapter.facets, asked, leadProbe: chapter.leadProbe })[0];
        if (best) {
          question = { nodeId: best.nodeId, nodeName: best.nodeName, facet: best.facet, probe: best.probe, text: best.text, chapter: chapter.key };
          if (best.choices) question.choices = best.choices;
        }
      } else if (chapter.openPrompt && !opened) {
        question = { nodeId: null, nodeName: null, facet: null, probe: "chapter", text: chapter.openPrompt, chapter: chapter.key };
      }
      if (question) {
        if (!opened) question.text = `${chapter.intro} ${question.text}`;
        chapter.asked++;
        break;
      }
    }
    chapter.status = "done";
  }
  setInterviewProgress(session.id, { chapters, chapterIndex: index }, opts);
  return question;
}

/** The next question of any session: the adaptive chapters when it has them, else the next unanswered facet of its focus. */
function nextQuestion(session: InterviewSession, opts: DbOption): InterviewQuestion | null {
  return session.chapters.length ? nextAdaptiveQuestion(session, opts) : nextGapQuestion(session, opts);
}

// ---------------------------------------------------------------- briefs

export interface InterviewBrief {
  /** A short grounded summary, ready to show the owner. */
  text: string;
  nodes: Array<{
    nodeId: number;
    kind: CareerNodeKind;
    name: string;
    summary: string | null;
    sources: Record<string, number>;
    linked: string[];
    answered: CareerFacet[];
    gaps: { missingFacets: CareerFacet[]; unconfirmed: string[]; hasMetric: boolean; noVersions: boolean };
  }>;
}

function sourceLine(sources: Record<string, number>): string {
  const labels: Record<string, string> = { document: "document passage", linkedin: "LinkedIn passage", site: "site passage", repo: "repo fact", answer: "saved answer", owner: "statement from you" };
  const parts = Object.entries(sources).map(([kind, n]) => `${n} ${labels[kind] ?? kind}${n === 1 ? "" : "s"}`);
  return parts.length ? parts.join(", ") : "nothing yet";
}

/** What the graph already knows about the focus nodes, and where it is thin. */
export function buildInterviewBrief(focusNodeIds: number[], opts: DbOption = {}): InterviewBrief {
  const index = indexGraph(opts);
  const nodes: InterviewBrief["nodes"] = [];
  const lines: string[] = [];
  for (const id of focusNodeIds) {
    const node = index.nodes.get(id);
    if (!node) continue;
    const gaps = gapsFor(node, index, opts);
    const linked = (index.edgesByNode.get(id) ?? []).map(
      (edge) => `${edge.relation} ${index.nodes.get(edge.fromId === id ? edge.toId : edge.fromId)?.name ?? "?"}`,
    );
    const answered = listCareerFacets(id, opts).filter((facet) => facet.status === "answered").map((facet) => facet.facet);
    nodes.push({
      nodeId: id,
      kind: node.kind,
      name: node.name,
      summary: node.summary,
      sources: gaps.sources,
      linked,
      answered,
      gaps: { missingFacets: gaps.missingFacets, unconfirmed: gaps.unconfirmed, hasMetric: gaps.hasMetric, noVersions: gaps.noVersions },
    });
    lines.push(`${node.name} (${node.kind}): ${node.summary ? `${node.summary.slice(0, 200)} ` : ""}[${sourceLine(gaps.sources)}]`);
    if (linked.length) lines.push(`  Known links: ${linked.slice(0, 10).join("; ")}${linked.length > 10 ? ` (+${linked.length - 10} more)` : ""}`);
    if (answered.length) lines.push(`  Already answered: ${answered.join(", ")}`);
    const thin = [
      gaps.unconfirmed.length ? `unconfirmed: ${gaps.unconfirmed.slice(0, 6).join("; ")}` : "",
      !gaps.hasMetric && node.kind !== "skill" ? "no numbers" : "",
      gaps.noVersions ? "no version timeline" : "",
      gaps.missingFacets.length ? `not yet covered: ${gaps.missingFacets.join(", ")}` : "",
    ].filter(Boolean);
    lines.push(`  Thin spots: ${thin.length ? thin.join("; ") : "none"}`);
  }
  return { text: lines.join("\n"), nodes };
}

// ---------------------------------------------------------------- sessions

export interface InterviewState {
  session: InterviewSession;
  brief?: InterviewBrief;
  /** The question waiting for the owner, or null when the topic's thin spots are covered. */
  question: InterviewQuestion | null;
  /** When the topic is covered: what to talk about next. */
  suggestions?: InterviewTopicSuggestion[];
  /** Adaptive interviews: the career depth found, and why. */
  depth?: CareerDepth;
  /** Adaptive interviews: the chapter being asked. */
  chapter?: InterviewChapterProgress | null;
  /** Extracted facts still waiting for the owner's confirmation. */
  pendingProposals?: InterviewProposal[];
}

export interface StartInterviewInput {
  /** Free text: a project, employer, skill or a requirement ("Kafka", "the billing rewrite"). */
  topic?: string;
  nodeId?: number;
  /** A key from suggestInterviewTopics(). */
  suggestionKey?: string;
  origin?: InterviewOrigin;
  /**
   * Run the adaptive whole-career interview, its chapters planned for this
   * career depth; `auto` detects the depth from the graph's dated roles.
   * Not combined with `nodeId` or `suggestionKey`.
   */
  depthProfile?: "auto" | CareerDepthProfile;
  /** How the owner will answer; set from the answers when not given. */
  modality?: InterviewModality;
  /** `staged` (default): extracted facts wait for the owner's confirmation. `immediate`: saved owner-confirmed at once. */
  confirmation?: InterviewConfirmation;
}

function resolveTopic(input: StartInterviewInput, opts: DbOption): { topic: string; focus: number[]; reason: string | null; blocker?: InterviewTopicSuggestion["blocker"]; resume?: number } {
  if (input.nodeId !== undefined) {
    const node = getCareerNode(input.nodeId, opts);
    if (!node) throw new Error(`No career node with id ${input.nodeId}`);
    return { topic: `${node.name} (${node.kind})`, focus: [node.id], reason: input.topic?.trim() || null };
  }
  if (input.suggestionKey) {
    const suggestion = suggestInterviewTopics({ ...opts, limit: 500 }).find((item) => item.key === input.suggestionKey);
    if (!suggestion) throw new Error(`No current topic suggestion ${input.suggestionKey}: call suggest_interview_topics again`);
    return { topic: suggestion.title, focus: suggestion.focusNodeIds, reason: suggestion.reason, blocker: suggestion.blocker, resume: suggestion.sessionId };
  }
  const topic = input.topic?.trim();
  if (topic) {
    const hits = searchCareerGraph(topic, { ...opts, limit: 5 }).filter((hit) => INTERVIEW_FACETS[hit.node.kind]);
    const named = hits.filter((hit) => hit.matchedIn.includes("name"));
    const focus = (named.length ? named : hits).slice(0, 3).map((hit) => hit.node.id);
    return { topic, focus, reason: focus.length ? null : "Nothing in the graph matches this topic yet." };
  }
  const top = suggestInterviewTopics({ ...opts, limit: 1 })[0];
  if (!top) throw new Error("Nothing to interview about: the graph is empty or every thin spot is covered. Run ingest_career_graph first, or give a topic.");
  return { topic: top.title, focus: top.focusNodeIds, reason: top.reason, blocker: top.blocker, resume: top.sessionId };
}

function postQuestion(session: InterviewSession, question: InterviewQuestion | null, opts: DbOption): void {
  if (!question) return;
  addInterviewTurn(
    { sessionId: session.id, role: "interviewer", text: question.text, nodeId: question.nodeId, facet: question.facet, probe: question.probe, chapter: question.chapter ?? null },
    opts,
  );
}

function requirementQuestion(topic: string, blocker?: InterviewTopicSuggestion["blocker"]): InterviewQuestion {
  const subject = blocker?.requirement ?? topic;
  const text = blocker
    ? `A draft says "${blocker.sentence}" but nothing you've confirmed says that. What have you actually done with ${subject}, or the closest thing to it? Name the project or role it was in.`
    : `The graph has nothing on ${subject} yet. Where have you worked with it? Name the project, role or employer, and what you did.`;
  return { nodeId: null, nodeName: null, facet: null, probe: "gap", text };
}

/**
 * Opens a live interview on a topic (a node, a free-text topic, a suggestion
 * key, or the top suggestion), pausing the active one. Resuming a paused
 * interview is what a "resume" suggestion does. Returns the grounded brief
 * and the first question.
 */
export function startCareerInterview(input: StartInterviewInput = {}, opts: DbOption = {}): InterviewState {
  const db = opts.db ?? getDb();
  const write = { ...opts, db };
  if (input.depthProfile) {
    if (input.nodeId !== undefined || input.suggestionKey) throw new Error("depthProfile runs the whole-career interview: drop nodeId and suggestionKey");
    return startAdaptiveInterview(input, write);
  }
  const resolved = resolveTopic(input, write);
  if (resolved.resume !== undefined) return resumeCareerInterview(resolved.resume, write);
  return withTransaction(db, () => {
    const session = createInterviewSession(
      { topic: resolved.topic, focusNodeIds: resolved.focus, origin: input.origin ?? "owner", reason: resolved.reason, modality: input.modality, confirmation: input.confirmation },
      write,
    );
    const brief = buildInterviewBrief(session.focusNodeIds, write);
    const question = session.focusNodeIds.length && !resolved.blocker ? nextGapQuestion(session, write) : requirementQuestion(resolved.topic, resolved.blocker);
    postQuestion(session, question, write);
    return { session: getInterviewSession(session.id, write)!, brief, question, suggestions: question ? undefined : suggestInterviewTopics({ ...write, limit: 5 }) };
  });
}

/**
 * The adaptive whole-career interview: places the owner by career depth
 * (or takes the one given), plans the chapters for it and asks the first
 * chapter's best question.
 */
function startAdaptiveInterview(input: StartInterviewInput, write: DbOption & { db: NonNullable<DbOption["db"]> }): InterviewState {
  const snapshot = buildGraphSnapshot(write);
  const detected = detectCareerDepth(snapshot);
  const profile = input.depthProfile === "auto" || !input.depthProfile ? detected.profile : input.depthProfile;
  const depth: CareerDepth =
    profile === detected.profile ? detected : { ...detected, profile, signals: [...detected.signals, `Depth set to ${profile} (the graph reads as ${detected.profile}).`] };
  const chapters = planChapters(snapshot, profile);
  return withTransaction(write.db, () => {
    const session = createInterviewSession(
      {
        topic: input.topic?.trim() || `Career interview (${profile.replace(/_/g, " ")})`,
        focusNodeIds: chapters.flatMap((chapter) => chapter.nodeIds),
        origin: input.origin ?? "owner",
        reason: depth.signals.join(" "),
        depthProfile: profile,
        chapters,
        modality: input.modality,
        confirmation: input.confirmation,
      },
      write,
    );
    const question = nextAdaptiveQuestion(session, write);
    postQuestion(session, question, write);
    const current = getInterviewSession(session.id, write)!;
    return {
      session: current,
      depth,
      brief: buildInterviewBrief(current.chapters[current.chapterIndex]?.nodeIds ?? [], write),
      question,
      chapter: chapterProgress(current),
      suggestions: question ? undefined : suggestInterviewTopics({ ...write, limit: 5 }),
    };
  });
}

/** The question last asked and not yet answered, if any. */
function pendingQuestion(turns: InterviewTurn[]): InterviewTurn | null {
  const live = turns.filter((turn) => !turn.retractedAt);
  const last = live[live.length - 1];
  return last?.role === "interviewer" ? last : null;
}

function toQuestion(turn: InterviewTurn, opts: DbOption): InterviewQuestion {
  const node = turn.nodeId ? getCareerNode(turn.nodeId, opts) : null;
  const question: InterviewQuestion = { nodeId: turn.nodeId, nodeName: node?.name ?? null, facet: turn.facet, probe: turn.probe ?? "gap", text: turn.text, chapter: turn.chapter };
  // A conflict asked again (on resume) offers the same choices.
  const choices = node && turn.probe === "ambiguity" ? conflictQuestion(node, opts)?.choices : undefined;
  if (choices) question.choices = choices;
  return question;
}

/** Makes a paused interview the active one (pausing any other) and returns its brief and the question it was waiting on. */
export function resumeCareerInterview(sessionId: number, opts: DbOption = {}): InterviewState {
  const db = opts.db ?? getDb();
  const write = { ...opts, db };
  return withTransaction(db, () => {
    const session = setInterviewSessionStatus(sessionId, "active", write);
    const pending = pendingQuestion(listInterviewTurns(sessionId, write));
    const question = pending ? toQuestion(pending, write) : nextQuestion(session, write);
    if (!pending) postQuestion(session, question, write);
    const current = getInterviewSession(sessionId, write)!;
    const briefIds = current.chapters.length ? current.chapters[current.chapterIndex]?.nodeIds ?? [] : current.focusNodeIds;
    return {
      session: current,
      brief: buildInterviewBrief(briefIds, write),
      question,
      chapter: current.chapters.length ? chapterProgress(current) : undefined,
      pendingProposals: listInterviewProposals(sessionId, { status: "proposed" }, write),
      suggestions: question ? undefined : suggestInterviewTopics({ ...write, limit: 5 }),
    };
  });
}

/** Pauses an interview (the active one when no id is given). Its pending question waits for resume. */
export function pauseCareerInterview(sessionId?: number, opts: DbOption = {}): InterviewSession {
  const id = sessionId ?? getActiveInterviewSession(opts)?.id;
  if (id === undefined) throw new Error("No active interview to pause");
  const session = getInterviewSession(id, opts);
  if (session?.status === "completed") throw new Error(`Interview ${id} is completed`);
  return setInterviewSessionStatus(id, "paused", opts);
}

export interface SwitchInterviewInput extends StartInterviewInput {
  /** Resume this paused interview. */
  resumeSessionId?: number;
  /** Only pause the active interview; start nothing. */
  pauseOnly?: boolean;
}

/** Pauses the active interview, then resumes another or starts one on a new topic. */
export function switchCareerInterviewTopic(input: SwitchInterviewInput, opts: DbOption = {}): InterviewState & { paused: InterviewSession | null } {
  const active = getActiveInterviewSession(opts);
  const paused = active ? setInterviewSessionStatus(active.id, "paused", opts) : null;
  if (input.pauseOnly) {
    if (!paused) throw new Error("No active interview to pause");
    return { paused, session: paused, question: null, suggestions: suggestInterviewTopics({ ...opts, limit: 5 }) };
  }
  if (input.resumeSessionId !== undefined) return { paused, ...resumeCareerInterview(input.resumeSessionId, opts) };
  if (input.topic === undefined && input.nodeId === undefined && input.suggestionKey === undefined) {
    throw new Error("Give resumeSessionId, topic, nodeId or suggestionKey (or pauseOnly)");
  }
  return { paused, ...startCareerInterview(input, opts) };
}

// ---------------------------------------------------------------- turns

/**
 * Structured parts the agent read out of the owner's answer; pass only what
 * the owner said. In a `staged` session each one becomes a proposal the
 * owner confirms or rejects; in an `immediate` one it is saved
 * owner-confirmed at once.
 */
export interface InterviewExtraction extends AnswerParts {
  /** The node's corrected one-line summary, when the owner corrected or restated it. */
  summary?: string;
  /** Other facts the owner stated about the node, one statement each, kept as evidence. */
  claims?: string[];
  /** Other projects, employers, clients the answer names, linked to the node (`part_of` from a project to an employer or client, else `related_to`). */
  related?: Array<{ kind: CareerNodeKind; name: string; summary?: string }>;
  /** When the owner last used this skill (a freshness confirmation), ISO date or year-month. */
  lastPracticedAt?: string;
  /** How fluent the owner says they still are in this skill. */
  fluencyTier?: FluencyTier;
}

export interface ContinueInterviewInput {
  sessionId: number;
  /** The owner's answer, in their words. */
  answer?: string;
  /**
   * The answer as a voice transcript (push-to-talk, or a pasted or uploaded
   * memo, plain text or WebVTT/SRT): fillers and stutters are dropped, and a
   * spoken "keep going", "skip this chapter" or "wrap up" is read as a
   * control. Not combined with `answer`.
   */
  transcript?: string;
  /** Steer the interview: `keep_going` (next question), `skip_chapter` (adaptive: leave this chapter), `wrap_up` (save the answer, then complete). */
  control?: InterviewControl;
  /** The facet does not apply (or, on a follow-up, move on). Never read as a no. */
  skip?: boolean;
  /** Stop digging on this facet: no follow-up, go to the next gap. */
  moveOn?: boolean;
  /** Save this answer on another node (the owner talked about something else); it joins the session's focus. */
  nodeId?: number;
  /** For a question with no node yet (a draft blocker, a chapter's opening question): the project, role, employer or client the answer is about. Found or added. */
  attachTo?: { kind: CareerNodeKind; name: string };
  extracted?: InterviewExtraction;
  /** Proposals the owner confirmed (ids, or `all` pending), applied before the answer. */
  confirm?: "all" | number[];
  /** Proposals the owner rejected: what they staged is removed. */
  reject?: number[];
  /** Take back the owner's last turn first (its graph changes and proposals are undone) and re-ask its question; the answer, if any, then answers it. */
  retractLast?: boolean;
  source?: string;
}

/** What a confirm/reject decision did. */
export interface InterviewDecisions {
  confirmed: InterviewProposal[];
  rejected: InterviewProposal[];
  /** Proposals of the session still waiting. */
  pending: InterviewProposal[];
}

export interface InterviewTurnResult {
  session: InterviewSession;
  ownerTurnId: number | null;
  /** One line per graph change, ready to show: "Saved to graph: ...". */
  savedToGraph: string[];
  mutations: InterviewMutation[];
  /** Staged sessions: what this answer proposes, each waiting for the owner's confirm or reject. */
  proposals: InterviewProposal[];
  /** Every proposal of the session still waiting. */
  pendingProposals: InterviewProposal[];
  /** Confirm/reject decisions applied by this call. */
  decided?: InterviewDecisions;
  /** Numbers in the answer that were not saved as outcomes (the agent can confirm and pass them as `extracted.outcomes`). */
  detected: { metricSentences: string[]; links: string[] };
  /** What the retraction undid, when `retractLast` was set. */
  retracted?: string[];
  question: InterviewQuestion | null;
  /** Adaptive interviews: the chapter now being asked. */
  chapter?: InterviewChapterProgress | null;
  /** The control applied, typed or spoken. */
  control?: InterviewControl | null;
  /** Voice answers: how many filler words and stutters were dropped. */
  voice?: { removed: number };
  /** Set when `wrap_up` completed the interview. */
  completed?: CompletedInterview;
  suggestions?: InterviewTopicSuggestion[];
  note?: string;
}

const URL_PATTERN = /https?:\/\/[^\s<>()"'\]]+/gi;
export function extractUrls(text: string): string[] {
  return [...new Set((text.match(URL_PATTERN) ?? []).map((url) => url.replace(/[.,;:!?]+$/, "")))];
}
export function metricSentences(text: string): string[] {
  return text
    .split(/(?<=[.!?])\s+|\n+/)
    .map((sentence) => sentence.trim())
    .filter((sentence) => sentence.length > 3 && hasMetric(sentence));
}

function mutationLine(mutation: InterviewMutation): string | null {
  switch (mutation.type) {
    case "facet":
      return mutation.status === "skipped" ? `${mutation.label} (skipped; won't be asked again)` : mutation.label;
    case "node":
      if (mutation.previousSummary !== undefined) return `${mutation.label} updated`;
      return mutation.created ? `new ${mutation.label}` : null;
    case "edge":
      return `${mutation.created ? "linked" : "confirmed"} ${mutation.label}`;
    case "version":
      return `${mutation.created ? "version" : "confirmed version"} ${mutation.label}`;
    case "evidence":
      return mutation.label;
  }
}

/** How one owner turn writes: the session, the turn, and whether extracted facts are staged as proposals. */
interface TurnContext {
  sessionId: number;
  turnId: number;
  staged: boolean;
  /** A node `attachTo` added for this answer; staged, it becomes a proposal of its own. */
  attached: CareerNode | null;
}

const provenance = (sessionId: number) => `interview:${sessionId}`;

/**
 * The turn's graph writes. The owner's own words (the facet answer and its
 * verbatim evidence) are saved owner-confirmed under evidence source
 * `interview:<session>:turn:<turn>`, so a retraction removes exactly them.
 * What the agent extracted is either saved owner-confirmed too
 * (`immediate`) or staged one proposal per fact (`staged`): its nodes and
 * edges written as `proposed` under source `...:p<proposal>`.
 */
function applyOwnerTurn(
  node: CareerNode,
  facet: CareerFacet | null,
  probe: InterviewProbe,
  input: ContinueInterviewInput,
  answer: string,
  source: string,
  ctx: TurnContext,
  write: DbOption,
): { mutations: InterviewMutation[]; proposals: InterviewProposal[]; detected: InterviewTurnResult["detected"] } {
  const mutations: InterviewMutation[] = [];
  const proposals: InterviewProposal[] = [];
  const detected = { metricSentences: [] as string[], links: [] as string[] };
  const previousFacet = facet ? listCareerFacets(node.id, write).find((item) => item.facet === facet) ?? null : null;

  // Stages one extracted fact: the proposal row first (its id names the evidence source), then its rows.
  const propose = (label: string, stage: (evidence: EvidenceInput) => InterviewMutation[], extra: Partial<InterviewProposalPayload> = {}) => {
    const proposal = addInterviewProposal({ sessionId: ctx.sessionId, turnId: ctx.turnId, label }, write);
    const proposalSource = `${source}:p${proposal.id}`;
    const staged = stage({ sourceKind: "answer", source: proposalSource, passage: `${facet ?? "answer"}: ${answer}`, ownerConfirmed: false, stance: "unclear" });
    const payload: InterviewProposalPayload = { source: proposalSource, mutations: staged, ...extra };
    setInterviewProposalPayload(proposal.id, payload, write);
    proposals.push({ ...proposal, payload });
  };
  const stamp = ctx.staged
    ? { confirmationState: "proposed" as const, evidenceRefs: [provenance(ctx.sessionId)], onlyNew: true }
    : { confirmationState: "owner_confirmed" as const, evidenceRefs: [provenance(ctx.sessionId)] };

  if (ctx.staged && ctx.attached) {
    const attached = ctx.attached;
    propose(`add ${attached.kind} ${attached.name}`, () => [], { attach: attached.id });
  }

  if (input.skip || !answer) {
    if (facet && previousFacet?.status !== "answered") {
      saveCareerFacet({ nodeId: node.id, facet, status: "skipped", source }, write);
      mutations.push({ type: "facet", nodeId: node.id, facet, status: "skipped", previous: previousFacet, label: `${node.name}: ${facet}` });
    }
    return { mutations, proposals, detected };
  }

  const probeTag = probe !== "gap" && probe !== "confirm" && probe !== "chapter" ? ` (${probe})` : "";
  const evidence = { sourceKind: "owner" as const, source, passage: `${facet ?? "answer"}${probeTag}: ${answer}`, ownerConfirmed: true };
  if (facet) {
    const value = previousFacet?.status === "answered" && previousFacet.value && probeTag ? `${previousFacet.value}\n${probe}: ${answer}` : answer;
    saveCareerFacet({ nodeId: node.id, facet, status: "answered", value, source }, write);
    mutations.push({ type: "facet", nodeId: node.id, facet, status: "answered", previous: previousFacet, label: `${node.name}: ${facet}${probeTag} = "${answer.slice(0, 160)}"` });
  }
  addCareerEvidence({ nodeId: node.id }, evidence, write);
  mutations.push({ type: "evidence", target: `node:${node.id}`, label: `your words kept as confirmed evidence on ${node.name}` });
  const extracted = input.extracted ?? {};

  // A confirmation ("yes, that's right") must not replace the crawled summary with its own words:
  // the summary changes when the agent passes the corrected one, or when there was none (then it is the owner's words, saved as they are).
  const corrected = extracted.summary?.trim() ?? "";
  const verbatim = !corrected && facet === "summary" && probe === "gap" && !node.summary ? answer : "";
  if (corrected && corrected !== node.summary && ctx.staged) {
    propose(`${node.name} summary: "${corrected.slice(0, 160)}"`, () => [], { summary: { nodeId: node.id, text: corrected } });
  } else if ((corrected || verbatim) && (corrected || verbatim) !== node.summary) {
    mutations.push({ type: "node", id: node.id, created: false, label: `${node.kind} ${node.name} summary`, previousSummary: node.summary });
    setCareerNodeSummary(node.id, corrected || verbatim, write);
  }

  const links = [...(extracted.links ?? [])];
  for (const url of extractUrls(answer)) if (!links.some((link) => link.url === url)) links.push({ url });
  let outcomes = extracted.outcomes;
  const sentences = metricSentences(answer);
  if (!outcomes?.length && (facet === "outcomes" || facet === "scale" || probe === "metric")) outcomes = sentences;
  else detected.metricSentences = sentences.filter((sentence) => !(outcomes ?? []).includes(sentence));
  detected.links = links.map((link) => link.url);

  const claimOn = (claim: string, ev: EvidenceInput): InterviewMutation[] => {
    addCareerEvidence({ nodeId: node.id }, { ...ev, passage: claim }, write);
    return [{ type: "evidence", target: `node:${node.id}`, label: `claim on ${node.name}: "${claim.slice(0, 160)}"` }];
  };
  const relate = (item: { kind: CareerNodeKind; name: string; summary?: string }, ev: EvidenceInput): InterviewMutation[] => {
    const out: InterviewMutation[] = [];
    const existed = findCareerNode(item.kind, item.name, write);
    const nodeStamp = existed && ctx.staged ? {} : { confirmationState: stamp.confirmationState, evidenceRefs: stamp.evidenceRefs };
    const other = upsertCareerNode({ kind: item.kind, name: item.name, summary: existed ? undefined : item.summary, ...nodeStamp }, write);
    out.push({ type: "node", id: other.id, created: !existed, label: `${other.kind} ${other.name}` });
    const relation: CareerEdgeRelation = node.kind === "project" && (item.kind === "employer" || item.kind === "client") ? "part_of" : "related_to";
    const edgeExisted = findCareerEdge(node.id, other.id, relation, write);
    const edgeStamp = edgeExisted && ctx.staged ? {} : { confirmationState: stamp.confirmationState, evidenceRefs: stamp.evidenceRefs };
    const edge = linkCareerNodes({ fromId: node.id, toId: other.id, relation, ...edgeStamp }, write);
    addCareerEvidence({ edgeId: edge.id }, ev, write);
    out.push({ type: "edge", id: edge.id, created: !edgeExisted, label: `${node.name} ${relation} ${other.name}` });
    return out;
  };
  const claims = (extracted.claims ?? []).map((claim) => claim.trim()).filter(Boolean);
  const related = (extracted.related ?? []).filter(
    (item) => item.name.trim() && !(item.kind === node.kind && item.name.trim().toLowerCase() === node.name.toLowerCase()),
  );
  const update =
    node.kind === "skill" && (extracted.lastPracticedAt || extracted.fluencyTier)
      ? { nodeId: node.id, kind: node.kind, name: node.name, lastPracticedAt: extracted.lastPracticedAt, fluencyTier: extracted.fluencyTier }
      : null;

  if (!ctx.staged) {
    mutations.push(...applyAnswerParts(node, { skills: extracted.skills, domains: extracted.domains, links, outcomes }, evidence, write, stamp).mutations);
    for (const claim of claims) mutations.push(...claimOn(claim, evidence));
    for (const item of related) mutations.push(...relate(item, evidence));
    if (update) upsertCareerNode({ kind: update.kind, name: update.name, lastPracticedAt: update.lastPracticedAt, fluencyTier: update.fluencyTier }, write);
    return { mutations, proposals, detected };
  }

  const part = (parts: AnswerParts) => (ev: EvidenceInput) => applyAnswerParts(node, parts, ev, write, stamp).mutations;
  for (const skill of extracted.skills ?? []) {
    if (skill.name.trim()) propose(`${node.name} uses skill ${skill.name}${skill.version ? ` ${skill.version}` : ""}`, part({ skills: [skill] }));
  }
  for (const domain of extracted.domains ?? []) {
    if (!domain.name.trim()) continue;
    if (domain.transferable && !domain.rationale?.trim()) throw new Error(`A transferable domain (${domain.name}) needs a rationale: why this experience transfers`);
    propose(
      domain.transferable ? `${node.name} transfers to ${domain.name} (${domain.rationale})` : `${node.name} in domain ${domain.name}`,
      part({ domains: [domain] }),
    );
  }
  for (const link of links) {
    if (!/^https?:\/\//i.test(link.url.trim())) throw new Error(`Not a URL: ${link.url}`);
    propose(`${node.name} deployed as ${link.url}`, part({ links: [link] }));
  }
  for (const outcome of outcomes ?? []) if (outcome.trim()) propose(`${node.name} achieved "${outcome.trim().slice(0, 160)}"`, part({ outcomes: [outcome] }));
  for (const claim of claims) propose(`claim on ${node.name}: "${claim.slice(0, 160)}"`, (ev) => claimOn(claim, ev));
  for (const item of related) propose(`${node.name} related to ${item.kind} ${item.name}`, (ev) => relate(item, ev));
  if (update) {
    const parts = [update.lastPracticedAt ? `last used ${update.lastPracticedAt}` : "", update.fluencyTier ? `fluency ${update.fluencyTier}` : ""].filter(Boolean);
    propose(`${node.name}: ${parts.join(", ")}`, () => [], { update });
  }
  return { mutations, proposals, detected };
}

/** Confirms a staged proposal: its nodes and edges become owner_confirmed, its evidence affirmed, a held summary or freshness update applied. */
function confirmProposal(proposal: InterviewProposal, write: DbOption): InterviewProposal {
  const { payload } = proposal;
  const nodeIds = payload.mutations.flatMap((mutation) => (mutation.type === "node" ? [mutation.id] : []));
  if (payload.attach !== undefined) nodeIds.push(payload.attach);
  const edgeIds = payload.mutations.flatMap((mutation) => (mutation.type === "edge" ? [mutation.id] : []));
  confirmCareerRows({ nodeIds, edgeIds }, write);
  confirmCareerEvidenceBySource(payload.source, write);
  if (payload.summary) {
    const node = getCareerNode(payload.summary.nodeId, write);
    if (node) {
      setCareerNodeSummary(node.id, payload.summary.text, write);
      setInterviewProposalPayload(proposal.id, { ...payload, summary: { ...payload.summary, previous: node.summary } }, write);
    }
  }
  if (payload.update) {
    const { kind, name, lastPracticedAt, fluencyTier } = payload.update;
    upsertCareerNode({ kind, name, lastPracticedAt, fluencyTier, confirmationState: "owner_confirmed" }, write);
  }
  return setInterviewProposalStatus(proposal.id, "confirmed", write);
}

const hasEvidence = (target: { nodeId: number } | { edgeId: number } | { versionId: number }, write: DbOption) => listCareerEvidence(target, write).length > 0;

/**
 * Rejects a proposal (or takes back a confirmed one): removes its evidence,
 * and the edges, versions and nodes it created that nothing else backs, and
 * puts back a summary it replaced. A raised freshness date stays (it only
 * ever moves later).
 */
function discardProposal(proposal: InterviewProposal, write: DbOption): InterviewProposal {
  const fresh = getInterviewProposal(proposal.id, write) ?? proposal;
  const { payload } = fresh;
  removeCareerEvidenceBySource(payload.source, write);
  for (const mutation of [...payload.mutations].reverse()) {
    if (!("created" in mutation) || !mutation.created) continue;
    if (mutation.type === "edge" && !hasEvidence({ edgeId: mutation.id }, write)) removeCareerEdge(mutation.id, write);
    else if (mutation.type === "version" && !hasEvidence({ versionId: mutation.id }, write)) removeSkillVersion(mutation.id, write);
    else if (
      mutation.type === "node" &&
      listCareerEdges({ nodeId: mutation.id }, write).length === 0 &&
      listCareerFacets(mutation.id, write).length === 0 &&
      !hasEvidence({ nodeId: mutation.id }, write)
    ) {
      removeCareerNode(mutation.id, write);
    }
  }
  if (payload.attach !== undefined) removeCareerNode(payload.attach, write);
  if (fresh.status === "confirmed" && payload.summary && payload.summary.previous !== undefined) {
    setCareerNodeSummary(payload.summary.nodeId, payload.summary.previous, write);
  }
  return setInterviewProposalStatus(fresh.id, "rejected", write);
}

/** Applies the owner's confirm/reject decisions on a session's proposals. Call inside a transaction. */
function applyDecisions(sessionId: number, confirm: "all" | number[] | undefined, reject: number[] | undefined, write: DbOption): InterviewDecisions {
  const pending = listInterviewProposals(sessionId, { status: "proposed" }, write);
  const byId = new Map(pending.map((proposal) => [proposal.id, proposal]));
  const rejectIds = [...new Set(reject ?? [])];
  const confirmIds = confirm === "all" ? pending.map((proposal) => proposal.id).filter((id) => !rejectIds.includes(id)) : [...new Set(confirm ?? [])];
  for (const id of [...confirmIds, ...rejectIds]) {
    if (byId.has(id)) continue;
    const proposal = getInterviewProposal(id, write);
    if (!proposal || proposal.sessionId !== sessionId) throw new Error(`No proposal ${id} in interview ${sessionId}`);
    throw new Error(`Proposal ${id} is already ${proposal.status}`);
  }
  const both = confirmIds.find((id) => rejectIds.includes(id));
  if (both !== undefined) throw new Error(`Proposal ${both} is both confirmed and rejected`);
  const confirmed = confirmIds.map((id) => confirmProposal(byId.get(id)!, write));
  const rejected = rejectIds.map((id) => discardProposal(byId.get(id)!, write));
  return { confirmed, rejected, pending: listInterviewProposals(sessionId, { status: "proposed" }, write) };
}

/**
 * The owner's confirm/reject decisions on an interview's staged proposals
 * (batch: `confirm: "all"`, or inline: a few ids). Confirmed facts become
 * owner_confirmed; rejected ones are removed. Defaults to the active interview.
 */
export function decideInterviewProposals(
  input: { sessionId?: number; confirm?: "all" | number[]; reject?: number[] },
  opts: DbOption = {},
): InterviewDecisions & { session: InterviewSession } {
  const db = opts.db ?? getDb();
  const write = { ...opts, db };
  const id = input.sessionId ?? getActiveInterviewSession(write)?.id;
  if (id === undefined) throw new Error("No active interview: give sessionId");
  const session = getInterviewSession(id, write);
  if (!session) throw new Error(`No interview session with id ${id}`);
  if (!input.confirm && !input.reject?.length) throw new Error("Give the proposals to confirm or reject");
  return withTransaction(db, () => ({ session, ...applyDecisions(id, input.confirm, input.reject, write) }));
}

/** Undoes one owner turn: discards its proposals, removes what it created and its evidence, and puts back facets and summaries it replaced. */
function undoTurn(turn: InterviewTurn, write: DbOption): string[] {
  const undone: string[] = [];
  for (const proposal of listInterviewProposals(turn.sessionId, { turnId: turn.id }, write)) {
    if (proposal.status === "rejected") continue;
    discardProposal(proposal, write);
    undone.push(`withdrew proposal: ${proposal.label}`);
  }
  removeCareerEvidenceBySource(turnSource(turn.sessionId, turn.id), write);
  for (const mutation of [...turn.mutations].reverse()) {
    if (mutation.type === "facet") {
      restoreCareerFacet(mutation.nodeId, mutation.facet, mutation.previous, write);
      undone.push(`restored ${mutation.label.split(" = ")[0]}`);
    } else if (mutation.type === "edge" && mutation.created) {
      if (removeCareerEdge(mutation.id, write)) undone.push(`unlinked ${mutation.label}`);
    } else if (mutation.type === "version" && mutation.created) {
      if (removeSkillVersion(mutation.id, write)) undone.push(`removed version ${mutation.label}`);
    } else if (mutation.type === "node") {
      const previous = mutation.previousSummary;
      if (previous !== undefined) {
        setCareerNodeSummary(mutation.id, previous, write);
        undone.push(`restored ${mutation.label}`);
      } else if (mutation.created && listCareerEdges({ nodeId: mutation.id }, write).length === 0 && listCareerFacets(mutation.id, write).length === 0) {
        if (removeCareerNode(mutation.id, write)) undone.push(`removed ${mutation.label}`);
      }
    }
  }
  markInterviewTurnRetracted(turn.id, write);
  return undone;
}

const turnSource = (sessionId: number, turnId: number) => `interview:${sessionId}:turn:${turnId}`;

function probesAsked(turns: InterviewTurn[], nodeId: number, facet: CareerFacet): Set<InterviewProbe> {
  // Probes asked on this facet since the last time the interview moved to another one.
  const asked = new Set<InterviewProbe>();
  const live = turns.filter((turn) => !turn.retractedAt && turn.role === "interviewer");
  for (let i = live.length - 1; i >= 0; i--) {
    const turn = live[i]!;
    if (turn.nodeId !== nodeId || turn.facet !== facet) break;
    if (turn.probe) asked.add(turn.probe);
  }
  return asked;
}

const CONTROL_TEXT: Record<InterviewControl, string> = { keep_going: "(keep going)", skip_chapter: "(skip chapter)", wrap_up: "(wrap up)" };

/**
 * Takes the owner's reply to the pending question: saves their words, stages
 * (or, `immediate`, saves) what was extracted from it, returns what changed,
 * and asks the next question: a follow-up on the same facet, or the next
 * gap (in an adaptive interview, of the current chapter). A paused
 * interview is resumed. Confirm/reject decisions are applied first. With
 * `retractLast`, the owner's previous turn is undone first and its question
 * asked again. A `transcript` is a voice answer; `control` (or one spoken
 * in it) steers the interview.
 */
export function continueCareerInterview(input: ContinueInterviewInput, opts: DbOption = {}): InterviewTurnResult {
  const db = opts.db ?? getDb();
  const write = { ...opts, db };
  if (input.transcript !== undefined && input.answer !== undefined) throw new Error("Give the answer or its transcript, not both");
  if (input.control !== undefined && !(INTERVIEW_CONTROLS as readonly string[]).includes(input.control)) throw new Error(`Unknown control: ${input.control}`);
  const parsed = input.transcript !== undefined ? parseVoiceTranscript(input.transcript) : null;
  const control: InterviewControl | null = input.control ?? parsed?.control ?? null;
  const modality = parsed ? "voice" : "text";
  return withTransaction(db, () => {
    let session = getInterviewSession(input.sessionId, write);
    if (!session) throw new Error(`No interview session with id ${input.sessionId}`);
    if (session.status === "completed") throw new Error(`Interview ${session.id} is completed; start a new one on the topic`);
    if (session.status !== "active") session = setInterviewSessionStatus(session.id, "active", write);
    const empty = { ownerTurnId: null, savedToGraph: [], mutations: [], proposals: [], detected: { metricSentences: [], links: [] } };
    const decided = input.confirm || input.reject?.length ? applyDecisions(session.id, input.confirm, input.reject, write) : undefined;
    const answer = (parsed ? parsed.text : input.answer ?? "").trim();
    const voice = parsed ? { removed: parsed.removed } : undefined;
    const answerGiven = Boolean(answer || input.skip || control);

    let retracted: string[] | undefined;
    if (input.retractLast) {
      const turns = listInterviewTurns(session.id, write).filter((turn) => !turn.retractedAt);
      const lastOwner = [...turns].reverse().find((turn) => turn.role === "owner");
      if (!lastOwner) throw new Error("Nothing to take back: the owner has not answered in this interview yet");
      const asked = [...turns].reverse().find((turn) => turn.role === "interviewer" && turn.seq < lastOwner.seq);
      retracted = undoTurn(lastOwner, write);
      // Retract the questions asked after it too, then ask its question again.
      for (const turn of turns) if (turn.seq > lastOwner.seq) markInterviewTurnRetracted(turn.id, write);
      if (asked) {
        addInterviewTurn(
          { sessionId: session.id, role: "interviewer", text: asked.text, nodeId: asked.nodeId, facet: asked.facet, probe: asked.probe, chapter: asked.chapter },
          write,
        );
      }
      if (!answerGiven) {
        const question = asked ? toQuestion(asked, write) : null;
        session = getInterviewSession(session.id, write)!;
        return { ...empty, session, pendingProposals: listInterviewProposals(session.id, { status: "proposed" }, write), decided, retracted, question, chapter: chapterProgress(session) };
      }
    }

    const turns = listInterviewTurns(session.id, write);
    const pending = pendingQuestion(turns);
    if (!answerGiven && decided) {
      // Only decisions: the question still waiting stands.
      session = getInterviewSession(session.id, write)!;
      return { ...empty, session, pendingProposals: decided.pending, decided, question: pending ? toQuestion(pending, write) : null, chapter: chapterProgress(session), voice };
    }
    if (!pending && control && !answer) {
      // Nothing left to ask: a control still steers. Wrap up finishes; keep going and skip look for a next question.
      if (control === "wrap_up") {
        const completed = finishInterview(session.id, undefined, write);
        const waiting = completed.pendingProposals.length;
        return {
          ...empty,
          session: completed.session,
          pendingProposals: completed.pendingProposals,
          decided,
          retracted,
          question: null,
          chapter: null,
          control,
          voice,
          completed,
          note: waiting ? `Wrapped up. ${waiting} proposals still wait for the owner's confirm or reject.` : "Wrapped up.",
        };
      }
      const question = nextQuestion(session, write);
      postQuestion(session, question, write);
      session = getInterviewSession(session.id, write)!;
      const adaptive = session.chapters.length > 0;
      return {
        ...empty,
        session,
        pendingProposals: listInterviewProposals(session.id, { status: "proposed" }, write),
        decided,
        retracted,
        question,
        chapter: adaptive ? chapterProgress(session) : undefined,
        control,
        voice,
        suggestions: question ? undefined : suggestInterviewTopics({ ...write, limit: 5 }),
        note: question ? undefined : "Nothing left to ask. Wrap up, or pick a next topic.",
      };
    }
    if (!pending) throw new Error(`Interview ${session.id} has no question waiting: start or switch to a topic`);
    if (!answerGiven) throw new Error("Give the owner's answer, skip, or a control (keep_going, skip_chapter, wrap_up)");

    const adaptive = session.chapters.length > 0;
    const staged = session.confirmation === "staged";
    let node: CareerNode | null = null;
    let attached: CareerNode | null = null;
    if (input.nodeId !== undefined) {
      node = getCareerNode(input.nodeId, write);
      if (!node) throw new Error(`No career node with id ${input.nodeId}`);
    } else if (input.attachTo) {
      const existed = findCareerNode(input.attachTo.kind, input.attachTo.name, write);
      node =
        existed ??
        upsertCareerNode(
          { kind: input.attachTo.kind, name: input.attachTo.name, confirmationState: staged ? "proposed" : "owner_confirmed", evidenceRefs: [provenance(session.id)] },
          write,
        );
      if (!existed && staged) attached = node;
    } else if (pending.nodeId !== null) {
      node = getCareerNode(pending.nodeId, write);
    }
    const sameTarget = node !== null && node.id === pending.nodeId;
    const facet = sameTarget ? pending.facet : null;
    const probe = sameTarget ? pending.probe ?? "gap" : "gap";

    const placeholders = new Set<string>(["(skip)", ...Object.values(CONTROL_TEXT)]);
    const priorOwnerTurns = turns.filter((turn) => turn.role === "owner" && !turn.retractedAt && !placeholders.has(turn.text)).length;
    // A skip or a bare control carries no words, so it says nothing about how the owner answers.
    if (answer && session.modality !== modality) {
      session = setInterviewProgress(session.id, { modality: priorOwnerTurns ? "mixed" : modality }, write);
    }
    const ownerText = answer || (input.skip ? "(skip)" : control ? CONTROL_TEXT[control] : "");
    const ownerTurn = addInterviewTurn(
      { sessionId: session.id, role: "owner", text: ownerText, nodeId: node?.id ?? null, facet, chapter: pending.chapter, modality },
      write,
    );
    let mutations: InterviewMutation[] = [];
    let proposals: InterviewProposal[] = [];
    let detected: InterviewTurnResult["detected"] = { metricSentences: [], links: [] };
    let note: string | undefined;
    const answered = Boolean(answer || input.skip);
    if (node && answered) {
      if (!session.focusNodeIds.includes(node.id)) session = addInterviewFocus(session.id, [node.id], write);
      if (adaptive && pending.chapter) {
        // The node joins the chapter it was talked about in, so the chapter's next gaps include it.
        const chapters = session.chapters.map((chapter) =>
          chapter.key === pending.chapter && !chapter.nodeIds.includes(node!.id) ? { ...chapter, nodeIds: [...chapter.nodeIds, node!.id] } : chapter,
        );
        session = setInterviewProgress(session.id, { chapters }, write);
      }
      const ctx: TurnContext = { sessionId: session.id, turnId: ownerTurn.id, staged, attached };
      ({ mutations, proposals, detected } = applyOwnerTurn(node, facet, probe, input, answer, input.source ?? turnSource(session.id, ownerTurn.id), ctx, write));
      // Evidence is keyed by the turn, so a retraction removes exactly this turn's.
      if (input.source) note = "Evidence saved under the given source; a retraction of this turn removes only the rows it created.";
      setInterviewTurnMutations(ownerTurn.id, mutations, write);
    } else if (answer && !node) {
      note = adaptive
        ? "Kept in the transcript only: this question has no node. To save it to the graph, answer again with `attachTo` (the project, role, course or employer it was about)."
        : "Nothing saved to the graph: this question has no node yet. Answer again with `attachTo` (the project, role or employer it was in) or `nodeId`.";
    }

    if (control === "wrap_up") {
      const completed = finishInterview(session.id, undefined, write);
      return {
        session: completed.session,
        ownerTurnId: ownerTurn.id,
        savedToGraph: savedLines(mutations),
        mutations,
        proposals,
        pendingProposals: completed.pendingProposals,
        decided,
        detected,
        retracted,
        question: null,
        chapter: null,
        control,
        voice,
        completed,
        note: completed.pendingProposals.length ? `Wrapped up. ${completed.pendingProposals.length} proposals still wait for the owner's confirm or reject.` : "Wrapped up.",
      };
    }
    if (control === "skip_chapter" && adaptive) {
      const chapters = session.chapters.map((chapter, index) => (index === session!.chapterIndex && chapter.status === "pending" ? { ...chapter, status: "skipped" as const } : chapter));
      session = setInterviewProgress(session.id, { chapters, chapterIndex: Math.min(session.chapterIndex + 1, chapters.length) }, write);
    }

    // Next question: follow up on the same facet, or move to the next gap.
    let question: InterviewQuestion | null = null;
    const moveOn = input.moveOn || control !== null;
    const chapterIndex = adaptive ? session.chapters.findIndex((chapter) => chapter.key === pending.chapter) : -1;
    const chapter = chapterIndex >= 0 ? session.chapters[chapterIndex]! : null;
    const budgetLeft = !adaptive || (chapter !== null && chapter.status === "pending" && chapter.asked < chapter.budget);
    if (node && facet && !input.skip && !moveOn && answer && budgetLeft) {
      // Judge the follow-up on everything said on the facet so far, not only this reply.
      const saidSoFar = listCareerFacets(node.id, write).find((item) => item.facet === facet)?.value ?? answer;
      const maxFollowUps = adaptive ? DEPTH_PACING[session.depthProfile ?? "mid_career"].maxFollowUps : 2;
      const followUp = chooseFollowUp(node, facet, saidSoFar, probesAsked(turns, node.id, facet), maxFollowUps);
      if (followUp) {
        question = { nodeId: node.id, nodeName: node.name, facet, ...followUp, chapter: pending.chapter };
        if (chapter) {
          const chapters = session.chapters.map((item, index) => (index === chapterIndex ? { ...item, asked: item.asked + 1 } : item));
          session = setInterviewProgress(session.id, { chapters }, write);
        }
      }
    }
    if (!question && !adaptive && !node && answer && !moveOn) question = toQuestion(pending, write); // the unattached question still stands
    if (!question) question = nextQuestion(session, write);
    postQuestion(session, question, write);

    session = getInterviewSession(session.id, write)!;
    const done = adaptive ? "That covers every chapter. Wrap up, or pick a next topic." : "That covers this topic's thin spots. Complete it, or pick a next topic.";
    return {
      session,
      ownerTurnId: ownerTurn.id,
      savedToGraph: savedLines(mutations),
      mutations,
      proposals,
      pendingProposals: listInterviewProposals(session.id, { status: "proposed" }, write),
      decided,
      detected,
      retracted,
      question,
      chapter: adaptive ? chapterProgress(session) : undefined,
      control,
      voice,
      suggestions: question ? undefined : suggestInterviewTopics({ ...write, limit: 5 }),
      note: note ?? (question ? undefined : done),
    };
  });
}

const savedLines = (mutations: InterviewMutation[]) =>
  mutations.map(mutationLine).filter((line): line is string => Boolean(line)).map((line) => `Saved to graph: ${line}`);

// ---------------------------------------------------------------- listing and completion

export interface InterviewSummary {
  session: InterviewSession;
  turns: number;
  ownerTurns: number;
  graphChanges: number;
  /** Proposals waiting for the owner's confirm or reject. */
  pendingProposals: number;
  pendingQuestion: string | null;
}

function summarize(session: InterviewSession, opts: DbOption): InterviewSummary {
  const turns = listInterviewTurns(session.id, opts).filter((turn) => !turn.retractedAt);
  const owner = turns.filter((turn) => turn.role === "owner");
  return {
    session,
    turns: turns.length,
    ownerTurns: owner.length,
    graphChanges: owner.reduce((sum, turn) => sum + turn.mutations.length, 0),
    pendingProposals: listInterviewProposals(session.id, { status: "proposed" }, opts).length,
    pendingQuestion: session.status === "completed" ? null : pendingQuestion(turns)?.text ?? null,
  };
}

/** Interviews, most recently touched first, with turn and graph-change counts and the question each waits on. */
export function listCareerInterviews(filter: { status?: InterviewStatus } = {}, opts: DbOption = {}): InterviewSummary[] {
  return listInterviewSessions(filter, opts).map((session) => summarize(session, opts));
}

/** One interview with its full conversation and every proposal it staged. */
export function getCareerInterview(
  sessionId: number,
  opts: DbOption = {},
): InterviewSummary & { conversation: InterviewTurn[]; proposals: InterviewProposal[] } {
  const session = getInterviewSession(sessionId, opts);
  if (!session) throw new Error(`No interview session with id ${sessionId}`);
  return { ...summarize(session, opts), conversation: listInterviewTurns(sessionId, opts), proposals: listInterviewProposals(sessionId, {}, opts) };
}

export interface CompletedInterview {
  session: InterviewSession;
  savedToGraph: string[];
  /** Proposals the owner confirmed over the interview. */
  confirmed: string[];
  /** Proposals still waiting; they stay `proposed` in the graph until decided (decideInterviewProposals). */
  pendingProposals: InterviewProposal[];
  remainingGaps: CareerGapMap;
  suggestions: InterviewTopicSuggestion[];
}

function finishInterview(id: number, note: string | undefined, write: DbOption): CompletedInterview {
  const session = setInterviewSessionStatus(id, "completed", { ...write, note: note ?? null });
  const saved = listInterviewTurns(id, write)
    .filter((turn) => turn.role === "owner" && !turn.retractedAt)
    .flatMap((turn) => turn.mutations.map(mutationLine).filter((line): line is string => Boolean(line)));
  return {
    session,
    savedToGraph: saved,
    confirmed: listInterviewProposals(id, { status: "confirmed" }, write).map((proposal) => proposal.label),
    pendingProposals: listInterviewProposals(id, { status: "proposed" }, write),
    remainingGaps: buildGapMap({ ...write, nodeIds: session.focusNodeIds }),
    suggestions: suggestInterviewTopics({ ...write, limit: 5 }),
  };
}

/**
 * Closes an interview with an optional note, applying the owner's last
 * confirm/reject decisions first, and returns everything it saved, what is
 * still waiting for confirmation, and what to talk about next.
 */
export function completeCareerInterview(
  input: { sessionId?: number; note?: string; confirm?: "all" | number[]; reject?: number[] },
  opts: DbOption = {},
): CompletedInterview & { decided?: InterviewDecisions } {
  const db = opts.db ?? getDb();
  const write = { ...opts, db };
  const id = input.sessionId ?? getActiveInterviewSession(write)?.id;
  if (id === undefined) throw new Error("No active interview to complete: give sessionId");
  if (!getInterviewSession(id, write)) throw new Error(`No interview session with id ${id}`);
  return withTransaction(db, () => {
    const decided = input.confirm || input.reject?.length ? applyDecisions(id, input.confirm, input.reject, write) : undefined;
    return { ...finishInterview(id, input.note, write), decided };
  });
}
