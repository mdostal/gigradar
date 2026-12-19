/** Preserve word order, punctuation and units. Only fold display variations. */
export function answerQuestionKey(question: string): string {
  return question.normalize("NFC").trim().replace(/\s+/gu, " ").replace(/\s*\?$/u, "").toLowerCase();
}
