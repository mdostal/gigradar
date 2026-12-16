// The owner's stored base resume as a bullet pool for the tailored resume
// (PANT-2816). A graph-only resume can come out thin: an employer whose
// evidence holds one "Stack:" line, or none. The base resume the resume
// rules pick for the listing already holds curated accomplishment bullets
// per employer, written by the owner, so those go first and the graph's
// evidence fills in after them.
//
// Bullets are read from the stored file's text and quoted as they stand (a
// bullet wrapped over two lines is joined with one space); nothing is
// rewritten. A file that cannot be read gives no bullets, never an error.
import { chooseResume, type ResumeOverride } from "../apply/resume-choice.js";
import { extractPdfText } from "../content/ingest.js";
import { foldText, keyTokens } from "../store/text-key.js";
import type { ApplyProfileConfig, Gig } from "../types.js";
import { loadResume } from "./resume-store.js";

/** A stored resume's id and its text. */
export interface BaseResume {
  id: string;
  text: string;
}

/**
 * The text of the stored resume chooseResume() picks for `gig`, or null when
 * none is chosen or its file cannot be read.
 */
export async function loadBaseResume(
  gig: Pick<Gig, "title" | "description">,
  applyProfile: Pick<ApplyProfileConfig, "resumes" | "resumeRules" | "defaultResumeId"> | undefined,
  override?: ResumeOverride | null,
): Promise<BaseResume | null> {
  try {
    const choice = chooseResume(gig, applyProfile, override);
    const record = applyProfile?.resumes?.find(({ id }) => id === choice.resumeId);
    if (!record) return null;
    const file = loadResume(record.path);
    if (!file) return null;
    const text = file.mediaType === "application/pdf" ? await extractPdfText(file.data) : file.data.toString("utf8");
    return text.trim() ? { id: record.id, text } : null;
  } catch {
    return null;
  }
}

const BULLET = /^\s*(?:[•●▪◦‣∙*–—-]|\d{1,2}[.)])\s+/;
const SECTION = /^\s*(?:(?:work|professional|relevant)\s+)?(?:experience|employment(?:\s+history)?|projects?|education|(?:technical\s+)?skills|certifications?|summary|profile|awards|publications|volunteer(?:ing)?|interests|languages|references)\s*:?\s*$/i;
// A bullet that stops on one of these runs on to the next line, whatever that line opens with.
const OPEN_END = /(?:[,;:&/–—-]|\b(?:and|or|of|for|with|to|the|a|an|in|on|at|by|from|across|into|via|including))$/i;
// Lines of an employer's heading (its role, dates, place) allowed before the first bullet.
const MAX_HEADER_LINES = 2;

/** A heading: a known section name, a Markdown heading, a line ending in a colon, or a line in capitals ("SELECTED PROJECTS"). */
function isHeading(plain: string): boolean {
  if (SECTION.test(plain) || /^#{1,6}\s/.test(plain) || /:\s*$/.test(plain)) return true;
  const letters = plain.replace(/[^\p{L}]/gu, "");
  return letters.length >= 3 && letters === letters.toUpperCase() && letters !== letters.toLowerCase() && !/\d/.test(plain);
}

type LineKind = "blank" | "bullet" | "continuation" | "text";

/** One bullet of the resume: its text on one line, and the line it starts on. */
interface Bullet {
  text: string;
  line: number;
}

/**
 * Each line's kind and every bullet in order. A line under a bullet that has
 * not ended continues it when it is indented, opens in lower case, or the
 * bullet stops on a comma or a word such as "for"; a heading never does.
 */
function readLines(text: string): { kinds: LineKind[]; bullets: Bullet[] } {
  const kinds: LineKind[] = [];
  const bullets: Bullet[] = [];
  let open: Bullet | null = null;
  text.split(/\r?\n/).forEach((raw, line) => {
    const plain = raw.trim();
    if (!plain) {
      kinds.push("blank");
      open = null;
    } else if (BULLET.test(raw)) {
      kinds.push("bullet");
      open = { text: raw.replace(BULLET, "").replace(/\s+/g, " ").trim(), line };
      bullets.push(open);
    } else if (open && !/[.!?]$/.test(open.text) && !isHeading(plain) && (/^\s/.test(raw) || /^\p{Ll}/u.test(plain) || OPEN_END.test(open.text))) {
      kinds.push("continuation");
      open.text = `${open.text} ${plain.replace(/\s+/g, " ")}`;
    } else {
      kinds.push("text");
      open = null;
    }
  });
  return { kinds, bullets: bullets.filter(({ text: bullet }) => bullet.length > 0) };
}

/** Every bullet of `text` in order, a bullet wrapped over several lines joined with one space. */
export function resumeBullets(text: string): Bullet[] {
  return readLines(text).bullets;
}

// Company suffixes a resume and the career graph may each leave off.
const LEGAL_SUFFIX = new Set("llc llp lp inc incorporated ltd limited corp corporation co company plc gmbh ag sa bv nv pty".split(" "));

/** The words of a name or line, padded with spaces, a trailing legal suffix dropped ("Two Car Garage LLC" -> " two car garage "). */
function nameKey(text: string): string {
  const tokens = keyTokens(foldText(text));
  let end = tokens.length;
  while (end > 1 && LEGAL_SUFFIX.has(tokens[end - 1]!)) end -= 1;
  return ` ${tokens.slice(0, end).join(" ")} `;
}
const lineKey = (text: string) => ` ${keyTokens(foldText(text)).join(" ")} `;

/**
 * The bullets the base resume lists under `employer`: those after a line
 * naming it (up to two heading lines, such as the role and dates, may come
 * before the first bullet) and before the next line that is not a bullet
 * or the rest of one: another employer, a role, a heading. A block that
 * ends early only loses bullets, and the richness gate then sends the
 * stored resume; a bullet under the wrong employer would be a false claim.
 * When the name opens more than one block (a summary, then the role), the
 * one with the most bullets is taken.
 */
export function employerBullets(text: string, employer: string, otherEmployers: string[]): string[] {
  const name = nameKey(employer);
  if (!name.trim()) return [];
  const others = otherEmployers.map(nameKey).filter((other) => other.trim() && !name.includes(other) && !other.includes(name));
  const lines = text.split(/\r?\n/);
  const { kinds, bullets } = readLines(text);
  const byLine = new Map(bullets.map((bullet) => [bullet.line, bullet.text]));
  let best: string[] = [];
  lines.forEach((startLine, start) => {
    if (kinds[start] !== "text" || !lineKey(startLine).includes(name)) return;
    const block: string[] = [];
    let header = 0;
    for (let index = start + 1; index < lines.length; index += 1) {
      const kind = kinds[index];
      if (kind === "blank" || kind === "continuation") continue;
      if (kind === "bullet") {
        const bullet = byLine.get(index);
        if (bullet) block.push(bullet);
        continue;
      }
      const plain = lines[index]!.trim();
      const key = lineKey(plain);
      if (block.length || isHeading(plain) || others.some((other) => key.includes(other)) || ++header > MAX_HEADER_LINES) break;
    }
    if (block.length > best.length) best = block;
  });
  return best;
}
