import { PROFILE_RULE_CATEGORY } from "../profile-ingestion/overrides.js";
import type { DatabaseSync } from "node:sqlite";
import { normalizeTopic, rememberAnswer } from "../apply/answer-memory.js";
import { answerQuestionKey, isPostingCategory, isPostingQuestion, postingCategory } from "../apply/answer-question.js";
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
const isPostingAnswer = (a: { category?: string | null }): boolean => isPostingCategory(a.category);

export function listConfirmedDraftAnswers(db: DatabaseSync = getDb()): ConfirmedDraftAnswer[] {
  // An answer written for one posting (category "posting:<gigKey>") is not a standing fact: it never feeds another gig's draft.
  return listApplicantAnswers({ db })
    // A career-tree rule is JSON for the tree, not an answer to a form question.
    .filter((a) => a.savedBy === "owner" && !isPostingAnswer(a) && a.category !== PROFILE_RULE_CATEGORY)
    .map((a) => ({ id: a.topic, question: a.question, answer: a.answer }));
}

/**
 * Saves the owner's correction of a draft answer into answer memory.
 * Posting-specific questions ("Why do you want to work here?", cover-letter
 * prompts, etc.) are scoped to `posting:<gigKey>` so they never pollute
 * global `applicant_answers` across unrelated companies; when no `gigKey`
 * is provided, a posting-specific question is not saved globally.
 */
export function saveCorrectedDraftAnswer(db: DatabaseSync, question: string, answer: string, gigKey?: string): void {
  const key = answerQuestionKey(question);
  if (!key || !answer.trim()) return;
  const all = listApplicantAnswers({ db });
  if (isPostingQuestion("text", question)) {
    if (!gigKey) return;
    const category = postingCategory(gigKey);
    const existing = all.find((a) => a.category === category && answerQuestionKey(a.question) === key);
    let topic = existing?.topic;
    if (!topic) {
      const base = normalizeTopic(`${question} ${gigKey}`).slice(0, 120);
      topic = base;
      const sameScoped = (candidate: string) => {
        const held = all.find((a) => a.topic === candidate);
        return !held || (held.category === category && answerQuestionKey(held.question) === key);
      };
      for (let n = 2; !sameScoped(topic); n += 1) topic = `${base}-v${n}`;
    }
    rememberAnswer(
      {
        topic,
        question,
        answer,
        category,
        source: "owner (draft edit)",
        savedBy: "owner",
      },
      { db },
    );
    return;
  }
  const existing = all.find((a) => !isPostingAnswer(a) && answerQuestionKey(a.question) === key);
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
