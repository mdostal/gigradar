// Emoji in the subject of a draft (PANT-3743). The joiner in "👩‍💻" is a hidden
// character. It is allowed as part of an emoji that exists, and nowhere else.

const PICTURE = String.raw`\p{Extended_Pictographic}`;
const ELEMENT = String.raw`${PICTURE}(?:\ufe0f|\p{Emoji_Modifier})?`;
const CANDIDATE = new RegExp(String.raw`(\p{RI}\p{RI}(?:\u200d${ELEMENT})*|[0-9#*]\ufe0f\u20e3|${PICTURE}\ufe0e(?!\u200d)|${ELEMENT}(?:\u200d${ELEMENT})*)`, "u");
const EMOJI = new RegExp(String.raw`^\p{RGI_Emoji}$`, "v");
/** Everything that shows nothing, also what the check for outgoing text in general doesn't know. */
const HIDDEN = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}\u2800]/u;

/** An emoji Unicode lists. Many programs leave U+FE0F out inside one, so it is put where it belongs first. */
function isEmoji(text: string): boolean {
  if (text.endsWith("\ufe0e") || EMOJI.test(text)) return true;
  return EMOJI.test(text.replace(/\ufe0f/g, "").replace(/(?!\p{Emoji_Presentation})\p{Extended_Pictographic}(?!\p{Emoji_Modifier})/gu, "$&\ufe0f"));
}

/** The subject in pieces, with every emoji on its own. Throws when a hidden character is not part of one. */
export function subjectPieces(subject: string): Array<{ text: string; emoji: boolean }> {
  const pieces = subject.split(CANDIDATE).map((text, index) => ({ text, emoji: index % 2 === 1 && isEmoji(text) }));
  if (pieces.some(({ text, emoji }) => !emoji && HIDDEN.test(text))) throw new Error("Outbound verification failed: hidden control or zero-width character in the subject");
  return pieces;
}
