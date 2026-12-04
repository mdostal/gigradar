// Answer memory (answer-memory story): the owner's confirmed answers to the
// questions application forms keep asking, saved once and reused by every
// later application: drafts (generateDraft()'s applicant data), the MCP
// tools (list_answers / remember_answer), and any agent filling a form.
//
// The rule this exists to enforce: an answer that is not here (or in the
// profile/resume) is NOT known. recallAnswers() returns only what was
// saved; it never infers one answer from another (being authorized to work
// is not a citizenship answer).
//
// Storage is src/lib/store/answers.ts. Like chat/memory.ts, this file is
// the seam a richer memory backend would swap behind.
import {
  deleteApplicantAnswer,
  listApplicantAnswers,
  saveApplicantAnswer,
  type DbOption,
  type StoredApplicantAnswer,
} from "../store/index.js";

export type ApplicantAnswer = StoredApplicantAnswer;

const STOP_WORDS = new Set([
  "a", "an", "and", "any", "are", "as", "at", "be", "by", "do", "does", "for", "from", "have", "how", "i", "in", "is", "it",
  "of", "on", "or", "our", "please", "that", "the", "this", "to", "us", "we", "what", "which", "will", "with", "you", "your",
]);

function tokens(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length > 1 && !STOP_WORDS.has(t));
}

/** Normalizes a topic to a short stable slug ("Work Authorization" and "work-authorization" are one topic). */
export function normalizeTopic(topic: string): string {
  return tokens(topic.replace(/[_/]+/g, " ")).join("-") || topic.trim().toLowerCase();
}

/** Saves (or corrects) one answer. Throws if the topic, question or answer is blank. */
export function rememberAnswer(
  input: { topic: string; question: string; answer: string; category?: string; source?: string },
  opts: DbOption & { now?: string } = {},
): ApplicantAnswer {
  const topic = normalizeTopic(input.topic);
  const question = input.question.trim();
  const answer = input.answer.trim();
  if (!topic || !question || !answer) throw new Error("answer memory: topic, question and answer are all required");
  return saveApplicantAnswer(
    { topic, question, answer, category: input.category?.trim() || undefined, source: input.source?.trim() || undefined },
    opts,
  );
}

/** Removes one saved answer. Returns whether it existed. */
export function forgetAnswer(topic: string, opts: DbOption = {}): boolean {
  return deleteApplicantAnswer(normalizeTopic(topic), opts);
}

/**
 * Saved answers relevant to `query` (a form question or a few keywords),
 * best match first. With no query, every saved answer. A match needs at
 * least one shared meaningful word with the answer's topic, question or
 * category; the answer text itself is not searched, so an answer never
 * matches a question merely by containing a common word.
 */
export function recallAnswers(query?: string, opts: DbOption = {}): ApplicantAnswer[] {
  const all = listApplicantAnswers(opts);
  const wanted = query ? tokens(query) : [];
  if (wanted.length === 0) return all;
  return all
    .map((a) => {
      const have = new Set(tokens(`${a.topic.replace(/-/g, " ")} ${a.question} ${a.category ?? ""}`));
      return { a, score: wanted.filter((t) => have.has(t)).length };
    })
    .filter((x) => x.score > 0)
    .sort((x, y) => y.score - x.score || x.a.topic.localeCompare(y.a.topic))
    .map((x) => x.a);
}

/** The saved answers as a prompt block for draft generation, or undefined when none are saved. */
export function buildSavedAnswersBlock(answers: ApplicantAnswer[]): string | undefined {
  if (answers.length === 0) return undefined;
  const lines = [
    "The applicant's own confirmed answers to common application questions follow. Use them verbatim where a question matches; they are facts, not suggestions:",
    ...answers.map((a) => `- ${a.question} => ${a.answer}`),
  ];
  return lines.join("\n");
}
