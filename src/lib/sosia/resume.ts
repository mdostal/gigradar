// The tailored resume once Sosia owns the career records (PANT-4258, the
// so-25 follow-up). The resume engine (documents/tailored-resume.ts) reads a
// career graph; after the switch that graph is no longer GigRadar's. So the
// resume asks Sosia one door question about the listing, `<command> resume
// -- <text>`, and Sosia answers with the facts behind a resume for it: what
// the listing names, the work behind that, and the evidence that backs each.
// It is an answer about the listing, never a copy of the twin.
//
// The answer is loaded into a graph of its own, in memory, that lives only as
// long as one resume, and the engine runs over it unchanged. Every line is
// then cited to Sosia (`sosia:fact/<id>`), not to GigRadar's tables. Like
// drafts (D5), there is no fallback: if Sosia does not answer, no resume.
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import {
  addCareerEvidence,
  CAREER_EDGE_RELATIONS,
  CAREER_EVIDENCE_KINDS,
  CAREER_EVIDENCE_STANCES,
  CAREER_NODE_KINDS,
  linkCareerNodes,
  upsertCareerNode,
  upsertSkillVersion,
  type CareerEdgeRelation,
  type CareerEvidenceKind,
  type CareerEvidenceStance,
  type CareerNodeKind,
} from "../store/career-graph.js";
import { openIsolatedDb } from "../store/db.js";
import type { Config, Gig, SosiaConfig } from "../types.js";
import { readSosia, runSosiaCommand, SosiaUnavailableError } from "./compare.js";
import { checkSosiaSwitch, NAMED_TEXT_LIMIT, readSosiaSwitch, SosiaOwnsCareerFactsError, type DraftFactsOptions } from "./switch.js";

const FACT = /^sosia:fact\/(\d+)$/;
const text = z.string().nullable().optional();

/** What `sosia resume` prints. Anything else is not read. */
export const ResumeAnswerSchema = z.object({
  facts: z.array(
    z.object({
      link: z.string().regex(FACT),
      kind: z.string(),
      name: z.string(),
      start: text,
      end: text,
      url: text,
      versions: z.array(z.object({ version: z.string(), start: text, end: text })).default([]),
      evidence: z
        .array(
          z.object({
            link: z.string(),
            from: z.string(),
            answer: z.boolean().optional(),
            stance: z.string().nullable().optional(),
            ownerConfirmed: z.boolean().optional(),
            says: z.string(),
          }),
        )
        .default([]),
    }),
  ),
  edges: z.array(z.object({ from: z.string().regex(FACT), to: z.string().regex(FACT), relation: z.string() })),
});
export type SosiaResumeAnswer = z.infer<typeof ResumeAnswerSchema>;

export interface SosiaResumeClient {
  /** `<command> resume -- <text>`: the facts behind a resume for the text. */
  resume(text: string): Promise<SosiaResumeAnswer>;
}

export function sosiaResumeClient(config: SosiaConfig): SosiaResumeClient {
  return { resume: async (listing) => readSosia(ResumeAnswerSchema, await runSosiaCommand(config, ["resume", "--", listing])) };
}

/** Sosia's answer as a career graph the resume engine reads, and how to cite each of its facts. The caller closes `db`. */
export interface SosiaResumeFacts {
  db: DatabaseSync;
  cite: (nodeId: number) => string;
  /** When Sosia took the records over, for the resume's note. */
  since: string;
}

// A passed test (Sosia's `test`) is something to show, as a repo is; a kind GigRadar does not know is read as a document.
const evidenceKind = (from: string): CareerEvidenceKind =>
  from === "test" ? "repo" : (CAREER_EVIDENCE_KINDS as readonly string[]).includes(from) ? (from as CareerEvidenceKind) : "document";
const stanceOf = (stance: string | null | undefined): CareerEvidenceStance | null =>
  stance && (CAREER_EVIDENCE_STANCES as readonly string[]).includes(stance) ? (stance as CareerEvidenceStance) : null;

/**
 * Loads Sosia's answer into a new in-memory graph. Facts, links and evidence
 * are written as Sosia gave them; a kind or relation GigRadar does not know
 * is left out. An owner's answer keeps the `answer:` source the engine reads
 * (it backs the graph, it is never a bullet), followed by Sosia's link.
 */
export function sosiaResumeGraph(answer: SosiaResumeAnswer, since = "the switch"): SosiaResumeFacts {
  const db = openIsolatedDb();
  const links = new Map<number, string>();
  const ids = new Map<string, number>();
  try {
    for (const fact of answer.facts) {
      if (!(CAREER_NODE_KINDS as readonly string[]).includes(fact.kind) || !fact.name.trim()) continue;
      const attributes = { start: fact.start?.trim() || null, end: fact.end?.trim() || null, url: fact.url?.trim() || null };
      const node = upsertCareerNode({ kind: fact.kind as CareerNodeKind, name: fact.name, attributes }, { db });
      if (!links.has(node.id)) links.set(node.id, fact.link);
      ids.set(fact.link, node.id);
      if (node.kind === "skill") for (const { version, start, end } of fact.versions) if (version.trim()) upsertSkillVersion({ skillId: node.id, version, start, end }, { db });
      for (const piece of fact.evidence) {
        if (!piece.says.trim()) continue;
        addCareerEvidence(
          { nodeId: node.id },
          { sourceKind: evidenceKind(piece.from), source: piece.answer ? `answer:${piece.link}` : piece.link, passage: piece.says, stance: stanceOf(piece.stance), ownerConfirmed: piece.ownerConfirmed === true },
          { db },
        );
      }
    }
    for (const edge of answer.edges) {
      const fromId = ids.get(edge.from);
      const toId = ids.get(edge.to);
      if (fromId === undefined || toId === undefined || fromId === toId || !(CAREER_EDGE_RELATIONS as readonly string[]).includes(edge.relation)) continue;
      if (edge.relation === "cross_knowledge" || edge.relation === "transfers_to") continue;
      linkCareerNodes({ fromId, toId, relation: edge.relation as CareerEdgeRelation }, { db });
    }
  } catch (error) {
    db.close();
    throw error;
  }
  return { db, since, cite: (nodeId) => links.get(nodeId) ?? `sosia:fact/unknown-${nodeId}` };
}

export interface ResumeFactsOptions extends DraftFactsOptions {
  /** Overrides the client built from `config.sosia.command` (tests). */
  resumeClient?: SosiaResumeClient;
}

/**
 * The career graph a tailored resume is built from. Undefined while GigRadar
 * owns the records: the resume reads its own tables. Once Sosia owns them
 * (asked now; the last answer stands when Sosia cannot be asked), the graph
 * is Sosia's answer for this listing, or the resume stops with
 * SosiaOwnsCareerFactsError before anything is saved. The caller closes `db`.
 */
export async function resumeCareerFacts(
  gig: Pick<Gig, "title" | "description">,
  config: Pick<Config, "sosia">,
  opts: ResumeFactsOptions = {},
): Promise<SosiaResumeFacts | undefined> {
  const settings = config.sosia?.enabled ? config.sosia : undefined;
  const state = settings ? (await checkSosiaSwitch(settings, opts)).state : readSosiaSwitch(opts);
  if (state?.mode !== "own") return undefined;
  const since = state.switchedAt ?? "the switch";
  if (!settings) throw new SosiaOwnsCareerFactsError(since, "the Sosia setting is off", "tailored resume");
  let answer: SosiaResumeAnswer;
  try {
    const listing = [gig.title, gig.description ?? ""].join("\n").slice(0, NAMED_TEXT_LIMIT);
    answer = await (opts.resumeClient ?? sosiaResumeClient(settings)).resume(listing);
  } catch (error) {
    throw new SosiaOwnsCareerFactsError(since, error instanceof SosiaUnavailableError ? error.message : "its answer could not be used", "tailored resume");
  }
  return sosiaResumeGraph(answer, since);
}
