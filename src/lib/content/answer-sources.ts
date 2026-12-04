import type { DatabaseSync } from "node:sqlite";
import { rememberAnswer } from "../apply/answer-memory.js";
import { answerQuestionKey } from "../apply/answer-question.js";
import { getDb } from "../store/db.js";
import { listApplicantAnswers } from "../store/answers.js";

export interface ConfirmedDraftAnswer {
  id: string;
  question: string;
  answer: string;
}

/**
 * The owner's saved answers (answer memory, src/lib/apply/answer-memory.ts)
 * in the shape draft generation takes. Every row in answer memory is a
 * confirmed answer: nothing inferred is ever saved there. `id` is the
 * answer's topic slug.
 */
export function listConfirmedDraftAnswers(db: DatabaseSync = getDb()): ConfirmedDraftAnswer[] {
  return listApplicantAnswers({ db }).map((a) => ({ id: a.topic, question: a.question, answer: a.answer }));
}

/**
 * Saves the owner's correction of a draft answer into answer memory. An
 * answer already saved for the same question (ignoring case, spacing and a
 * trailing "?") is replaced in place under its own topic; otherwise the
 * question becomes a new topic.
 */
export function saveCorrectedDraftAnswer(db: DatabaseSync, question: string, answer: string): void {
  const key = answerQuestionKey(question);
  if (!key || !answer.trim()) return;
  const existing = listApplicantAnswers({ db }).find((a) => answerQuestionKey(a.question) === key);
  rememberAnswer(
    {
      topic: existing?.topic ?? question,
      question,
      answer,
      category: existing?.category ?? undefined,
      source: "owner (draft edit)",
    },
    { db },
  );
}
