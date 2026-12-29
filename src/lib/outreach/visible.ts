/**
 * Names as the owner reads them in an approval request (PANT-3743). A character
 * that shows nothing, turns text around or only looks like a space is written
 * out, such as `[U+200D]`, so two different names never look the same because
 * of it. Votum also refuses such characters in the reason for asking.
 *
 * Only for what the owner reads. Never use the result as an address, and never
 * pass it in twice: a name that already has `[U+` in it is marked too, so
 * nobody can write a mark themselves.
 */

/** Everything Votum counts as unseen, half of a character, and every space but the ordinary one. */
const UNSEEN = String.raw`[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}\u2800\u{16FE4}\u{1D159}]|(?! )\p{Zs}`;
const MARKED = new RegExp(String.raw`^(?:${UNSEEN})$`, "u");

const mark = (character: string) => `[U+${character.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}]`;

/** Signs that could end a quoted name in a line of GigRadar's, or the line itself. */
const QUOTES = /["\u201c-\u201f\u2033\uff02\]\uff3d]/;

/** The pieces of a text: single characters, and marks that must not be cut. */
const pieces = (text: string, quoted = false) => [...text].map((sign, index, all) =>
  MARKED.test(sign) || (quoted && QUOTES.test(sign)) || (sign === "[" && all[index + 1] === "U" && all[index + 2] === "+") ? mark(sign) : sign);

/** A text of several lines with everything unseen written out, except the line breaks. */
export const visibleText = (text: string) => text.split(/\r?\n/).map((line) => pieces(line).join("")).join("\n");

/**
 * A name on one line, at most `max` characters long. A longer one keeps both ends, so the address after a long name stays.
 * With `quoted`, quote marks and `]` are written out too, for a name that stands in quotes.
 */
export function visibleName(name: string, max: number, quoted = false): string {
  // Line breaks and tabs only fold a long header. The rest of what is unseen is written out.
  const line = name.replace(/[\t\n\r ]+/g, " ").replace(/^ | $/g, "");
  // A piece is never shorter than what it stands for, so the middle of a huge name can't be shown.
  const all = pieces(line.length > 3 * max ? line.slice(0, max) + line.slice(-max) : line, quoted);
  if (all.reduce((sum, piece) => sum + piece.length, 0) <= max) return all.join("");
  const half = Math.floor((max - 3) / 2);
  const start: string[] = [];
  const end: string[] = [];
  for (let room = half - (all[0]?.length ?? 0), i = 0; room >= 0; room -= all[++i]!.length) start.push(all[i]!);
  for (let room = half - all.at(-1)!.length, i = all.length - 1; room >= 0; room -= all[--i]!.length) end.unshift(all[i]!);
  return `${start.join("")} \u2026 ${end.join("")}`;
}

/** Sender and time of a message as Votum gets them, within its limits. Some pages write a narrow space into a time. */
export const visibleFrom = (from: string) => visibleName(from, 320) || "unknown";
export const visibleAt = (at: string) => visibleName(at.replace(/\p{Zs}/gu, " "), 40) || "unknown";
