import { randomUUID } from "node:crypto";
import { answerQuestionKey } from "../apply/answer-question.js";
import type { DatabaseSync } from "node:sqlite";
import { getDb } from "../store/db.js";

export interface ConfirmedDraftAnswer {
  id: string;
  question: string;
  answer: string;
}

export function listConfirmedDraftAnswers(db: DatabaseSync = getDb()): ConfirmedDraftAnswer[] {
  return db.prepare("SELECT id, question, answer FROM applicant_answers WHERE source = 'owner' ORDER BY id")
    .all() as unknown as ConfirmedDraftAnswer[];
}

/** Use the answer-memory schema and matching rules, preserving the saved answer ID. */
export function saveCorrectedDraftAnswer(db: DatabaseSync, question: string, answer: string): void {
  const key = answerQuestionKey(question);
  if (!key || !answer.trim()) return;
  db.prepare(`
    INSERT INTO applicant_answers (id, question_key, question, answer, source, updated_at)
    VALUES (?, ?, ?, ?, 'owner', ?)
    ON CONFLICT(question_key) DO UPDATE SET
      question = excluded.question, answer = excluded.answer, source = excluded.source, updated_at = excluded.updated_at
  `).run(randomUUID(), key, question.trim(), answer.trim(), new Date().toISOString());
}
