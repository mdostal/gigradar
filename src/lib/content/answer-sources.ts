import type { DatabaseSync } from "node:sqlite";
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
