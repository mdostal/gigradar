// The local store is authoritative for owner confirmation, pending fields and
// audit history. An optional external backend belongs behind this module.
import { randomUUID } from "node:crypto";
import { getDb, withTransaction } from "../store/db.js";
import type { DbOption } from "../store/gigs.js";
import { answerQuestionKey } from "./answer-question.js";

export interface ApplicantAnswer {
  id: string;
  question: string;
  answer: string;
  source: "owner" | "agent";
  updatedAt: string;
}

export interface AnswerRequest {
  applicationKey: string;
  fieldKey: string;
  question: string;
  requestedAt: string;
  ready: boolean;
}

const answerColumns = "id, question, answer, source, updated_at AS updatedAt";

function required(value: string, label: string): string {
  const trimmed = value.trim();
  if (!trimmed) throw new Error(`${label} is required.`);
  return trimmed;
}

export function listAnswers({ db = getDb() }: DbOption = {}): ApplicantAnswer[] {
  return db.prepare(`SELECT ${answerColumns} FROM applicant_answers ORDER BY question_key`)
    .all() as unknown as ApplicantAnswer[];
}

export function rememberAnswer(question: string, answer: string, source: ApplicantAnswer["source"]): ApplicantAnswer {
  const key = required(answerQuestionKey(question), "Question");
  const db = getDb();
  return withTransaction(db, () => {
    db.prepare(`
      INSERT INTO applicant_answers (id, question_key, question, answer, source, updated_at)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(question_key) DO UPDATE SET
        question = excluded.question, answer = excluded.answer, source = excluded.source, updated_at = excluded.updated_at
      WHERE excluded.source = 'owner' OR applicant_answers.source = 'agent'
    `).run(randomUUID(), key, question.trim(), required(answer, "Answer"), source, new Date().toISOString());
    return db.prepare(`SELECT ${answerColumns} FROM applicant_answers WHERE question_key = ?`)
      .get(key) as unknown as ApplicantAnswer;
  });
}

export function updateAnswer(id: string, answer: string): void {
  const result = getDb().prepare("UPDATE applicant_answers SET answer = ?, source = 'owner', updated_at = ? WHERE id = ?")
    .run(required(answer, "Answer"), new Date().toISOString(), id);
  if (!result.changes) throw new Error("Saved answer no longer exists.");
}

export function deleteAnswer(id: string): void {
  getDb().prepare("DELETE FROM applicant_answers WHERE id = ?").run(id);
}

export function listAnswerRequests(): AnswerRequest[] {
  return getDb().prepare(`
    SELECT r.application_key AS applicationKey, r.field_key AS fieldKey, r.question, r.requested_at AS requestedAt,
      CASE WHEN a.id IS NULL THEN 0 ELSE 1 END AS ready
    FROM answer_requests r LEFT JOIN applicant_answers a ON a.question_key = r.question_key AND a.source = 'owner'
    ORDER BY r.requested_at, r.application_key, r.field_key
  `).all().map((row) => ({ ...row, ready: row.ready === 1 })) as AnswerRequest[];
}

export function resolveApplicationAnswer(applicationKey: string, fieldKey: string, question: string) {
  required(applicationKey, "Application key");
  required(fieldKey, "Field key");
  const key = required(answerQuestionKey(question), "Question");
  const db = getDb();
  return withTransaction(db, () => {
    const answer = db.prepare(`SELECT ${answerColumns} FROM applicant_answers WHERE question_key = ? AND source = 'owner'`)
      .get(key) as unknown as ApplicantAnswer | undefined;
    if (answer) return { status: "ready" as const, answer };

    db.prepare(`
      INSERT INTO answer_requests (application_key, field_key, question_key, question, requested_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(application_key, field_key) DO UPDATE SET
        question_key = excluded.question_key, question = excluded.question, requested_at = excluded.requested_at
      WHERE answer_requests.question_key <> excluded.question_key
    `).run(applicationKey, fieldKey, key, question.trim(), new Date().toISOString());
    return { status: "needs_answer" as const };
  });
}

/** Called after the form accepted the value. Preserve the snapshot returned by resolve, including after edits. */
export function recordAnswerUse(applicationKey: string, fieldKey: string, answerId: string, question: string, filledValue: string): void {
  const db = getDb();
  withTransaction(db, () => {
    db.prepare(`
      INSERT INTO application_answer_uses (application_key, field_key, answer_id, question, filled_value, recorded_at)
      VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING
    `).run(
      required(applicationKey, "Application key"), required(fieldKey, "Field key"), required(answerId, "Answer ID"),
      required(question, "Question"), filledValue, new Date().toISOString(),
    );
    db.prepare("DELETE FROM answer_requests WHERE application_key = ? AND field_key = ? AND question_key = ?")
      .run(applicationKey, fieldKey, answerQuestionKey(question));
  });
}

export function listAnswerUses(answerId: string) {
  return getDb().prepare(`
    SELECT application_key AS applicationKey, field_key AS fieldKey, question, filled_value AS filledValue,
      recorded_at AS recordedAt
    FROM application_answer_uses WHERE answer_id = ? ORDER BY recorded_at, application_key, field_key
  `).all(answerId);
}
