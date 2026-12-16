/** Preserve word order, punctuation and units. Only fold display variations. */
export function answerQuestionKey(question: string): string {
  return question.normalize("NFC").trim().replace(/\s+/gu, " ").replace(/\s*\?$/u, "").toLowerCase();
}

/**
 * Whether an answer to this question is about one posting rather than a
 * standing fact about the owner: any long free-text prompt, and a short
 * one that asks about this company, role or team ("Why do you want to work
 * here?"). Choice questions are always standing facts.
 */
export function isPostingQuestion(kind: string, label: string): boolean {
  if (kind === "textarea") return true;
  if (kind !== "text") return false;
  return /\bwhy\b|\bcover letter\b|\b(interest(ed|s)?|excites?|appeals?|attract(s|ed)?)\b.*\b(us|our|this|here|role|position|company|team)\b|\babout (us|this (role|position|job|company))\b/i.test(label);
}

/** Category that marks a saved answer as written for one posting only. */
export const postingCategory = (gigKey: string): string => `posting:${gigKey}`;

export const isPostingCategory = (category: string | null | undefined): boolean => category?.startsWith("posting:") === true;
