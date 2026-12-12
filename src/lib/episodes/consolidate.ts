// Sleep-time consolidation (PANT-2180): reads episodes the intake brought
// in since the last run and stages what they suggest for the owner's
// memory (people met, interactions, stories with a number in them, skills
// practised) in the consolidation queue. Nothing reaches the career graph,
// people memory or the content library until the owner approves it.
//
// The extractor here is deterministic and calls no model: it reads the
// participants, the owner's own words (their transcript lines, a debrief
// they wrote, their commits) and the names the career graph already holds.
// An agent with a model can stage richer candidates through
// stageAgentProposals(); each must quote a passage the episode contains.
import { createHash } from "node:crypto";

import { hasMetric } from "../career-graph/live-interview.js";
import {
  addCareerEvidence,
  findCareerNode,
  linkCareerNodes,
  listCareerNodes,
  upsertCareerNode,
  CAREER_EDGE_RELATIONS,
  CAREER_NODE_KINDS,
  FLUENCY_TIERS,
  type CareerEdgeRelation,
  type CareerNode,
  type CareerNodeKind,
  type FluencyTier,
} from "../store/career-graph.js";
import { addContent } from "../store/content.js";
import { getDb, withTransaction } from "../store/db.js";
import {
  editConsolidationProposal,
  getConsolidationProposal,
  getEpisode,
  listConsolidationProposals,
  listEpisodes,
  markEpisodeConsolidated,
  setConsolidationProposalStatus,
  stageConsolidationProposal,
  CONSOLIDATION_KINDS,
  type ConsolidationKind,
  type ConsolidationPayload,
  type ConsolidationProposal,
  type ConsolidationProvenance,
  type Episode,
  type EpisodeParticipant,
} from "../store/episodes.js";
import type { DbOption } from "../store/gigs.js";
import { findPersonByHandle, listPeople, recordInteraction, upsertPerson, type StoredPerson } from "../store/people.js";
import { foldText, keyTokens } from "../store/text-key.js";

/** Who the owner is, so they are never proposed as their own contact and their own words can be told apart. */
export interface ConsolidationOwner {
  names: string[];
  emails: string[];
}

const fold = (text: string) => keyTokens(foldText(text)).join(" ");
const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 16);

function isOwner(participant: Pick<EpisodeParticipant, "name" | "email" | "owner">, owner: ConsolidationOwner): boolean {
  if (participant.owner) return true;
  const email = participant.email?.trim().toLowerCase();
  if (email && owner.emails.some((item) => item.trim().toLowerCase() === email)) return true;
  const name = fold(participant.name);
  return !!name && owner.names.some((item) => fold(item) === name);
}

/** The words in an episode the owner said or wrote themself. */
export function ownerText(episode: Episode, owner: ConsolidationOwner): string[] {
  if (episode.source === "git") return [episode.body];
  if (episode.source === "mail") return episode.metadata.fromOwner === true ? [episode.body] : [];
  const transcript = Array.isArray(episode.metadata.transcript) ? (episode.metadata.transcript as Array<{ speaker?: string | null; text?: string }>) : [];
  const lines = transcript.filter((line) => line.speaker && line.text && isOwner({ name: line.speaker }, owner)).map((line) => line.text!.trim());
  // An episode an agent or the owner recorded by hand is the owner's own account.
  if (!transcript.length && episode.metadata.ownerAuthored === true) return [episode.body];
  return lines;
}

function sentences(texts: readonly string[]): string[] {
  return texts
    .flatMap((text) => text.split(/(?<=[.!?])\s+|\n+/))
    .map((sentence) => sentence.replace(/^[-*#>\s]+/, "").trim())
    .filter((sentence) => sentence.length > 3);
}

/** Generic file extensions to the language they are written in. No product or employer names. */
export const EXTENSION_SKILLS: Record<string, string> = {
  ".ts": "TypeScript", ".tsx": "TypeScript", ".js": "JavaScript", ".jsx": "JavaScript", ".py": "Python", ".go": "Go",
  ".rs": "Rust", ".java": "Java", ".kt": "Kotlin", ".rb": "Ruby", ".swift": "Swift", ".sql": "SQL", ".tf": "Terraform",
  ".cs": "C#", ".cpp": "C++", ".scala": "Scala", ".php": "PHP", ".ex": "Elixir", ".dart": "Dart",
};

/** Node kinds whose names an episode can show being practised. */
const PRACTICE_KINDS = new Set<CareerNodeKind>(["skill", "concept", "methodology", "deployment"]);

const padded = (text: string) => ` ${fold(text)} `;

interface Candidate {
  kind: ConsolidationKind;
  dedupeKey: string;
  label: string;
  payload: ConsolidationPayload;
  passage: string;
}

function personKey(p: { name: string; email?: string | null; company?: string | null }): string {
  return p.email ? `email:${p.email.toLowerCase()}` : `name:${fold(p.name)}|${fold(p.company ?? "")}`;
}

function knownPerson(p: EpisodeParticipant, people: StoredPerson[], opts: DbOption): boolean {
  if (p.email && findPersonByHandle({ channel: "email", handle: p.email }, opts)) return true;
  const name = fold(p.name);
  return people.some((person) => fold(person.name) === name && (!p.company || !person.company || fold(person.company.name) === fold(p.company)));
}

const INTERACTION_KIND: Record<string, "call-note" | "interview" | "note"> = { circleback: "call-note", mail: "interview" };

function summaryOf(episode: Episode): string {
  const notes = typeof episode.metadata.notes === "string" ? episode.metadata.notes : "";
  const first = sentences([notes || episode.body.replace(/^#.*$/m, "")]).slice(0, 2).join(" ");
  const text = first ? `${episode.title}: ${first}` : episode.title;
  return text.length > 400 ? `${text.slice(0, 397)}...` : text;
}

/** The deterministic candidates one episode suggests. Pure apart from reading people memory and the graph. */
export function extractCandidates(episode: Episode, owner: ConsolidationOwner, opts: DbOption = {}): Candidate[] {
  const out: Candidate[] = [];
  const episodeKey = `${episode.source}:${episode.externalId}`;
  const date = episode.occurredAt.slice(0, 10);

  // People met, and the interaction with each.
  const people = listPeople({}, opts);
  for (const participant of episode.participants) {
    if (isOwner(participant, owner) || !participant.name.trim()) continue;
    const key = personKey(participant);
    const base = { name: participant.name, email: participant.email ?? null, company: participant.company ?? null };
    if (!knownPerson(participant, people, opts)) {
      out.push({
        kind: "person",
        dedupeKey: key,
        label: `New contact: ${participant.name}${participant.title ? `, ${participant.title}` : ""}${participant.company ? ` at ${participant.company}` : ""}`,
        payload: { kind: "person", ...base, role: participant.title ?? null },
        passage: [participant.name, participant.email, participant.title, participant.company].filter(Boolean).join(", "),
      });
    }
    out.push({
      kind: "interaction",
      dedupeKey: `${episodeKey}|${key}`,
      label: `${INTERACTION_KIND[episode.source] === "interview" ? "Interview" : "Meeting"} with ${participant.name} on ${date}`,
      payload: {
        kind: "interaction",
        personName: participant.name,
        personEmail: participant.email ?? null,
        company: participant.company ?? null,
        interactionKind: INTERACTION_KIND[episode.source] ?? "note",
        summary: summaryOf(episode),
        occurredAt: episode.occurredAt,
      },
      passage: episode.title,
    });
  }

  const own = ownerText(episode, owner);
  const ownSentences = sentences(own);

  // Stories: the owner's own sentences with a number in them (a result, a scale, a duration).
  if (episode.source !== "git") {
    for (const sentence of ownSentences.filter(hasMetric)) {
      out.push({
        kind: "story",
        dedupeKey: hash(fold(sentence)),
        label: `Story: ${sentence.length > 90 ? `${sentence.slice(0, 87)}...` : sentence}`,
        payload: { kind: "story", title: `${episode.title} (${date})`.slice(0, 200), text: sentence, tags: ["episode", episode.source, "story"], date },
        passage: sentence,
      });
    }
  }

  // Skills practised: graph nodes the owner's own words name, and, for commits, the languages written.
  const nodes = listCareerNodes({ current: true }, opts).filter((node) => PRACTICE_KINDS.has(node.kind) && node.name.trim().length >= 3);
  const practised = new Map<number, { node: CareerNode; passage: string }>();
  for (const sentence of ownSentences) {
    const hay = padded(sentence);
    for (const node of nodes) {
      if (!practised.has(node.id) && hay.includes(padded(node.name))) practised.set(node.id, { node, passage: sentence });
    }
  }
  const newSkills = new Map<string, string>();
  if (episode.source === "git") {
    const exts = Array.isArray(episode.metadata.extensions) ? (episode.metadata.extensions as string[]) : [];
    for (const ext of exts) {
      const name = EXTENSION_SKILLS[ext];
      if (!name) continue;
      const node = findCareerNode("skill", name, opts);
      const passage = `${episode.title}: files touched include ${ext}`;
      if (node) {
        if (!practised.has(node.id)) practised.set(node.id, { node, passage });
      } else if (!newSkills.has(name)) newSkills.set(name, passage);
    }
  }
  for (const { node, passage } of [...practised.values()].sort((a, b) => a.node.id - b.node.id)) {
    if (node.lastPracticedAt && node.lastPracticedAt.slice(0, 10) >= date) continue;
    out.push({
      kind: "practice",
      dedupeKey: `node:${node.id}|${episodeKey}`,
      label: `Practised ${node.name} on ${date}`,
      payload: { kind: "practice", nodeId: node.id, nodeKind: node.kind, name: node.name, lastPracticedAt: date },
      passage,
    });
  }
  for (const [name, passage] of [...newSkills.entries()].sort()) {
    out.push({
      kind: "graph_node",
      dedupeKey: `skill:${fold(name)}`,
      label: `New skill: ${name}`,
      payload: { kind: "graph_node", nodeKind: "skill", name, lastPracticedAt: date },
      passage,
    });
  }
  return out;
}

function provenanceOf(episode: Episode, passage: string, extractor: "rules" | "agent"): ConsolidationProvenance {
  return {
    episodeId: episode.id,
    source: episode.source,
    externalId: episode.externalId,
    occurredAt: episode.occurredAt,
    title: episode.title,
    passage,
    filePath: episode.filePath,
    extractor,
  };
}

export interface ConsolidationRunResult {
  episodes: number;
  staged: number;
  alreadyStaged: number;
  byKind: Partial<Record<ConsolidationKind, number>>;
}

/**
 * Reads every episode not consolidated since it last changed, stages its
 * candidates, and marks it read. Candidates already staged (from an earlier
 * read, approved or dismissed) are not staged again.
 */
export function runConsolidation(opts: DbOption & { owner: ConsolidationOwner; now?: string; limit?: number }): ConsolidationRunResult {
  const db = opts.db ?? getDb();
  const result: ConsolidationRunResult = { episodes: 0, staged: 0, alreadyStaged: 0, byKind: {} };
  for (const episode of listEpisodes({ pending: true, limit: opts.limit ?? 200 }, { db })) {
    withTransaction(db, () => {
      for (const candidate of extractCandidates(episode, opts.owner, { db })) {
        const { created } = stageConsolidationProposal(
          { episodeId: episode.id, kind: candidate.kind, dedupeKey: candidate.dedupeKey, label: candidate.label, payload: candidate.payload, provenance: provenanceOf(episode, candidate.passage, "rules") },
          { db, now: opts.now },
        );
        if (created) {
          result.staged++;
          result.byKind[candidate.kind] = (result.byKind[candidate.kind] ?? 0) + 1;
        } else result.alreadyStaged++;
      }
      markEpisodeConsolidated(episode.id, { db, now: opts.now });
    });
    result.episodes++;
  }
  return result;
}

// ---------------------------------------------------------------------------
// Agent-staged extraction

export interface AgentCandidate {
  label?: string;
  payload: ConsolidationPayload;
  /** Verbatim words from the episode the candidate rests on. */
  passage: string;
}

const squash = (text: string) => text.replace(/\s+/g, " ").trim().toLowerCase();

function checkPayload(payload: ConsolidationPayload): void {
  if (!CONSOLIDATION_KINDS.includes(payload.kind)) throw new Error(`kind must be one of ${CONSOLIDATION_KINDS.join(", ")}`);
  if (payload.kind === "graph_node" && !CAREER_NODE_KINDS.includes(payload.nodeKind as CareerNodeKind)) throw new Error(`nodeKind must be one of ${CAREER_NODE_KINDS.join(", ")}`);
  if (payload.kind === "graph_node" && payload.fluencyTier && !FLUENCY_TIERS.includes(payload.fluencyTier as FluencyTier)) throw new Error(`fluencyTier must be one of ${FLUENCY_TIERS.join(", ")}`);
  if (payload.kind === "graph_edge") {
    if (!CAREER_EDGE_RELATIONS.includes(payload.relation as CareerEdgeRelation)) throw new Error(`relation must be one of ${CAREER_EDGE_RELATIONS.join(", ")}`);
    for (const end of [payload.from, payload.to]) {
      if (!CAREER_NODE_KINDS.includes(end.kind as CareerNodeKind) || !end.name?.trim()) throw new Error("graph_edge ends need a valid kind and a name");
    }
  }
}

function defaultLabel(payload: ConsolidationPayload): string {
  switch (payload.kind) {
    case "person": return `New contact: ${payload.name}`;
    case "interaction": return `Interaction with ${payload.personName}`;
    case "person_fact": return `About ${payload.personName}: ${payload.fact}`;
    case "story": return `Story: ${payload.title}`;
    case "graph_node": return `New ${payload.nodeKind}: ${payload.name}`;
    case "graph_edge": return `${payload.from.name} ${payload.relation} ${payload.to.name}`;
    case "practice": return `Practised ${payload.name}`;
  }
}

/**
 * Stages candidates an agent read out of an episode (with a model, say).
 * Each must quote a passage the episode's text contains, so every staged
 * fact can be traced to its words. Nothing is written past the queue.
 */
export function stageAgentProposals(
  episodeId: number,
  candidates: readonly AgentCandidate[],
  opts: DbOption & { now?: string } = {},
): Array<{ proposal: ConsolidationProposal; created: boolean }> {
  const db = opts.db ?? getDb();
  const episode = getEpisode(episodeId, { db });
  if (!episode) throw new Error(`no episode ${episodeId}`);
  const haystack = squash(`${episode.title}\n${episode.body}`);
  for (const candidate of candidates) {
    checkPayload(candidate.payload);
    if (!candidate.passage?.trim() || !haystack.includes(squash(candidate.passage))) {
      throw new Error(`passage "${candidate.passage?.slice(0, 60)}" is not in episode ${episodeId}: quote the episode's own words`);
    }
  }
  return withTransaction(db, () =>
    candidates.map((candidate) =>
      stageConsolidationProposal(
        {
          episodeId,
          kind: candidate.payload.kind,
          dedupeKey: `agent:${episodeId}:${hash(candidate.payload)}`,
          label: candidate.label?.trim() || defaultLabel(candidate.payload),
          payload: candidate.payload,
          provenance: provenanceOf(episode, candidate.passage.trim(), "agent"),
        },
        { db, now: opts.now },
      ),
    ),
  );
}

// ---------------------------------------------------------------------------
// The owner's decision

function evidenceSource(proposal: ConsolidationProposal): string {
  return `episode:${proposal.provenance.source}:${proposal.provenance.externalId}`;
}

function personFor(p: { personName: string; personEmail?: string | null; company?: string | null }, opts: DbOption & { now?: string }): StoredPerson {
  return upsertPerson(
    {
      name: p.personName,
      company: p.company ? { name: p.company } : undefined,
      handles: p.personEmail ? [{ channel: "email", handle: p.personEmail }] : [],
    },
    opts,
  );
}

/** Writes one approved candidate to where it belongs; returns what it wrote. */
function apply(proposal: ConsolidationProposal, opts: DbOption & { now?: string }): Record<string, unknown> {
  const payload = proposal.payload;
  const source = evidenceSource(proposal);
  const evidence = { sourceKind: "document" as const, source, passage: proposal.provenance.passage || proposal.label, ownerConfirmed: true };
  switch (payload.kind) {
    case "person": {
      const person = upsertPerson(
        {
          name: payload.name,
          role: payload.role ?? undefined,
          company: payload.company ? { name: payload.company } : undefined,
          handles: payload.email ? [{ channel: "email", handle: payload.email }] : [],
        },
        opts,
      );
      return { personId: person.id };
    }
    case "interaction": {
      const person = personFor(payload, opts);
      const interaction = recordInteraction(
        { personId: person.id, kind: payload.interactionKind, occurredAt: payload.occurredAt, summary: payload.summary, source, externalRef: `${source}:${proposal.dedupeKey.split("|").pop()}` },
        opts,
      );
      return { personId: person.id, interactionId: interaction.id, created: interaction.created };
    }
    case "person_fact": {
      const person = personFor(payload, opts);
      const interaction = recordInteraction({ personId: person.id, kind: "fact", occurredAt: payload.occurredAt, summary: payload.fact, source }, opts);
      return { personId: person.id, interactionId: interaction.id, created: interaction.created };
    }
    case "story": {
      const item = addContent({ title: payload.title, kind: "note", source, date: payload.date, text: payload.text, tags: payload.tags, useFor: "evidence" }, { db: opts.db });
      return { contentId: item.id };
    }
    case "graph_node": {
      const node = upsertCareerNode(
        {
          kind: payload.nodeKind as CareerNodeKind,
          name: payload.name,
          summary: payload.summary ?? undefined,
          fluencyTier: (payload.fluencyTier as FluencyTier | null) ?? undefined,
          lastPracticedAt: payload.lastPracticedAt ?? undefined,
          confirmationState: "owner_confirmed",
          evidenceRefs: [source],
        },
        opts,
      );
      addCareerEvidence({ nodeId: node.id }, evidence, opts);
      return { nodeId: node.id };
    }
    case "graph_edge": {
      const from = upsertCareerNode({ kind: payload.from.kind as CareerNodeKind, name: payload.from.name, confirmationState: "owner_confirmed" }, opts);
      const to = upsertCareerNode({ kind: payload.to.kind as CareerNodeKind, name: payload.to.name, confirmationState: "owner_confirmed" }, opts);
      const edge = linkCareerNodes(
        { fromId: from.id, toId: to.id, relation: payload.relation as CareerEdgeRelation, rationale: payload.rationale ?? null, confirmationState: "owner_confirmed", evidenceRefs: [source] },
        opts,
      );
      addCareerEvidence({ edgeId: edge.id }, evidence, opts);
      return { edgeId: edge.id, fromId: from.id, toId: to.id };
    }
    case "practice": {
      const node = upsertCareerNode({ kind: payload.nodeKind as CareerNodeKind, name: payload.name, lastPracticedAt: payload.lastPracticedAt, evidenceRefs: [source] }, opts);
      addCareerEvidence({ nodeId: node.id }, evidence, opts);
      return { nodeId: node.id, lastPracticedAt: node.lastPracticedAt };
    }
  }
}

export interface ConsolidationDecision {
  /** Proposal ids to approve, or "all" still proposed. */
  approve?: number[] | "all";
  /** Proposal ids to dismiss, or "all" still proposed. */
  dismiss?: number[] | "all";
  /** Changes made before approving: the replacement payload (same kind), and optionally a new label. */
  edits?: Array<{ id: number; payload: ConsolidationPayload; label?: string }>;
}

export interface ConsolidationDecisionResult {
  approved: Array<{ id: number; label: string; result: Record<string, unknown> }>;
  dismissed: number[];
  errors: Array<{ id: number; error: string }>;
}

/**
 * Applies the owner's decision. Edits land first; each approval then writes
 * its candidate in a transaction of its own (a failing one is reported and
 * stays proposed); dismissals write nothing. Only `proposed` rows are
 * decided: deciding one twice is reported, never re-applied.
 */
export function decideConsolidationProposals(decision: ConsolidationDecision, opts: DbOption & { now?: string } = {}): ConsolidationDecisionResult {
  const db = opts.db ?? getDb();
  const write = { db, now: opts.now };
  const result: ConsolidationDecisionResult = { approved: [], dismissed: [], errors: [] };
  const pending = () => listConsolidationProposals({ status: "proposed" }, { db }).map((proposal) => proposal.id);
  const ids = (value: number[] | "all" | undefined) => (value === "all" ? pending() : [...new Set(value ?? [])]);
  const approve = ids(decision.approve);
  const dismiss = ids(decision.dismiss).filter((id) => !approve.includes(id));

  for (const edit of decision.edits ?? []) {
    try {
      checkPayload(edit.payload);
      const current = getConsolidationProposal(edit.id, { db });
      editConsolidationProposal(edit.id, { label: edit.label?.trim() || current?.label || defaultLabel(edit.payload), payload: edit.payload }, { db });
    } catch (error) {
      result.errors.push({ id: edit.id, error: error instanceof Error ? error.message : String(error) });
      // An approval of a candidate whose edit failed would write what the owner meant to change.
      const at = approve.indexOf(edit.id);
      if (at >= 0) approve.splice(at, 1);
    }
  }

  for (const id of approve) {
    const proposal = getConsolidationProposal(id, { db });
    if (!proposal) {
      result.errors.push({ id, error: `no consolidation proposal ${id}` });
      continue;
    }
    if (proposal.status !== "proposed") {
      result.errors.push({ id, error: `proposal ${id} is already ${proposal.status}` });
      continue;
    }
    try {
      const written = withTransaction(db, () => {
        const out = apply(proposal, write);
        setConsolidationProposalStatus(id, "approved", out, write);
        return out;
      });
      result.approved.push({ id, label: proposal.label, result: written });
    } catch (error) {
      result.errors.push({ id, error: error instanceof Error ? error.message : String(error) });
    }
  }
  for (const id of dismiss) {
    const proposal = getConsolidationProposal(id, { db });
    if (!proposal || proposal.status !== "proposed") {
      result.errors.push({ id, error: proposal ? `proposal ${id} is already ${proposal.status}` : `no consolidation proposal ${id}` });
      continue;
    }
    setConsolidationProposalStatus(id, "dismissed", null, write);
    result.dismissed.push(id);
  }
  return result;
}
