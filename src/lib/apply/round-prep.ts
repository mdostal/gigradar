// The prep packet for one interview round (#298). The per-gig packet
// (prep.ts) is written once, before applying; this one is written per
// round, for the kind of round it is and the people it is with, and it
// carries forward what the earlier rounds of the same application left
// behind: the applicant's notes, how each round ended, and what was asked.
//
// The carried-forward section is built here in code from the stored rounds
// and returned as it is, so it is never a model's retelling of the notes.
// The same text goes into the prompt, so the generated part builds on it.
import { NoOutputGeneratedError, Output, type TextPart, generateText } from "ai";
import { z } from "zod";
import { createAiSdkModel, generateHarnessObject, toHarnessContentBlocks } from "../config/llm-client.js";
import type { LlmCredential } from "../config/env-store.js";
import { listImprovements } from "../store/interview-evaluations.js";
import { getGig, type DbOption } from "../store/gigs.js";
import { getInterviewRound, listInterviewRounds, saveRoundPrep } from "../store/interview-rounds.js";
import type { RoundOutcome, RoundType, StoredInterviewRound } from "../store/interview-rounds.js";
import type { ApplyProfileConfig, Config, Gig, Profile } from "../types.js";
import { buildApplicantDataBlock, buildGigDataBlock } from "./draft.js";
import { ROUND_TYPE_LABELS } from "./interview-rounds.js";
import { formatInZone } from "./zoned-time.js";

const ROUND_PREP_TOOL_NAME = "report_round_prep";

const RoundPrepSchema = z.object({
  focus: z.string().describe("Two or three sentences: what this round is most likely to test, given its type, the people it is with, and what earlier rounds covered."),
  likelyQuestions: z.array(z.string()).describe("Questions this round is likely to ask, for this type of round and this listing. Do not repeat a question an earlier round already asked unless it was left unanswered or went badly."),
  talkingPoints: z.array(z.string()).describe("Points from the applicant's real profile worth making in this round."),
  followUps: z.array(z.string()).describe("Things earlier rounds left open that this round should pick up: a question that had no good answer, a concern the applicant noted, something promised. Empty when there were no earlier rounds or they left nothing open."),
  questionsToAsk: z.array(z.string()).describe("Questions for the applicant to ask the people in this round."),
});

export function learningSummary(round: StoredInterviewRound, opts: DbOption = {}) {
  const rounds = earlierRounds(round, listInterviewRounds({ gigKey: round.gigKey }, opts));
  const ids = new Set(rounds.map(r => r.id));
  const items = ids.size ? listImprovements({ roundIds: [...ids] }, opts) : [];
  const active = items
    .filter(item => item.handoffStatus === "new" || item.handoffStatus === "sent_to_suada")
    .map(item => item.conceptTopic + " — " + (item.correction ?? item.suggestedFix));
  const topFixes = [...new Set(active)].slice(0, 3);
  // Topics a lesson can be started on before this round (PANT-4336); only the topic goes to Kuebiko.
  const practiceTopics = [...new Set(items
    .filter(item => item.handoffStatus === "new" || item.handoffStatus === "sent_to_suada")
    .map(item => item.conceptTopic.trim()).filter(Boolean))].slice(0, 3);
  const verifiedGaps = [...new Set(items.filter(item => item.verifiedAt && item.handoffStatus === "closed")
    .map(item => "Gap Closed (Verified in Suada) · " + item.conceptTopic))];
  return {
    ...(topFixes.length && { topFixes }),
    ...(verifiedGaps.length && { verifiedGaps }),
    ...(practiceTopics.length && { practiceTopics }),
  };
}

// A write-back may arrive after the packet was generated.
export function refreshLearning(round: StoredInterviewRound) {
  if (!round.prep || typeof round.prep !== "object") return round;
  const prep = { ...round.prep } as Partial<RoundPrepContent>;
  delete prep.topFixes;
  delete prep.verifiedGaps;
  delete prep.practiceTopics;
  return { ...round, prep: { ...prep, ...learningSummary(round) } };
}

/** What one earlier round left behind, as stored. */
export interface CarriedRound {
  roundId: number;
  type: RoundType;
  startsAt: string | null;
  timeZone: string | null;
  outcome: RoundOutcome | null;
  notes: string | null;
  questions: Array<{ question: string; answer: string | null }>;
}

export interface RoundPrepContent {
  topFixes?: string[];
  verifiedGaps?: string[];
  /** Open gap topics from earlier rounds, for "Practise this" (PANT-4336). */
  practiceTopics?: string[];
  focus: string;
  likelyQuestions: string[];
  talkingPoints: string[];
  followUps: string[];
  questionsToAsk: string[];
  /** Earlier rounds of the same application, oldest first, copied from the store. */
  carriedForward: CarriedRound[];
}

/**
 * The rounds of the same application that came before `round`: by start
 * time when both have one, otherwise by the order they were recorded.
 * Cancelled rounds are left out; they did not happen.
 */
export function earlierRounds(round: StoredInterviewRound, all: readonly StoredInterviewRound[]): StoredInterviewRound[] {
  return all
    .filter((other) => other.id !== round.id && other.gigKey === round.gigKey && other.outcome !== "cancelled")
    .filter((other) => (other.startsAt && round.startsAt ? other.startsAt < round.startsAt : other.id < round.id))
    .sort((a, b) => (a.startsAt && b.startsAt ? a.startsAt.localeCompare(b.startsAt) : a.id - b.id));
}

/** The carried-forward section for a round: what its earlier rounds recorded. */
export function carryForward(round: StoredInterviewRound, all: readonly StoredInterviewRound[]): CarriedRound[] {
  return earlierRounds(round, all).map((r) => ({
    roundId: r.id,
    type: r.type,
    startsAt: r.startsAt,
    timeZone: r.timeZone,
    outcome: r.outcome,
    notes: r.notes,
    questions: r.questions.map((q) => ({ question: q.question, answer: q.answer })),
  }));
}

function when(startsAt: string | null, timeZone: string | null): string {
  return startsAt && timeZone ? formatInZone(startsAt, timeZone) : "not scheduled";
}

function roundBlock(round: StoredInterviewRound): string {
  const people = round.people.map((p) => [p.name, p.title, p.email].filter(Boolean).join(", ")).filter(Boolean);
  return [
    "THE ROUND TO PREPARE FOR:",
    `Type: ${ROUND_TYPE_LABELS[round.type]}`,
    `When: ${when(round.startsAt, round.timeZone)}`,
    `With: ${people.length ? people.join("; ") : "not recorded"}`,
    ...(round.notes ? [`The applicant's notes on this round: ${round.notes}`] : []),
  ].join("\n");
}

function carriedBlock(carried: readonly CarriedRound[]): string {
  if (carried.length === 0) return "EARLIER ROUNDS: none recorded. This is the first round on file for this application.";
  const lines = ["EARLIER ROUNDS OF THIS APPLICATION (the applicant's own record, oldest first):"];
  carried.forEach((r, i) => {
    lines.push(`Round ${i + 1}: ${ROUND_TYPE_LABELS[r.type]}, ${when(r.startsAt, r.timeZone)}, outcome: ${r.outcome ?? "not recorded"}`);
    lines.push(`  Notes: ${r.notes ?? "none"}`);
    for (const q of r.questions) lines.push(`  Asked: ${q.question}\n    Answered: ${q.answer ?? "(no answer recorded)"}`);
  });
  return lines.join("\n");
}

/**
 * Generates the prep packet for one round with a single model call.
 * `allRounds` is every round of the same application; the earlier ones are
 * carried forward. Throws when the model returns no structured result;
 * never returns a placeholder packet.
 */
export async function generateRoundPrep(
  gig: Gig,
  round: StoredInterviewRound,
  allRounds: readonly StoredInterviewRound[],
  profile: Profile,
  applyProfile: ApplyProfileConfig | undefined,
  credential: LlmCredential,
): Promise<RoundPrepContent> {
  const carriedForward = carryForward(round, allRounds);
  const contentBlocks: TextPart[] = [
    {
      type: "text",
      text:
        "Prepare this person for one specific interview round, using only the real applicant data, gig data and " +
        "round record below. Report what this round is likely to test (focus), likely questions for this type of " +
        "round, talking points drawn from the applicant's real profile, what earlier rounds left open (followUps), " +
        "and questions the applicant should ask the people in this round. Build on the earlier rounds: do not " +
        "repeat what they already covered well, and pick up what they left open. Never invent experience, skills, " +
        "requirements, people or facts about the company that are not stated below; when the round's type or " +
        "people are not recorded, say so instead of assuming. Omit any private compensation figures.",
    },
    { type: "text", text: buildApplicantDataBlock(profile, { ...applyProfile, email: "", rateAnchor: undefined }) },
    { type: "text", text: buildGigDataBlock(gig) },
    { type: "text", text: roundBlock(round) },
    { type: "text", text: carriedBlock(carriedForward) },
    { type: "text", text: `Now report the complete result via the ${ROUND_PREP_TOOL_NAME} structured output.` },
  ];

  let parsed: z.infer<typeof RoundPrepSchema>;
  if (credential.kind === "claude-code-harness") {
    parsed = await generateHarnessObject(RoundPrepSchema, toHarnessContentBlocks(contentBlocks));
  } else {
    const result = await generateText({
      model: createAiSdkModel(credential),
      messages: [{ role: "user", content: contentBlocks }],
      output: Output.object({ schema: RoundPrepSchema, name: ROUND_PREP_TOOL_NAME }),
    });
    try {
      parsed = result.output;
    } catch (e) {
      if (e instanceof NoOutputGeneratedError) {
        throw new Error("gigradar: the model's response did not include the expected structured round-prep result.");
      }
      throw e;
    }
  }

  return {
    focus: parsed.focus,
    likelyQuestions: parsed.likelyQuestions,
    talkingPoints: parsed.talkingPoints,
    followUps: carriedForward.length ? parsed.followUps : [],
    questionsToAsk: parsed.questionsToAsk,
    carriedForward,
  };
}

/**
 * Generates the prep packet for a stored round and saves it on that round,
 * replacing the one it had. The dashboard action and the MCP tool both call
 * this.
 */
export async function prepareRound(
  roundId: number,
  config: Pick<Config, "profile" | "applyProfile">,
  credential: LlmCredential,
  opts: DbOption & { now?: string } = {},
): Promise<StoredInterviewRound<RoundPrepContent>> {
  const round = getInterviewRound(roundId, opts);
  if (!round) throw new Error(`No interview round with id ${roundId}`);
  const gig = getGig(round.gigKey, opts);
  if (!gig) throw new Error(`No gig found with key "${round.gigKey}"`);
  const prep = await generateRoundPrep(gig, round, listInterviewRounds({ gigKey: round.gigKey }, opts), config.profile, config.applyProfile, credential);
  Object.assign(prep, learningSummary(round, opts));
  saveRoundPrep(roundId, prep, opts);
  return getInterviewRound(roundId, opts) as StoredInterviewRound<RoundPrepContent>;
}
