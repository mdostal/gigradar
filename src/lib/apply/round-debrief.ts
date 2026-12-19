// After a round: how it went and what was asked (#298). The questions stay
// on the round, so the next round's prep can carry them forward, and every
// question recorded with the applicant's answer is saved to answer memory,
// where the apply engine and later prep recall it.
import { getDb, getInterviewRound, saveRoundQuestion, updateInterviewRound, withTransaction } from "../store/index.js";
import type { RoundOutcome, StoredInterviewRound } from "../store/index.js";
import type { DbOption } from "../store/gigs.js";
import { normalizeTopic, rememberAnswer } from "./answer-memory.js";
import { updateRound, type SavedRound } from "./interview-rounds.js";

export interface DebriefQuestion {
  question: string;
  /** What the applicant answered. Without it the question is kept on the round only: answer memory holds answers. */
  answer?: string | null;
  /** The answer-memory topic to save under. Defaults to one derived from the question. */
  topic?: string | null;
}

export interface DebriefInput {
  /** How it went, in the applicant's words. */
  notes?: string | null;
  outcome?: RoundOutcome | null;
  questions?: DebriefQuestion[];
}

export interface DebriefResult extends SavedRound {
  /** Answer-memory topics written by this debrief. */
  remembered: string[];
}

/**
 * The topic an interview answer is saved under when none is given:
 * "interview-" plus the question's first meaningful words. The prefix keeps
 * a spoken interview answer from replacing the written answer a form
 * question of the same wording already has; recall still finds both.
 */
export function interviewAnswerTopic(question: string): string {
  return normalizeTopic(`interview ${question}`).split("-").slice(0, 9).join("-");
}

function sourceLine(round: StoredInterviewRound): string {
  const date = round.startsAt ? ` on ${round.startsAt.slice(0, 10)}` : "";
  return `interview round ${round.id} (${round.type}${date}) for ${round.gigKey}`;
}

/**
 * Records how a round went: notes, the outcome when it is known, and the
 * questions asked. Runs in one transaction. A question recorded again
 * updates the stored one; an outcome of "rejected" closes the application
 * (see `updateRound()`).
 */
export function recordDebrief(roundId: number, input: DebriefInput, opts: DbOption & { now?: string } = {}): DebriefResult {
  const db = opts.db ?? getDb();
  const now = opts.now ?? new Date().toISOString();
  return withTransaction(db, () => {
    const round = getInterviewRound(roundId, { db });
    if (!round) throw new Error(`No interview round with id ${roundId}`);
    const remembered: string[] = [];
    for (const item of input.questions ?? []) {
      const answer = item.answer?.trim();
      if (!answer) {
        saveRoundQuestion(roundId, { question: item.question }, { db, now });
        continue;
      }
      const saved = rememberAnswer({
        topic: item.topic?.trim() || interviewAnswerTopic(item.question),
        question: item.question, answer, category: "interview", source: sourceLine(round),
      }, { db, now });
      saveRoundQuestion(roundId, { question: item.question, answer, answerTopic: saved.topic }, { db, now });
      remembered.push(saved.topic);
    }
    updateInterviewRound(roundId, { debriefedAt: round.debriefedAt ?? now }, { db, now });
    const saved = updateRound(roundId, {
      ...(input.notes !== undefined ? { notes: input.notes } : {}),
      ...(input.outcome !== undefined ? { outcome: input.outcome } : {}),
    }, {}, { db, now });
    return { ...saved, remembered };
  });
}
