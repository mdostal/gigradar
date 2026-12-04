// Text normalisation shared by the keys that decide "is this the same
// thing": needsAnswerKey() (needs-answer.ts) and companyRoleKey()
// (src/lib/apply/dedupe.ts). The rule for both: when unsure, keep the
// difference. A key that merges two different things silently drops one of
// them; a key that fails to merge two spellings only costs a second look.
//
// So: words in any script survive (Unicode letters and digits), the
// symbols that tell technologies apart survive inside a token ("c++",
// "c#", "node.js", ".net"), and accents are folded only on Latin letters
// (in other scripts a combining mark can be the difference between two
// letters).

/** Lower case, Latin accents folded ("Résumé" -> "resume"), everything else left as written. */
export function foldText(text: string): string {
  return text
    .normalize("NFKD")
    .replace(/([a-zA-Z])[̀-ͯ]+/g, "$1")
    .normalize("NFC")
    .toLowerCase();
}

/**
 * The words of an already folded text: runs of letters and digits in any
 * script, keeping `+`, `#` and `.` inside or after a word and a leading
 * `.` before one (".net"). Trailing sentence dots are dropped ("inc." ->
 * "inc"); all other punctuation separates words.
 */
export function keyTokens(folded: string): string[] {
  const tokens = folded.match(/\.?[\p{L}\p{N}][\p{L}\p{N}+#.]*/gu) ?? [];
  return tokens.map((t) => t.replace(/\.+$/, "")).filter(Boolean);
}
