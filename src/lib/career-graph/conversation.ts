// Career interviews over a conversation engine (PANT-3926): a voice call or
// a plain text exchange holds the conversation, GigRadar keeps the record.
//
// - GigRadar owns the career graph, its gaps, which question comes next and
//   saving the answers (live-interview.ts). Nothing here picks a question or
//   writes to the graph directly: every reply goes through
//   continueCareerInterview(), the function behind continue_career_interview.
// - A conversation engine owns the call: speaking the question, hearing the
//   reply, its own follow-up phrasing and the transcript. It plugs in through
//   the ConversationEngine adapter below, registered at runtime by whatever
//   installs it (a plugin). Core names no engine; the built-in text engine
//   runs the same interview with no voice engine installed.
// - Each reply is saved in its own transaction as it comes, so a hang-up (or
//   an engine that fails mid-call) loses nothing already said. The interview
//   is paused at the question it was on, and the next call on the same node
//   resumes there.
import type { CareerNodeKind, InterviewControl } from "../store/career-graph.js";
import { CAREER_NODE_KINDS, INTERVIEW_CONTROLS, parseVoiceTranscript } from "../store/career-graph.js";
import type { InterviewConfirmation, InterviewModality, InterviewProposal, InterviewSession } from "../store/career-interviews.js";
import { getInterviewSession, listInterviewSessions } from "../store/career-interviews.js";
import type { DbOption } from "../store/gigs.js";
import {
  completeCareerInterview,
  continueCareerInterview,
  decideInterviewProposals,
  pauseCareerInterview,
  resumeCareerInterview,
  startCareerInterview,
  type InterviewExtraction,
  type InterviewQuestion,
  type InterviewState,
} from "./live-interview.js";

// ---------------------------------------------------------------- the adapter

/** One question put to the owner. */
export interface ConversationTurn {
  sessionId: number;
  question: InterviewQuestion;
  /** A conflict: the readings on file to choose between (also on `question.choices`). */
  choices?: string[];
  /** Facts from earlier replies still waiting for the owner's confirm or reject. */
  pendingProposals: InterviewProposal[];
}

/** What the owner said back. */
export type ConversationReply =
  | {
      kind: "answer";
      /** The owner's words: a voice transcript, or typed text. */
      text: string;
      /** For a question with `choices`: the reading the owner picked. Kept with their words. */
      choice?: string;
      /** What the engine read out of the reply; saved as `proposed` until the owner confirms it. */
      extracted?: InterviewExtraction;
      /** The owner confirmed (ids, or "all" pending) or rejected proposals during the call. */
      confirm?: "all" | number[];
      reject?: number[];
      /** The project, role or employer a question with no node was about. */
      attachTo?: { kind: CareerNodeKind; name: string };
      /** No follow-up on this facet: go to the next gap. */
      moveOn?: boolean;
    }
  | { kind: "skip" }
  | { kind: "control"; control: InterviewControl }
  /** The call ended. Whatever the owner said before it is saved; the interview pauses at its question. */
  | { kind: "hangup"; text?: string; extracted?: InterviewExtraction };

export interface ConversationOpening {
  sessionId: number;
  topic: string;
  /** What the graph already holds on the topic, to read to the owner first. */
  brief: string;
  resumed: boolean;
}

export interface CallOutcome {
  sessionId: number;
  status: "completed" | "paused";
  /** Why the call ended. */
  reason: "covered" | "wrap_up" | "hangup" | "engine_error" | "question_limit" | "no_progress";
  /** One line per graph change this call made. */
  savedToGraph: string[];
  /** Facts still waiting for the owner's confirm or reject. */
  pendingProposals: InterviewProposal[];
  /** The question the paused interview waits on; the next call asks it first. */
  nextQuestion: InterviewQuestion | null;
  /** How many replies the call passed on. */
  replies: number;
  error?: string;
}

/**
 * A conversation engine: whatever holds the call with the owner. `ask` puts
 * one question and resolves with the owner's reply; it may run its own
 * follow-ups and pass back what it read out of the answer as `extracted`.
 * Throwing from `ask` is treated as a dropped call.
 */
export interface ConversationEngine {
  id: string;
  /** `voice` replies are passed as transcripts (fillers dropped, spoken controls read); `text` replies as typed answers. */
  modality: Exclude<InterviewModality, "mixed">;
  open?(call: ConversationOpening): void | Promise<void>;
  ask(turn: ConversationTurn): ConversationReply | Promise<ConversationReply>;
  /** Tells the owner something (what was saved, what is waiting); no reply expected. */
  say?(text: string): void | Promise<void>;
  close?(outcome: CallOutcome): void | Promise<void>;
}

const engines = new Map<string, ConversationEngine>();

/** Makes an engine available by id. A plugin calls this when it is installed; registering an id again replaces it. */
export function registerConversationEngine(engine: ConversationEngine): void {
  if (!engine.id?.trim()) throw new Error("A conversation engine needs an id");
  engines.set(engine.id, engine);
}

export function unregisterConversationEngine(id: string): boolean {
  return engines.delete(id);
}

export function listConversationEngines(): Array<Pick<ConversationEngine, "id" | "modality">> {
  return [...engines.values()].map(({ id, modality }) => ({ id, modality }));
}

/** The engine with this id, or with no id the first voice engine registered. Null when there is none. */
export function getConversationEngine(id?: string): ConversationEngine | null {
  if (id !== undefined) return engines.get(id) ?? null;
  return [...engines.values()].find((engine) => engine.modality === "voice") ?? null;
}

// ---------------------------------------------------------------- the text engine

export interface TextConversationIo {
  /** Shows the prompt and resolves with the owner's line, or null when input ends (read as a hang-up). */
  read(prompt: string): Promise<string | null>;
  write(text: string): void;
}

const TEXT_COMMANDS: Record<string, ConversationReply> = {
  "/skip": { kind: "skip" },
  "/next": { kind: "control", control: "keep_going" },
  "/skip-chapter": { kind: "control", control: "skip_chapter" },
  "/wrap": { kind: "control", control: "wrap_up" },
  "/hangup": { kind: "hangup" },
};

/** `project: Billing rewrite` names the node an answer to a question with no node is about. */
function readAttach(line: string): { kind: CareerNodeKind; name: string } | undefined {
  const match = /^([a-z_]+)\s*:\s*(.+)$/i.exec(line.trim());
  const kind = match?.[1]!.toLowerCase();
  return match && (CAREER_NODE_KINDS as readonly string[]).includes(kind!) ? { kind: kind as CareerNodeKind, name: match[2]!.trim() } : undefined;
}

/**
 * The built-in text engine: the same interview, typed. A line is the answer;
 * for a question with choices, its number picks that reading. A question
 * with no node yet first asks what the answer is about (`project: Name`).
 * `/skip`, `/next`, `/skip-chapter`, `/wrap` and `/hangup` (or the end of
 * input) steer it.
 */
export function createTextConversationEngine(io: TextConversationIo, id = "text"): ConversationEngine {
  return {
    id,
    modality: "text",
    open: (call) => io.write(`${call.resumed ? "Picking up" : "Interview"}: ${call.topic}\n${call.brief}`),
    say: (text) => io.write(text),
    async ask(turn) {
      const options = turn.choices?.length ? `\n${turn.choices.map((choice, i) => `  ${i + 1}. ${choice}`).join("\n")}` : "";
      const line = await io.read(`${turn.question.text}${options}\n> `);
      if (line === null) return { kind: "hangup" };
      const text = line.trim();
      if (TEXT_COMMANDS[text]) return TEXT_COMMANDS[text]!;
      const picked = /^\d+$/.test(text) ? turn.choices?.[Number(text) - 1] : undefined;
      if (picked) return { kind: "answer", text: picked, choice: picked };
      if (!text) return { kind: "skip" };
      if (turn.question.nodeId !== null) return { kind: "answer", text };
      const about = await io.read(`What is that about? Name it as kind: name (${["project", "employer", "role", "client"].join(", ")}…)\n> `);
      if (about === null || about.trim() === "/hangup") return { kind: "hangup", text };
      if (TEXT_COMMANDS[about.trim()]) return TEXT_COMMANDS[about.trim()]!;
      const attachTo = readAttach(about);
      return attachTo ? { kind: "answer", text, attachTo } : { kind: "answer", text };
    },
    close: (outcome) =>
      io.write(
        outcome.status === "paused"
          ? `Paused. ${outcome.pendingProposals.length} fact(s) wait for your confirmation; the next call picks up at the same question.`
          : `Done. ${outcome.pendingProposals.length} fact(s) wait for your confirmation.`,
      ),
  };
}

// ---------------------------------------------------------------- the call

export interface CareerInterviewCallInput {
  /** The engine itself, or the id of a registered one. With none, the first registered voice engine. */
  engine?: ConversationEngine | string;
  /** The project or employer to interview about. */
  nodeId?: number;
  /** Free text when there is no node id ("the billing rewrite"). */
  topic?: string;
  /** Resume this interview instead. */
  resumeSessionId?: number;
  /** `staged` (default): extracted facts stay `proposed` until the owner confirms them. */
  confirmation?: InterviewConfirmation;
  /** Pause after this many replies (the next call picks up there). */
  maxReplies?: number;
}

/** The open interview on exactly this node, most recently touched first: a call on the same node continues it. */
function openInterviewOn(nodeId: number, opts: DbOption): InterviewSession | null {
  return (
    listInterviewSessions({}, opts).find(
      (session) => session.status !== "completed" && session.chapters.length === 0 && session.focusNodeIds[0] === nodeId,
    ) ?? null
  );
}

function resolveEngine(engine: CareerInterviewCallInput["engine"]): ConversationEngine {
  if (typeof engine === "object") return engine;
  const found = getConversationEngine(engine);
  if (!found) {
    throw new Error(
      engine === undefined
        ? "No voice conversation engine is registered: pass a text engine (createTextConversationEngine) to run the interview by text."
        : `No conversation engine registered as "${engine}"`,
    );
  }
  return found;
}

function opening(input: CareerInterviewCallInput, modality: InterviewModality, opts: DbOption): { state: InterviewState; resumed: boolean } {
  if (input.resumeSessionId !== undefined) return { state: resumeCareerInterview(input.resumeSessionId, opts), resumed: true };
  const open = input.nodeId !== undefined ? openInterviewOn(input.nodeId, opts) : null;
  if (open) return { state: resumeCareerInterview(open.id, opts), resumed: true };
  if (input.nodeId === undefined && !input.topic?.trim()) throw new Error("Give the project or employer to interview about (nodeId or topic), or resumeSessionId");
  return {
    state: startCareerInterview({ nodeId: input.nodeId, topic: input.topic, origin: "owner", modality, confirmation: input.confirmation }, opts),
    resumed: false,
  };
}

/** How many times in a row the same question may come back before the call pauses. */
const MAX_REPEATS = 3;

const proposalLines = (proposals: InterviewProposal[]) =>
  proposals.length ? [`To confirm: ${proposals.map((proposal) => `${proposal.label} (#${proposal.id})`).join("; ")}`] : [];

/**
 * Runs a career interview on one project or employer over a conversation
 * engine: opens it (or picks up the open one on that node, or the given
 * session) with what the graph already holds, then asks each question and
 * passes each reply through continueCareerInterview(). Stops when the topic
 * is covered or the owner wraps up (completed), or on a hang-up, a failed
 * engine or `maxReplies` (paused at the question, nothing said is lost).
 */
export async function runCareerInterviewCall(input: CareerInterviewCallInput, opts: DbOption = {}): Promise<CallOutcome> {
  const engine = resolveEngine(input.engine);
  const { state, resumed } = opening(input, engine.modality, opts);
  const sessionId = state.session.id;
  const savedToGraph: string[] = [];
  let pending = state.pendingProposals ?? [];
  let question = state.question;
  let replies = 0;

  const finish = async (status: CallOutcome["status"], reason: CallOutcome["reason"], error?: string): Promise<CallOutcome> => {
    if (status === "completed" && getInterviewSession(sessionId, opts)?.status !== "completed") {
      pending = completeCareerInterview({ sessionId }, opts).pendingProposals;
    }
    if (status === "paused" && getInterviewSession(sessionId, opts)?.status === "active") pauseCareerInterview(sessionId, opts);
    const outcome: CallOutcome = { sessionId, status, reason, savedToGraph, pendingProposals: pending, nextQuestion: status === "paused" ? question : null, replies };
    if (error) outcome.error = error;
    try {
      await engine.close?.(outcome);
    } catch (e) {
      // Everything is saved by now: a failing close does not lose the outcome.
      outcome.error ??= (e as Error).message;
    }
    return outcome;
  };

  try {
    await engine.open?.({ sessionId, topic: state.session.topic, brief: state.brief?.text ?? "", resumed });
  } catch (e) {
    return finish("paused", "engine_error", (e as Error).message);
  }

  let lastText: string | null = null;
  let repeats = 0;
  while (question) {
    if (input.maxReplies !== undefined && replies >= input.maxReplies) return finish("paused", "question_limit");
    repeats = question.text === lastText ? repeats + 1 : 0;
    lastText = question.text;
    // The same question over and over: nothing the engine sends moves it on.
    if (repeats >= MAX_REPEATS) return finish("paused", "no_progress");
    let reply: ConversationReply;
    try {
      reply = await engine.ask({ sessionId, question, choices: question.choices, pendingProposals: pending });
    } catch (e) {
      return finish("paused", "engine_error", (e as Error).message);
    }
    if (reply.kind === "control" && !(INTERVIEW_CONTROLS as readonly string[]).includes(reply.control)) {
      return finish("paused", "engine_error", `Unknown control from the engine: ${String(reply.control)}`);
    }
    const raw = reply.kind === "answer" || reply.kind === "hangup" ? reply.text?.trim() ?? "" : "";
    // Only fillers ("um, uh") is nothing said.
    const said = raw && engine.modality === "voice" && !parseVoiceTranscript(raw).text && !parseVoiceTranscript(raw).control ? "" : raw;
    if (reply.kind === "hangup" && !said) return finish("paused", "hangup");

    const picked = reply.kind === "answer" ? reply.choice?.trim() : undefined;
    const words = picked && !said.includes(picked) ? (said ? `${picked}. ${said}` : picked) : said;
    if (reply.kind === "answer" && !words) {
      // Nothing said: a confirm/reject still goes through, then the same question comes back.
      if (reply.confirm?.length || reply.reject?.length) {
        try {
          pending = decideInterviewProposals({ sessionId, confirm: reply.confirm, reject: reply.reject }, opts).pending;
        } catch (e) {
          return finish("paused", "engine_error", (e as Error).message);
        }
        repeats = -1;
      }
      continue;
    }
    let result: ReturnType<typeof continueCareerInterview>;
    try {
      result = continueCareerInterview(
        {
          sessionId,
          ...(words ? (engine.modality === "voice" ? { transcript: words } : { answer: words }) : {}),
          ...(reply.kind === "skip" ? { skip: true } : {}),
          ...(reply.kind === "control" ? { control: reply.control } : {}),
          ...(reply.kind === "answer" || reply.kind === "hangup" ? { extracted: reply.extracted } : {}),
          ...(reply.kind === "answer" ? { confirm: reply.confirm, reject: reply.reject, attachTo: reply.attachTo, moveOn: reply.moveOn } : {}),
        },
        opts,
      );
    } catch (e) {
      // A reply the interview refuses: what was said before it is saved; stop here.
      return finish("paused", "engine_error", (e as Error).message);
    }
    replies++;
    savedToGraph.push(...result.savedToGraph);
    pending = result.pendingProposals;
    question = result.question;
    if (result.completed) return finish("completed", "wrap_up");
    if (reply.kind === "hangup") return question ? finish("paused", "hangup") : finish("completed", "covered");
    const told = [...result.savedToGraph, ...proposalLines(result.proposals)];
    if (told.length) {
      try {
        await engine.say?.(told.join("\n"));
      } catch (e) {
        return finish("paused", "engine_error", (e as Error).message);
      }
    }
  }
  return finish("completed", "covered");
}
