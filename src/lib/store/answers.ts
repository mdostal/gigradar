// Persistence for answer memory (answer-memory story): the owner's
// confirmed answers to recurring application-form questions. A thin, typed
// layer over applicant_answers (schema.ts), the only place that writes raw
// SQL against it. Matching a form question to a saved answer lives one
// layer up, in src/lib/apply/answer-memory.ts.
import { getDb } from "./db.js";
import type { DbOption } from "./gigs.js";
import type { StoredApplicantAnswer } from "./types.js";

interface ApplicantAnswerRow {
  topic: string;
  question: string;
  answer: string;
  category: string | null;
  source: string | null;
  saved_by: StoredApplicantAnswer["savedBy"];
  updated_at: string;
}

function toStored(row: ApplicantAnswerRow): StoredApplicantAnswer {
  return {
    topic: row.topic,
    question: row.question,
    answer: row.answer,
    category: row.category,
    source: row.source,
    savedBy: row.saved_by,
    updatedAt: row.updated_at,
  };
}

/** Saves one answer. A topic that already exists is replaced (a correction), never duplicated. */
export function saveApplicantAnswer(
  input: { topic: string; question: string; answer: string; category?: string; source?: string; savedBy?: StoredApplicantAnswer["savedBy"] },
  opts: DbOption & { now?: string } = {},
): StoredApplicantAnswer {
  const db = opts.db ?? getDb();
  const now = opts.now ?? new Date().toISOString();
  db.prepare(
    `INSERT INTO applicant_answers (topic, question, answer, category, source, saved_by, updated_at)
     VALUES (:topic, :question, :answer, :category, :source, :savedBy, :now)
     ON CONFLICT(topic) DO UPDATE SET
       question = excluded.question,
       answer = excluded.answer,
       category = excluded.category,
       source = excluded.source,
       saved_by = excluded.saved_by,
       updated_at = excluded.updated_at`,
  ).run({
    topic: input.topic,
    question: input.question,
    answer: input.answer,
    category: input.category ?? null,
    source: input.source ?? null,
    savedBy: input.savedBy ?? null,
    now,
  });
  return {
    topic: input.topic,
    question: input.question,
    answer: input.answer,
    category: input.category ?? null,
    source: input.source ?? null,
    savedBy: input.savedBy ?? null,
    updatedAt: now,
  };
}

/** Every saved answer, ordered by category then topic. */
export function listApplicantAnswers(opts: DbOption = {}): StoredApplicantAnswer[] {
  const db = opts.db ?? getDb();
  const rows = db
    .prepare("SELECT * FROM applicant_answers ORDER BY COALESCE(category, ''), topic")
    .all() as unknown as ApplicantAnswerRow[];
  return rows.map(toStored);
}

/** Removes one answer. Returns whether a row existed. */
export function deleteApplicantAnswer(topic: string, opts: DbOption = {}): boolean {
  const db = opts.db ?? getDb();
  return db.prepare("DELETE FROM applicant_answers WHERE topic = ?").run(topic).changes > 0;
}
