import { PROFILE_RULE_CATEGORY } from "../profile-ingestion/overrides.js";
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
 * in the shape draft generation takes. Provenance must explicitly identify
 * the owner before an answer is reused in a draft. `id` is the
 * answer's topic slug.
 */
const isPostingAnswer = (a: { category?: string | null }): boolean => a.category?.startsWith("posting:") === true;

export function listConfirmedDraftAnswers(db: DatabaseSync = getDb()): ConfirmedDraftAnswer[] {
  // An answer written for one posting (category "posting:<gigKey>") is not a standing fact: it never feeds another gig's draft.
  return listApplicantAnswers({ db })
    // A career-tree rule is JSON for the tree, not an answer to a form question.
    .filter((a) => a.savedBy === "owner" && !isPostingAnswer(a) && a.category !== PROFILE_RULE_CATEGORY)
    .map((a) => ({ id: a.topic, question: a.question, answer: a.answer }));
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
  const existing = listApplicantAnswers({ db }).find((a) => !isPostingAnswer(a) && answerQuestionKey(a.question) === key);
  rememberAnswer(
    {
      topic: existing?.topic ?? question,
      question,
      answer,
      category: existing?.category ?? undefined,
      source: "owner (draft edit)",
      savedBy: "owner",
    },
    { db },
  );
}
