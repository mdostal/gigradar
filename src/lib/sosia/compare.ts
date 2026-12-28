// GigRadar asks Sosia (so-07 of Sosia's twin-of-its-own epic, step 2 of
// "Moving out of GigRadar" in Sosia's docs/ARCHITECTURE.md).
//
// Behind `Config.sosia.enabled`. After a draft is written from GigRadar's
// own career graph, every requirement it matched is put to Sosia's `prove`,
// and every answer that differs from GigRadar's is written down. The draft
// itself never changes: GigRadar keeps using its own answer until the switch
// (so-15), which needs those differences to judge whether Sosia is ready.
//
// Sosia is reached through the command the owner configures (their own
// install, their own SOSIA_HOME in their own environment); nothing here
// knows where a twin lives or reads one.
import { execFile } from "node:child_process";
import { z } from "zod";
import type { DraftContent, SosiaConfig } from "../types.js";
import type { KnowledgeStatus } from "../career-graph/query.js";

/** What Sosia's `prove` answers about one skill. "unknown" never means no. */
export const SOSIA_ANSWERS = ["proven", "not proven yet", "unknown", "disputed", "denied by the owner"] as const;
export type SosiaAnswer = (typeof SOSIA_ANSWERS)[number];

const ProofSchema = z.object({ answer: z.enum(SOSIA_ANSWERS), link: z.string().optional() });
export type SosiaProof = z.infer<typeof ProofSchema>;

export interface SosiaClient {
  prove(skill: string): Promise<SosiaProof>;
}

export interface SosiaDifference {
  requirement: string;
  gigradar: KnowledgeStatus;
  sosia: SosiaAnswer;
  link?: string;
  /** The two would let a draft claim different things: one claims direct experience and the other does not, or Sosia holds a dispute or the owner's denial. */
  matters: boolean;
}

export type SosiaComparison =
  | { status: "asked"; asked: number; differences: SosiaDifference[] }
  | { status: "unavailable"; reason: string };

const DEFAULT_TIMEOUT_MS = 5000;

/** A message about Sosia being unreachable. Carries no output of Sosia's, which may hold the owner's material. */
export class SosiaUnavailableError extends Error {
  constructor(reason: string) {
    super(reason);
    this.name = "SosiaUnavailableError";
  }
}

/** Runs `<command> prove <skill>` and reads the JSON it prints. */
export function sosiaCommandClient(config: SosiaConfig): SosiaClient {
  const [file, ...args] = config.command;
  const timeout = config.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  return {
    prove: (skill) =>
      new Promise((resolve, reject) => {
        execFile(file!, [...args, "prove", skill], { timeout, maxBuffer: 4 * 1024 * 1024 }, (error, stdout) => {
          if (error) {
            const code = (error as NodeJS.ErrnoException).code;
            if (error.killed || error.signal) return reject(new SosiaUnavailableError(`timed out after ${timeout} ms`));
            if (code === "ENOENT") return reject(new SosiaUnavailableError("the configured command was not found"));
            return reject(new SosiaUnavailableError(`the command exited with code ${String(code ?? "unknown")}`));
          }
          let parsed: unknown;
          try {
            parsed = JSON.parse(stdout);
          } catch {
            return reject(new SosiaUnavailableError("it returned an answer GigRadar could not read"));
          }
          const proof = ProofSchema.safeParse(parsed);
          if (!proof.success) return reject(new SosiaUnavailableError("it returned an answer GigRadar could not read"));
          resolve(proof.data);
        });
      }),
  };
}

/** Whether GigRadar's status and Sosia's answer say the same thing. */
export function agrees(gigradar: KnowledgeStatus, sosia: SosiaAnswer): boolean {
  if (gigradar === "direct") return sosia === "proven";
  // Sosia has no transferable experience yet: on file but unproven is its nearest answer.
  if (gigradar === "cross_knowledge") return sosia === "not proven yet";
  return sosia === "unknown";
}

function matters(gigradar: KnowledgeStatus, sosia: SosiaAnswer): boolean {
  return sosia === "disputed" || sosia === "denied by the owner" || (gigradar === "direct") !== (sosia === "proven");
}

/** The requirements a staged draft matched, with GigRadar's own status for each (from `DraftContent.careerGraph`). */
export function draftRequirements(content: DraftContent): Array<{ requirement: string; status: KnowledgeStatus }> {
  const graph = content.careerGraph;
  if (!graph) return [];
  const seen = new Map<string, KnowledgeStatus>();
  for (const requirement of graph.direct) seen.set(requirement, "direct");
  for (const { to } of graph.crossKnowledge) if (!seen.has(to)) seen.set(to, "cross_knowledge");
  for (const requirement of graph.unknown) if (!seen.has(requirement)) seen.set(requirement, "unknown");
  return [...seen].map(([requirement, status]) => ({ requirement, status }));
}

/**
 * Asks Sosia about every requirement, all at once so a Sosia that is down
 * costs one timeout, not one per requirement. Any failed question makes the
 * whole comparison unavailable: half an answer is not compared.
 */
export async function compareWithSosia(
  requirements: ReadonlyArray<{ requirement: string; status: KnowledgeStatus }>,
  client: SosiaClient,
): Promise<SosiaComparison> {
  const results = await Promise.allSettled(requirements.map(({ requirement }) => client.prove(requirement)));
  const failed = results.find((result) => result.status === "rejected");
  if (failed) {
    const reason = failed.reason instanceof SosiaUnavailableError ? failed.reason.message : "it could not be asked";
    return { status: "unavailable", reason };
  }
  const differences: SosiaDifference[] = [];
  requirements.forEach(({ requirement, status }, index) => {
    const proof = (results[index] as PromiseFulfilledResult<SosiaProof>).value;
    if (agrees(status, proof.answer)) return;
    differences.push({ requirement, gigradar: status, sosia: proof.answer, ...(proof.link ? { link: proof.link } : {}), matters: matters(status, proof.answer) });
  });
  return { status: "asked", asked: requirements.length, differences };
}

/** What a draft records about asking Sosia. */
export function sosiaNote(comparison: SosiaComparison): NonNullable<DraftContent["sosia"]> {
  if (comparison.status === "unavailable") {
    return { asked: 0, differences: 0, note: `Sosia did not answer (${comparison.reason}). GigRadar used its own answer.` };
  }
  return { asked: comparison.asked, differences: comparison.differences.length };
}
