// Answer memory (answer-memory story): the owner's confirmed answers to the
// questions application forms keep asking, saved once and reused by every
// later application: drafts (listConfirmedDraftAnswers() in
// src/lib/content/answer-sources.ts feeds generateDraft()), the MCP
// tools (list_answers / remember_answer), and any agent filling a form.
//
// The rule this exists to enforce: an answer that is not here (or in the
// profile/resume) is NOT known. recallAnswers() returns only what was
// saved; it never infers one answer from another (being authorized to work
// is not a citizenship answer).
//
// Storage goes through the memory adapter (src/lib/memory/, #255). The
// built-in SQLite backend is the default and is always written; this file
// registers how an answer is kept in it (applicant_answers, via
// src/lib/store/answers.ts). When `Config.memory` names a second backend,
// each saved answer is also copied to it, and recallAnswersFromMemory()
// asks it for more candidates. That backend failing never fails a save or
// a recall here.
import { PROFILE_RULE_CATEGORY } from "../profile-ingestion/overrides.js";
import {
  flushMemoryWrites,
  localMemoryBackend,
  mirrorRemovalToMemory,
  mirrorToMemory,
  registerLocalMemoryKind,
  searchMemory,
  type MemoryHit,
  type MemoryOptions,
  type MemoryRecord,
} from "../memory/index.js";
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

/** The memory-record kind answers are stored under. */
export const ANSWER_MEMORY_KIND = "answer";

/** An answer as a memory record. `match` leaves the answer text out, so a search never matches on it. */
export function answerToMemoryRecord(a: ApplicantAnswer): MemoryRecord {
  return {
    kind: ANSWER_MEMORY_KIND,
    key: a.topic,
    text: `Application form answer (${a.topic})${a.category ? ` [${a.category}]` : ""}\nQuestion: ${a.question}\nAnswer: ${a.answer}`,
    match: `${a.topic.replace(/-/g, " ")} ${a.question} ${a.category ?? ""}`,
    fields: { topic: a.topic, question: a.question, answer: a.answer, category: a.category, savedBy: a.savedBy },
    source: a.source,
    updatedAt: a.updatedAt,
  };
}

function rankAnswers(all: ApplicantAnswer[], query: string | undefined): Array<{ a: ApplicantAnswer; score: number }> {
  const wanted = query ? tokens(query) : [];
  if (wanted.length === 0) return all.map((a) => ({ a, score: 1 }));
  return all
    // A career-tree rule (JSON for the tree) is listed with no query, never offered as the answer to a form question.
    .filter((a) => a.category !== PROFILE_RULE_CATEGORY)
    .map((a) => {
      const have = new Set(tokens(`${a.topic.replace(/-/g, " ")} ${a.question} ${a.category ?? ""}`));
      return { a, score: wanted.filter((t) => have.has(t)).length };
    })
    .filter((x) => x.score > 0)
    .sort((x, y) => y.score - x.score || x.a.topic.localeCompare(y.a.topic));
}

// How the built-in backend keeps an answer: one applicant_answers row per topic.
registerLocalMemoryKind({
  kind: ANSWER_MEMORY_KIND,
  save(record, opts) {
    const { question, answer, category, savedBy } = record.fields;
    if (!record.key || !question || !answer) throw new Error("answer memory: topic, question and answer are all required");
    saveApplicantAnswer(
      { topic: record.key, question, answer, category: category ?? undefined, source: record.source ?? undefined, savedBy: savedBy === "owner" || savedBy === "agent" ? savedBy : null },
      { db: opts.db, now: record.updatedAt },
    );
  },
  search(query, opts): MemoryHit[] {
    return rankAnswers(listApplicantAnswers(opts), query.text).map(({ a, score }) => {
      const record = answerToMemoryRecord(a);
      return { kind: record.kind, key: record.key, text: record.text, score, source: record.source, record };
    });
  },
  remove: (key, opts) => deleteApplicantAnswer(key, opts),
});

/**
 * Saves (or corrects) one answer. Throws if the topic, question or answer
 * is blank. The answer is in the local store when this returns; a copy to
 * the configured memory backend, if any, is sent without waiting for it.
 */
export function rememberAnswer(
  input: { topic: string; question: string; answer: string; category?: string; source?: string; savedBy?: ApplicantAnswer["savedBy"] },
  opts: DbOption & { now?: string } & Pick<MemoryOptions, "config" | "raise"> = {},
): ApplicantAnswer {
  const topic = normalizeTopic(input.topic);
  const question = input.question.trim();
  const answer = input.answer.trim();
  if (!topic || !question || !answer) throw new Error("answer memory: topic, question and answer are all required");
  const saved: ApplicantAnswer = {
    topic,
    question,
    answer,
    category: input.category?.trim() || null,
    source: input.source?.trim() || null,
    savedBy: input.savedBy ?? null,
    updatedAt: opts.now ?? new Date().toISOString(),
  };
  const record = answerToMemoryRecord(saved);
  localMemoryBackend({ db: opts.db }).saveSync(record);
  mirrorToMemory(record, { db: opts.db, config: opts.config, raise: opts.raise });
  return saved;
}

/** Removes one saved answer. Returns whether it existed. */
export function forgetAnswer(topic: string, opts: DbOption & Pick<MemoryOptions, "config" | "raise"> = {}): boolean {
  const key = normalizeTopic(topic);
  const existed = localMemoryBackend({ db: opts.db }).removeSync(ANSWER_MEMORY_KIND, key);
  if (existed) mirrorRemovalToMemory(ANSWER_MEMORY_KIND, key, { db: opts.db, config: opts.config, raise: opts.raise });
  return existed;
}

/** Waits for answer copies still on their way to the configured memory backend. */
export const flushAnswerMemory = flushMemoryWrites;

/**
 * Saved answers relevant to `query` (a form question or a few keywords),
 * best match first. This is a search that returns candidates, not a
 * verdict that any of them answers the question: the caller decides
 * whether a candidate's own question is the one being asked. With no query, every saved answer. A match needs at
 * least one shared meaningful word with the answer's topic, question or
 * category; the answer text itself is not searched, so an answer never
 * matches a question merely by containing a common word.
 */
export function recallAnswers(query?: string, opts: DbOption = {}): ApplicantAnswer[] {
  return rankAnswers(listApplicantAnswers(opts), query).map((x) => x.a);
}

/**
 * recallAnswers() plus the configured memory backend. The local matches
 * come first, unchanged. A backend that matches the question differently
 * (by meaning, say) can add candidates, but only answers that are saved
 * locally under the topic it names, and with the local, current text: a
 * backend never supplies an answer the owner did not save here, and a
 * corrected answer never comes back in its old wording. With no backend
 * configured, or when it fails, this is exactly recallAnswers().
 */
export async function recallAnswersFromMemory(query?: string, opts: DbOption & Pick<MemoryOptions, "config" | "raise"> = {}): Promise<ApplicantAnswer[]> {
  const local = recallAnswers(query, opts);
  if (!query || tokens(query).length === 0) return local;
  const found = await searchMemory({ text: query, kind: ANSWER_MEMORY_KIND, limit: 10 }, opts);
  if (found.backend === "local") return local;
  const byTopic = new Map(listApplicantAnswers(opts).map((a) => [a.topic, a]));
  const seen = new Set(local.map((a) => a.topic));
  const extra: ApplicantAnswer[] = [];
  for (const hit of found.hits) {
    const answer = hit.kind === ANSWER_MEMORY_KIND && hit.key ? byTopic.get(hit.key) : undefined;
    if (!answer || seen.has(answer.topic)) continue;
    seen.add(answer.topic);
    extra.push(answer);
  }
  return [...local, ...extra];
}

/**
 * Every saved answer for the owner to review: the ones the owner has not
 * confirmed first (an agent's candidate, or a row with no provenance), then
 * the confirmed ones, each group by topic. Career-tree rules are left out:
 * they are JSON for the tree, not answers to a form question.
 */
export function listAnswersForReview(opts: DbOption = {}): ApplicantAnswer[] {
  return listApplicantAnswers(opts)
    .filter((a) => a.category !== PROFILE_RULE_CATEGORY)
    .sort((x, y) => Number(x.savedBy === "owner") - Number(y.savedBy === "owner") || x.topic.localeCompare(y.topic));
}

/**
 * The owner confirms one saved answer from an owner surface (the dashboard's
 * /answers page). No MCP tool calls this: an agent can save a candidate
 * (remember_answer, always savedBy "agent") and send the owner to the page,
 * but only the owner turns it into an owner-confirmed answer.
 *
 * `seen` is the answer text the owner was shown. Without `edited` the saved
 * answer is confirmed as it stands, and only if it still reads exactly
 * `seen`: an answer replaced after the page was rendered is never confirmed
 * unseen. With `edited`, the owner's own text replaces the answer and is
 * saved confirmed. Throws when the topic is not saved or the text changed.
 */
export function confirmAnswer(
  topic: string,
  input: { seen: string; edited?: string },
  opts: DbOption & { now?: string } & Pick<MemoryOptions, "config" | "raise"> = {},
): ApplicantAnswer {
  const key = normalizeTopic(topic);
  const current = listApplicantAnswers({ db: opts.db }).find((a) => a.topic === key);
  if (!current) throw new Error(`answer memory: no saved answer for "${key}"`);
  if (current.answer !== input.seen.trim()) {
    throw new Error(`answer memory: the answer for "${key}" changed since it was shown; review it again`);
  }
  const edited = input.edited?.trim();
  const changed = edited !== undefined && edited !== current.answer;
  return rememberAnswer(
    {
      topic: key,
      question: current.question,
      answer: changed ? edited : current.answer,
      category: current.category ?? undefined,
      source: changed ? "owner (edited on /answers)" : "owner (confirmed on /answers)",
      savedBy: "owner",
    },
    opts,
  );
}
