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
import { spawn } from "node:child_process";
import { z } from "zod";
import type { DraftContent, SosiaConfig } from "../types.js";
import type { KnowledgeStatus } from "../career-graph/query.js";

/** What Sosia's `prove` answers about one skill. "unknown" never means no. */
export const SOSIA_ANSWERS = ["proven", "not proven yet", "unknown", "disputed", "denied by the owner", "withdrawn"] as const;
export type SosiaAnswer = (typeof SOSIA_ANSWERS)[number];

/**
 * The parts of `prove`'s answer GigRadar reads. `evidence` is only read once
 * Sosia owns the records (switch.ts); each piece says whether it `counts`
 * toward the answer and which side it is on.
 */
export const ProofSchema = z.object({
  answer: z.enum(SOSIA_ANSWERS),
  link: z.string().optional(),
  skill: z.string().optional(),
  confirmed: z.boolean().optional(),
  evidence: z
    .array(z.object({ link: z.string(), says: z.string().optional(), stance: z.string().nullable().optional(), counts: z.boolean().optional(), setAside: z.boolean().optional() }))
    .optional(),
});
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
  | { status: "asked"; asked: number; differences: SosiaDifference[]; unanswered?: number; reason?: string }
  | { status: "unavailable"; reason: string };

const DEFAULT_TIMEOUT_MS = 5000;
const MAX_OUTPUT_BYTES = 4 * 1024 * 1024;
/** Questions in flight at once, so one draft never starts a dozen processes. */
export const SOSIA_CONCURRENCY = 3;

/**
 * The environment the command gets: what a process needs to start, Sosia's
 * own `SOSIA_*` settings and the names the owner lists in `Config.sosia.env`.
 * Never the rest of GigRadar's environment, which holds its secrets.
 */
const BASE_ENV = ["PATH", "HOME", "USER", "LOGNAME", "SHELL", "LANG", "LC_ALL", "LC_CTYPE", "TZ", "TMPDIR", "TEMP", "TMP", "SYSTEMROOT", "WINDIR", "COMSPEC", "PATHEXT", "USERPROFILE", "APPDATA", "LOCALAPPDATA"];

export function sosiaEnvironment(config: Pick<SosiaConfig, "env">, from: Readonly<Record<string, string | undefined>> = process.env): Record<string, string> {
  const wanted = new Set([...BASE_ENV, ...(config.env ?? [])].map((name) => name.toUpperCase()));
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(from)) {
    if (value !== undefined && (wanted.has(name.toUpperCase()) || name.startsWith("SOSIA_"))) env[name] = value;
  }
  return env;
}

/** A message about Sosia being unreachable. Carries no output of Sosia's, which may hold the owner's material. */
export class SosiaUnavailableError extends Error {
  /** The command's exit code, when it ran and failed. Sosia answers a command it does not know with 2 (its usage). */
  readonly exitCode?: number;
  constructor(reason: string, exitCode?: number) {
    super(reason);
    this.name = "SosiaUnavailableError";
    if (exitCode !== undefined) this.exitCode = exitCode;
  }
}

/**
 * Runs `<command> <args...>` and reads the JSON it prints. The wait is
 * GigRadar's own timer: when it runs out the answer is given up at once and
 * the command (its whole process group, where the platform has one) is sent
 * SIGKILL, which it cannot ignore.
 */
export function runSosiaCommand(config: SosiaConfig, args: readonly string[]): Promise<unknown> {
  const [file, ...base] = config.command ?? [];
  const timeout = config.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const env = sosiaEnvironment(config);
  const groups = process.platform !== "win32";
  return new Promise((resolve, reject) => {
    if (!file) return reject(new SosiaUnavailableError("no command is configured"));
    let settled = false;
    const settle = (outcome: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      outcome();
    };
    const child = spawn(file, [...base, ...args], { env: env as NodeJS.ProcessEnv, detached: groups, stdio: ["ignore", "pipe", "ignore"] });
    const kill = () => {
      try {
        if (groups && child.pid !== undefined) process.kill(-child.pid, "SIGKILL");
        else child.kill("SIGKILL");
      } catch {
        // Already gone.
      }
      // A grandchild that left the group may still hold stdout; let go so GigRadar can exit.
      child.stdout?.destroy();
      child.unref();
    };
    const timer = setTimeout(() => {
      kill();
      settle(() => reject(new SosiaUnavailableError(`timed out after ${timeout} ms`)));
    }, timeout);
    const chunks: Buffer[] = [];
    let size = 0;
    child.stdout!.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_OUTPUT_BYTES) {
        kill();
        return settle(() => reject(new SosiaUnavailableError("it returned an answer GigRadar could not read")));
      }
      chunks.push(chunk);
    });
    child.on("error", (error: NodeJS.ErrnoException) => {
      settle(() => reject(new SosiaUnavailableError(error.code === "ENOENT" ? "the configured command was not found" : "the command could not be started")));
    });
    // A grandchild still holding stdout delays "close"; GigRadar's timer still ends the wait.
    child.on("close", (code, signal) => {
      settle(() => {
        if (signal) return reject(new SosiaUnavailableError(`the command was stopped by ${signal}`));
        if (code !== 0) return reject(new SosiaUnavailableError(`the command exited with code ${String(code ?? "unknown")}`, code ?? undefined));
        try {
          resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
        } catch {
          reject(new SosiaUnavailableError("it returned an answer GigRadar could not read"));
        }
      });
    });
  });
}

/** Parses what Sosia printed, or says it could not be read (never repeating it). */
export function readSosia<T>(schema: z.ZodType<T>, value: unknown): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new SosiaUnavailableError("it returned an answer GigRadar could not read");
  return parsed.data;
}

/** Asks `<command> prove -- <skill>`. */
export function sosiaCommandClient(config: SosiaConfig): SosiaClient {
  return { prove: async (skill) => readSosia(ProofSchema, await runSosiaCommand(config, ["prove", "--", skill])) };
}

/** Whether GigRadar's status and Sosia's answer say the same thing. */
export function agrees(gigradar: KnowledgeStatus, sosia: SosiaAnswer): boolean {
  if (gigradar === "direct") return sosia === "proven";
  // Sosia has no transferable experience yet: on file but unproven is its nearest answer.
  if (gigradar === "cross_knowledge") return sosia === "not proven yet";
  // A withdrawn fact is no longer believed: not known either way, like unknown.
  return sosia === "unknown" || sosia === "withdrawn";
}

function matters(gigradar: KnowledgeStatus, sosia: SosiaAnswer): boolean {
  return sosia === "disputed" || sosia === "denied by the owner" || (gigradar === "direct") !== (sosia === "proven");
}

/**
 * The requirements a staged draft matched, with GigRadar's own status for
 * each (from `DraftContent.careerGraph`). `isSkill`, when given, keeps only
 * the skills: Sosia's `prove` looks up skills, so a domain or deployment
 * would always come back unknown and log a difference that is not one.
 */
export function draftRequirements(
  content: DraftContent,
  isSkill: (requirement: string) => boolean = () => true,
): Array<{ requirement: string; status: KnowledgeStatus }> {
  const graph = content.careerGraph;
  if (!graph) return [];
  const seen = new Map<string, KnowledgeStatus>();
  for (const requirement of graph.direct) seen.set(requirement, "direct");
  for (const { to } of graph.crossKnowledge) if (!seen.has(to)) seen.set(to, "cross_knowledge");
  for (const requirement of graph.unknown) if (!seen.has(requirement)) seen.set(requirement, "unknown");
  return [...seen].filter(([requirement]) => isSkill(requirement)).map(([requirement, status]) => ({ requirement, status }));
}

/**
 * Asks Sosia about every requirement, `SOSIA_CONCURRENCY` at a time. The
 * first failed question stops new ones from going out, so a Sosia that is
 * down costs one round of timeouts, not one per requirement. The answers
 * that did come back are still compared; `unanswered` says how many did not.
 */
export async function compareWithSosia(
  requirements: ReadonlyArray<{ requirement: string; status: KnowledgeStatus }>,
  client: SosiaClient,
): Promise<SosiaComparison> {
  const proofs: Array<SosiaProof | undefined> = new Array(requirements.length);
  let failure: unknown;
  let failed = false;
  let next = 0;
  const worker = async () => {
    while (!failed && next < requirements.length) {
      const index = next++;
      try {
        proofs[index] = await client.prove(requirements[index]!.requirement);
      } catch (error) {
        if (!failed) failure = error;
        failed = true;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(SOSIA_CONCURRENCY, requirements.length) }, worker));
  const reason = failure instanceof SosiaUnavailableError ? failure.message : "it could not be asked";
  const answered = proofs.filter((proof) => proof !== undefined).length;
  if (failed && answered === 0) return { status: "unavailable", reason };
  const differences: SosiaDifference[] = [];
  requirements.forEach(({ requirement, status }, index) => {
    const proof = proofs[index];
    if (!proof || agrees(status, proof.answer)) return;
    differences.push({ requirement, gigradar: status, sosia: proof.answer, ...(proof.link ? { link: proof.link } : {}), matters: matters(status, proof.answer) });
  });
  return { status: "asked", asked: answered, differences, ...(failed ? { unanswered: requirements.length - answered, reason } : {}) };
}

/** What a draft records about asking Sosia. */
export function sosiaNote(comparison: SosiaComparison): NonNullable<DraftContent["sosia"]> {
  if (comparison.status === "unavailable") {
    return { asked: 0, differences: 0, note: `Sosia did not answer (${comparison.reason}). GigRadar used its own answer.` };
  }
  if (comparison.unanswered) {
    const total = comparison.asked + comparison.unanswered;
    return {
      asked: comparison.asked,
      differences: comparison.differences.length,
      note: `Sosia answered ${comparison.asked} of ${total} questions (${comparison.reason}). GigRadar used its own answer.`,
    };
  }
  return { asked: comparison.asked, differences: comparison.differences.length };
}
