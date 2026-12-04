import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { answerQuestionKey } from "../apply/answer-question.js";
import { listApplicantAnswers, saveApplicantAnswer } from "../store/answers.js";
import { getDb } from "../store/db.js";

export interface ConfirmedDraftAnswer {
  id: string;
  question: string;
  answer: string;
}

export function listConfirmedDraftAnswers(db: DatabaseSync = getDb()): ConfirmedDraftAnswer[] {
  return listApplicantAnswers({ db })
    .filter(({ source }) => source === "owner" || source?.startsWith("owner,"))
    .map(({ topic, question, answer }) => ({ id: topic, question, answer }))
    .sort((a, b) => a.id.localeCompare(b.id));
}

/** Correct an exact question match and preserve the saved topic and category. */
export function saveCorrectedDraftAnswer(db: DatabaseSync, question: string, answer: string): void {
  const key = answerQuestionKey(question);
  if (!key || !answer.trim()) return;
  const matches = listApplicantAnswers({ db }).filter((saved) => answerQuestionKey(saved.question) === key);
  if (matches.length > 1) return;
  const [saved] = matches;
  saveApplicantAnswer({
    topic: saved?.topic ?? randomUUID(),
    category: saved?.category ?? undefined,
    question: question.trim(),
    answer: answer.trim(),
    source: "owner",
  }, { db });
}
